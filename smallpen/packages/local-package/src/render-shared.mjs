import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { provisionFonts } from "./render-fonts.mjs";
import { inspectMedia } from "./media-inspect.mjs";
import { resolveFontResource } from "./font-resources.mjs";
import { SmallPenError, stableRuntimeUuid, elementPath } from "@smallpen/core";

const runtime = join(dirname(fileURLToPath(import.meta.url)), "..", "runtime");
let initialized;
let pending = Promise.resolve();
const bytesHashMemo = new WeakMap();
const renderResultCache = new Map();
const RENDER_CACHE_LIMIT = 64;

function hashBytes(value) {
  if (value && typeof value === "object") {
    let cached = bytesHashMemo.get(value);
    if (!cached) {
      cached = createHash("sha256").update(value).digest("hex");
      bytesHashMemo.set(value, cached);
    }
    return cached;
  }
  return createHash("sha256").update(value).digest("hex");
}

// The App's flex sizing rules (a hugging container cannot keep a child that
// fills it), for writers that build trees outside the App. Synchronous once
// loaded, so planners can call it.
export async function layoutSizingRules() {
  const engine = await (initialized ??= loadRenderer().catch((error) => {
    initialized = undefined;
    throw error;
  }));
  return (request) => engine.renderer.fixSizing(request);
}

async function loadRenderer() {
  try {
    const manifest = JSON.parse(
      await readFile(join(runtime, "manifest.json"), "utf8"),
    );
    const [renderer, factory, wasmBytes] = await Promise.all([
      import(
        pathToFileURL(join(runtime, "renderer.mjs")).href +
          "?version=" +
          manifest.rendererHash
      ),
      import(
        pathToFileURL(join(runtime, "render-wasm.js")).href +
          "?version=" +
          manifest.wrapperHash
      ),
      readFile(join(runtime, "render-wasm.wasm")),
    ]);
    const module = await factory.default({
      wasmBinary: wasmBytes,
      noInitialRun: true,
    });
    renderer.initialize(module);
    const families = renderer.builtinFonts().map((family) => ({
      fontId: family.id,
      names: [family.id, family.name, family.family],
      variants: family.variants,
    }));
    const fonts = await Promise.all(
      families.flatMap((family) =>
        family.variants.map(async (variant) => ({
          fontId: family.fontId,
          weight: Number(variant.weight),
          style: variant.style,
          names: family.names,
          bytes: await readFile(join(runtime, "fonts", variant["ttf-url"])),
        })),
      ),
    );
    return {
      renderer,
      fonts,
      families,
      kernelHash: manifest.kernelHash,
      runtimeHash: createHash("sha256")
        .update(manifest.rendererHash)
        .update(manifest.wrapperHash)
        .digest("hex"),
    };
  } catch (cause) {
    throw new SmallPenError(
      "shared_renderer_unavailable",
      "The shared App rendering runtime is unavailable; build the SmallPen renderer first",
      { cause: cause.message },
    );
  }
}

async function resources(engine, product, options) {
  const fonts = [...engine.fonts],
    fontFamilies = [...engine.families],
    images = [];
  for (const snapshot of [
    product,
    options.foundation,
    ...(options.libraries ?? []),
  ].filter(Boolean)) {
    for (const entry of snapshot.manifest.entries.assets) {
      const library = snapshot.entries[entry];
      for (const family of library.fonts) {
        const fontId = `custom-${snapshot.runtime.fonts[family.id]}`;
        fontFamilies.push({
          fontId,
          names: [family.family],
          variants: family.variants.map((variant) => ({
            id: `${variant.style}-${variant.weight}`,
            weight: String(variant.weight),
            style: variant.style,
          })),
        });
        for (const variant of family.variants) {
          const primaryBlob = Object.values(variant.files ?? {})[0]?.blob;
          fonts.push({
            fontId,
            family: family.family,
            sourcePath: primaryBlob && typeof snapshot.blobs?.pathOf === "function" ? snapshot.blobs.pathOf(primaryBlob) : undefined,
            weight: variant.weight,
            style: variant.style,
            load: async () => (await resolveFontResource(snapshot, variant, "sfnt")).bytes,
          });
        }
      }
      for (const media of library.media)
        images.push({
          id: snapshot.runtime.media[media.id],
          bytes: snapshot.blobs.get(media.blob),
          mimeType: media.mimeType,
          width: media.width,
          height: media.height,
        });
    }
  }
  return { fonts, fontFamilies, images };
}

// Nodes have already resolved their components and Tokens. The App node
// projector only needs asset metadata and resource identities here. Sending
// every page and variant made each native measurement convert the entire
// package to Clojure data twice, even for a single button.
function renderSnapshot(snapshot) {
  const assets = snapshot.manifest.entries.assets;
  return {
    manifest: { packageId: snapshot.manifest.packageId, entries: { assets } },
    entries: Object.fromEntries(assets.map(entry => [entry, snapshot.entries[entry]])),
    runtime: { file: snapshot.runtime.file, fonts: snapshot.runtime.fonts, media: snapshot.runtime.media },
  };
}

// WASM keeps the first image uploaded for a UUID, even across render calls.
// A package keeps its media UUID when a file is replaced. Version both the
// upload and its paint references for WASM only, leaving evidence IDs stable.
async function imageRequest(request) {
  if (!request.images.length) return request;
  const ids = new Map(await Promise.all(request.images.map(async image => [
    image.id,
    await stableRuntimeUuid(image.id, "render-image", hashBytes(image.svg ?? image.bytes)),
  ])));
  for (const { runtime } of [request.snapshot, ...request.snapshot.libraries]) {
    runtime.media = Object.fromEntries(Object.entries(runtime.media).map(([key, id]) => [
      key, ids.get(id) ?? id,
    ]));
  }
  return { ...request, images: request.images.map(image => ({ ...image, id: ids.get(image.id) })) };
}

const EMPTY_RESOURCES_HASH = createHash("sha256")
  .update(JSON.stringify({ fonts: [], images: [] }))
  .digest("hex");

async function tryDirectSpbsFastPath(
  engine,
  packageId,
  projection,
  { scale, crop, width, height, measureOnly },
) {
  if (typeof engine.renderer.createSpbsSession !== "function") return null;
  const session = engine.renderer.createSpbsSession({ directOnly: true });
  try {
    const caps = session.capabilities();
    if (!caps?.available || !caps?.directDraw) return null;
    const elig = session.checkEligibility(projection.nodes, projection.rootId);
    if (!elig?.eligible) return null;

    const nodeIds = Object.fromEntries(
      await Promise.all(
        Object.keys(projection.nodes).map(async (id) => [
          id,
          await stableRuntimeUuid(packageId, "render-node", id),
        ]),
      ),
    );

    const root = projection.nodes[projection.rootId];
    const effectiveCrop = crop ?? {
      x: 0,
      y: 0,
      width: root.width,
      height: root.height,
    };

    let bytes = new Uint8Array();
    if (!measureOnly) {
      const loaded = session.load({
        nodes: projection.nodes,
        rootId: projection.rootId,
        nodeIds,
        boardHandle: 1,
        normalizeOrigin: true,
      });
      if (loaded.mode !== "direct-d") return null;
      bytes = session.render(scale, effectiveCrop).bytes;
    }

    const buffer = Buffer.from(bytes);
    const ox = effectiveCrop.x;
    const oy = effectiveCrop.y;
    const bounds = {};
    const layoutBoxes = {};
    const geometry = {};

    const rootBox = {
      x: ox === 0 ? 0 : -ox,
      y: oy === 0 ? 0 : -oy,
      width: root.width,
      height: root.height,
    };
    bounds[projection.rootId] = rootBox;
    const rootGeom = { ...rootBox, "flip-x": null, "flip-y": null };
    layoutBoxes[projection.rootId] = rootGeom;
    geometry[nodeIds[projection.rootId]] = rootGeom;

    const children = root.children ?? [];
    for (let i = 0; i < children.length; i++) {
      const cid = children[i];
      const child = projection.nodes[cid];
      const box = {
        x: child.x - ox,
        y: child.y - oy,
        width: child.width,
        height: child.height,
      };
      bounds[cid] = box;
      const geom = { ...box, "flip-x": null, "flip-y": null };
      layoutBoxes[cid] = geom;
      geometry[nodeIds[cid]] = geom;
    }

    return {
      bytes,
      width: bytes.length ? buffer.readUInt32BE(16) : width,
      height: bytes.length ? buffer.readUInt32BE(20) : height,
      mimeType: "image/png",
      diagnostics: measureOnly ? [] : [...(projection.diagnostics ?? [])],
      renderer: "app-wasm",
      kernelHash: engine.kernelHash,
      runtimeHash: engine.runtimeHash,
      resourcesHash: EMPTY_RESOURCES_HASH,
      renderHash: createHash("sha256").update(bytes).digest("hex"),
      geometry,
      layoutBoxes,
      bounds,
      textMetrics: [],
      fontRequests: [],
    };
  } finally {
    session.dispose();
  }
}

export async function renderAppProjection(product, projection, options = {}) {
  if (projection.fallbackUsed)
    throw new SmallPenError(
      "preview_fallback_not_renderable",
      "Preview fallback cannot be used for strict rendering",
    );
  const root = projection.nodes[projection.rootId];
  if (!root)
    throw new SmallPenError(
      "missing_root_node",
      "Projection root is unavailable",
    );
  const scale = options.scale ?? 1;
  if (!Number.isFinite(scale) || scale <= 0 || scale > 8)
    throw new SmallPenError(
      "invalid_render_scale",
      "Render scale must be within (0, 8]",
    );
  const crop = options.crop;
  if (
    crop &&
    (![crop.x, crop.y, crop.width, crop.height].every(Number.isFinite) ||
      crop.width <= 0 ||
      crop.height <= 0)
  )
    throw new SmallPenError(
      "invalid_render_crop",
      "Crop must have finite x/y and positive width/height",
    );
  const width = Math.ceil((crop?.width ?? root.width) * scale),
    height = Math.ceil((crop?.height ?? root.height) * scale);
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 1 ||
    height < 1 ||
    (!options.measureOnly && !options.cropNodeId &&
      (width > 8192 || height > 8192 || width * height > 32 * 1024 * 1024))
  )
    throw new SmallPenError(
      "render_size_exceeded",
      "Rendered image exceeds safety limits",
      { width, height, maxDimension: 8192, maxPixels: 32 * 1024 * 1024,
        correction: "Reduce --scale or export a selected --element; layout dimensions stay unchanged" },
    );
  const perform = async () => {
    const engine = await (initialized ??= loadRenderer().catch((error) => {
      initialized = undefined;
      throw error;
    }));
    let sourceIds = {};
    try {
      const assets = await resources(engine, product, options);
      const cacheKey = createHash("sha256")
        .update(JSON.stringify({
          runtimeHash: engine.runtimeHash,
          packageId: product.manifest.packageId,
          rootId: projection.rootId,
          nodes: projection.nodes,
          diagnostics: options.measureOnly ? null : (projection.diagnostics ?? null),
          scale,
          crop: options.crop ?? null,
          cropNodeId: options.cropNodeId ?? null,
          measureOnly: options.measureOnly === true,
          forExport: options.forExport === true,
          disableDirectSpbs: options.disableDirectSpbs === true,
          revisions: [
            product.revision ?? null,
            options.foundation?.revision ?? null,
            ...(options.libraries ?? []).map((lib) => lib.revision ?? null),
          ],
          images: assets.images.map((img) => [img.id, img.bytes ? hashBytes(img.bytes) : null]),
        }))
        .digest("hex");
      const cached = renderResultCache.get(cacheKey);
      if (cached) {
        renderResultCache.delete(cacheKey);
        renderResultCache.set(cacheKey, cached);
        return cached;
      }

      // Approach D direct column drawing fast path for eligible flat boards:
      // skips describe(), font provisioning, and CLJS projection/serialization
      // while producing bit-for-bit identical PNGs and metadata. Falls back to A
      // for any complex/mixed board or cropNodeId request.
      if (!options.cropNodeId && options.disableDirectSpbs !== true) {
        const directResult = await tryDirectSpbsFastPath(
          engine,
          product.manifest.packageId,
          projection,
          {
            scale,
            crop: options.crop ?? null,
            width,
            height,
            measureOnly: options.measureOnly === true,
          },
        );
        if (directResult) {
          if (renderResultCache.size >= RENDER_CACHE_LIMIT) {
            renderResultCache.delete(renderResultCache.keys().next().value);
          }
          renderResultCache.set(cacheKey, directResult);
          return directResult;
        }
      }

      let nodes = projection.nodes,
        rootId = projection.rootId;
      {
        const crop = options.crop ?? {
          x: 0,
          y: 0,
          width: root.width,
          height: root.height,
        };
        let cropId = "__smallpen_crop__";
        while (Object.hasOwn(nodes, cropId)) cropId += "_";
        nodes = {
          ...nodes,
          [rootId]: { ...root, x: -crop.x, y: -crop.y },
          [cropId]: {
            id: cropId,
            name: "Render crop",
            type: "COMPONENT",
            x: 0,
            y: 0,
            width: crop.width,
            height: crop.height,
            children: [rootId],
            fills: [],
            "show-content": false,
          },
        };
        rootId = cropId;
      }
      const nodeIds = Object.fromEntries(
        await Promise.all(
          Object.keys(nodes).map(async (id) => [
            id,
            await stableRuntimeUuid(
              product.manifest.packageId,
              "render-node",
              id,
            ),
          ]),
        ),
      );
      const request = {
        snapshot: {
          ...renderSnapshot(product),
          libraries: [options.foundation, ...(options.libraries ?? [])]
            .filter(Boolean)
            .map(renderSnapshot),
        },
        nodes,
        nodeIds,
        rootId,
        cropNodeId: options.cropNodeId ? nodeIds[options.cropNodeId] : undefined,
        scale,
        measureOnly: options.measureOnly === true,
        forExport: options.forExport === true,
        fontFamilies: assets.fontFamilies,
      };
      sourceIds = Object.fromEntries(
        Object.entries(nodeIds).map(([id, uuid]) => [uuid, id]),
      );
      const described = engine.renderer.describe(request);
      const fontResources = await provisionFonts(
        described.fonts,
        assets.fonts,
        sourceIds,
        (id) => projection.nodes[id]?.textStyle,
      );
      request.fonts = fontResources.fonts;
      request.images = assets.images
        .filter((image) => described.images.includes(image.id))
        .map((image) => {
          if (!image.bytes)
            throw new SmallPenError(
              "media_resource_unavailable",
              "A referenced media blob is unavailable",
              { id: image.id },
            );
          const actual = inspectMedia(image.bytes, image.mimeType);
          if (
            actual.width > 8192 ||
            actual.height > 8192 ||
            actual.width * actual.height > 32 * 1024 * 1024
          )
            throw new SmallPenError(
              "media_size_exceeded",
              "Image exceeds the renderer limits",
              { id: image.id },
            );
          if (image.mimeType === "image/svg+xml") {
            if (
              !Number.isFinite(image.width) ||
              !Number.isFinite(image.height) ||
              image.width < 1 ||
              image.height < 1 ||
              image.width > 8192 ||
              image.height > 8192 ||
              image.width * image.height > 32 * 1024 * 1024
            )
              throw new SmallPenError(
                "media_size_exceeded",
                "SVG image exceeds the rendering resource limit",
              );
            // Skia parses and draws the SVG; this only supplies its intrinsic size.
            image.svg = Buffer.from(image.bytes)
              .toString("utf8")
              .replace(
                /<svg\b([^>]*)>/i,
                (_match, attrs) =>
                  "<svg" +
                  attrs.replace(
                    /\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi,
                    "",
                  ) +
                  ' width="' +
                  image.width +
                  '" height="' +
                  image.height +
                  '">',
              );
          }
          return image;
        });
      const result = engine.renderer.render(await imageRequest(request));
      const bytes = result.bytes ?? new Uint8Array();
      const buffer = Buffer.from(bytes);
      const bounds = Object.fromEntries(
        Object.entries(result.bounds).map(([uuid, box]) => [
          sourceIds[uuid],
          box,
        ]),
      );
      const textMetrics = Object.entries(result.textMetrics).map(
        ([uuid, metrics]) => ({
          nodeId: sourceIds[uuid],
          width: metrics["max-width"],
          height: metrics.height,
          growType: projection.nodes[sourceIds[uuid]]?.growType ?? "fixed",
          missingGlyphs: [
            ...(fontResources.missingGlyphs.get(sourceIds[uuid]) ?? []),
          ],
          longestPiece: fontResources.longest.get(sourceIds[uuid]),
        }),
      );
      const rendered = {
        bytes,
        width: bytes.length ? buffer.readUInt32BE(16) : width,
        height: bytes.length ? buffer.readUInt32BE(20) : height,
        mimeType: "image/png",
        diagnostics: [
          ...(options.measureOnly ? [] : (projection.diagnostics ?? [])),
          ...fontResources.diagnostics,
        ],
        renderer: "app-wasm",
        kernelHash: engine.kernelHash,
        runtimeHash: engine.runtimeHash,
        resourcesHash: createHash("sha256").update(JSON.stringify({
          fonts: fontResources.fonts.map(face => ({
            id: face.fontId, weight: face.weight, style: face.style,
            hash: hashBytes(face.bytes),
          })).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
          images: request.images.map(image => ({
            id: image.id,
            hash: hashBytes(image.svg ?? image.bytes),
          })).sort((a, b) => a.id.localeCompare(b.id)),
        })).digest("hex"),
        renderHash: createHash("sha256").update(bytes).digest("hex"),
        geometry: result.geometry,
        layoutBoxes: Object.fromEntries(Object.entries(result.geometry).map(([uuid, value]) => [sourceIds[uuid], value])),
        bounds,
        textMetrics,
        fontRequests: described.fonts.filter(face => sourceIds[face.nodeId]).map(face => {
          const names = assets.fontFamilies.find(family => family.fontId === face.fontId)?.names;
          return { nodeId: sourceIds[face.nodeId], family: names?.[1] ?? names?.[0] ?? face.fontId,
            fontId: face.fontId, weight: face.weight, style: face.style,
            ...(face.isFallback ? { isFallback: true } : {}) };
        }),
      };
      if (renderResultCache.size >= RENDER_CACHE_LIMIT) {
        renderResultCache.delete(renderResultCache.keys().next().value);
      }
      renderResultCache.set(cacheKey, rendered);
      return rendered;
    } catch (error) {
      if (error instanceof SmallPenError) throw error;
      // A native panic invalidates the module. A later request can reload it.
      if (error instanceof WebAssembly.RuntimeError) initialized = undefined;
      const details = engine.renderer.errorDetails(error) ?? {};
      if (/panic|wasm/.test(details.code ?? "")) initialized = undefined;
      if (details.nodes) details.nodes = details.nodes.map(node => {
        const nodeId = sourceIds[node.nodeId] ?? node.nodeId;
        return { ...node, nodeId, path: elementPath(projection.nodes, projection.rootId, nodeId) };
      });
      throw new SmallPenError(
        details.code?.replaceAll("-", "_") ?? "shared_render_failed",
        error.message ?? "Shared App renderer failed",
        details,
      );
    }
  };
  const result = pending.then(perform);
  pending = result.catch(() => {});
  return result;
}

const SPBS_NUMERIC_COLUMNS = {
  x: 0,
  y: 1,
  width: 2,
  height: 3,
  opacity: 4,
};
const SPBS_ALL_COLUMNS = {
  ...SPBS_NUMERIC_COLUMNS,
  color: 5,
  flags: 6,
};
const SPBS_NUMERIC_OPS = { set: 2, add: 3, multiply: 4 };
const SPBS_CMP_OPS = { "<": 0, "<=": 1, ">": 2, ">=": 3, "==": 4, "!=": 5 };
const SPBS_ROW_FLAG_VISIBLE = 1;

function parseHexToArgb(color, opacity = 1) {
  if (typeof color === "number" && Number.isInteger(color)) return color >>> 0;
  if (typeof color !== "string")
    throw new SmallPenError("invalid_spbs_color", "Color must be hex string or ARGB u32");
  const trimmed = color.trim();
  if (!trimmed.startsWith("#"))
    throw new SmallPenError("invalid_spbs_color", `Invalid hex color: ${color}`);
  const hex = trimmed.slice(1);
  if (hex.length !== 6 && hex.length !== 8)
    throw new SmallPenError("invalid_spbs_color", `Invalid hex color: ${color}`);
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
  const eff = Math.floor(Math.max(0, Math.min(1, a * opacity)) * 255);
  return ((eff << 24) | (r << 16) | (g << 8) | b) >>> 0;
}

/**
 * Builds an atomic SPBS Kind 4 (MultiOp) frame combining contiguous numeric
 * edits, color/visibility flag updates, sparse scatter updates, and predicated
 * `where` writes in a single revision-checked transaction.
 */
export function createSpbsBatch(boardHandle, baseRevision) {
  const chunks = [];
  let totalBytes = 20;

  const pushChunk = (buf) => {
    if (chunks.length >= 64)
      throw new SmallPenError("spbs_batch_limit", "SPBS MultiOp supports at most 64 sub-operations");
    chunks.push(buf);
    totalBytes += buf.byteLength;
    return api;
  };

  const rangeNumeric = (opName, field, first, count, value) => {
    const op = SPBS_NUMERIC_OPS[opName];
    const col = SPBS_NUMERIC_COLUMNS[field];
    if (op === undefined || col === undefined)
      throw new SmallPenError("invalid_spbs_op", `Invalid numeric op/field: ${opName}/${field}`);
    const buf = new Uint8Array(20);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, 1);
    dv.setUint8(1, op);
    dv.setUint8(2, col);
    dv.setUint32(4, first >>> 0, true);
    dv.setUint32(8, count >>> 0, true);
    dv.setFloat64(12, value, true);
    return pushChunk(buf);
  };

  const rangeU32 = (opCode, col, first, count, operand) => {
    const buf = new Uint8Array(16);
    const dv = new DataView(buf.buffer);
    dv.setUint8(0, 2);
    dv.setUint8(1, opCode);
    dv.setUint8(2, col);
    dv.setUint32(4, first >>> 0, true);
    dv.setUint32(8, count >>> 0, true);
    dv.setUint32(12, operand >>> 0, true);
    return pushChunk(buf);
  };

  const api = {
    rangeSet: (field, first, count, value) => rangeNumeric("set", field, first, count, value),
    rangeAdd: (field, first, count, delta) => rangeNumeric("add", field, first, count, delta),
    rangeMultiply: (field, first, count, factor) => rangeNumeric("multiply", field, first, count, factor),
    rangeSetColor: (first, count, color, opacity = 1) =>
      rangeU32(2, 5, first, count, parseHexToArgb(color, opacity)),
    rangeSetVisible: (first, count, visible) =>
      rangeU32(visible ? 8 : 9, 6, first, count, SPBS_ROW_FLAG_VISIBLE),
    scatterSet(field, rows, values) {
      const col = SPBS_ALL_COLUMNS[field];
      if (col === undefined)
        throw new SmallPenError("invalid_spbs_field", `Invalid SPBS field: ${field}`);
      if (rows.length !== values.length || rows.length === 0)
        throw new SmallPenError("invalid_spbs_scatter", "Rows and values must have matching non-zero length");
      const n = rows.length;
      const isNum = col < 5;
      const entrySize = isNum ? 12 : 8;
      const buf = new Uint8Array(12 + n * entrySize);
      const dv = new DataView(buf.buffer);
      dv.setUint8(0, 3);
      dv.setUint8(1, col);
      dv.setUint32(4, n >>> 0, true);
      for (let i = 0; i < n; i++) {
        const off = 12 + i * entrySize;
        dv.setUint32(off, rows[i] >>> 0, true);
        if (isNum) {
          dv.setFloat64(off + 4, values[i], true);
        } else if (col === 5) {
          dv.setUint32(off + 4, parseHexToArgb(values[i]), true);
        } else {
          dv.setUint32(off + 4, values[i] >>> 0, true);
        }
      }
      return pushChunk(buf);
    },
    whereSet(srcField, cmp, threshold, first, count, dstField, dstValue) {
      const srcCol = SPBS_NUMERIC_COLUMNS[srcField];
      const dstCol = SPBS_ALL_COLUMNS[dstField];
      const cmpCode = SPBS_CMP_OPS[cmp];
      if (srcCol === undefined || dstCol === undefined || cmpCode === undefined)
        throw new SmallPenError("invalid_spbs_where", `Invalid whereSet args: ${srcField} ${cmp} -> ${dstField}`);
      const buf = new Uint8Array(28);
      const dv = new DataView(buf.buffer);
      dv.setUint8(0, 4);
      dv.setUint8(1, cmpCode);
      dv.setUint8(2, srcCol);
      dv.setUint8(3, dstCol);
      dv.setUint32(4, first >>> 0, true);
      dv.setUint32(8, count >>> 0, true);
      dv.setFloat64(12, threshold, true);
      if (dstCol < 5) {
        dv.setFloat64(20, dstValue, true);
      } else if (dstCol === 5) {
        dv.setUint32(20, parseHexToArgb(dstValue), true);
      } else {
        dv.setUint32(20, (typeof dstValue === "boolean" ? (dstValue ? SPBS_ROW_FLAG_VISIBLE : 0) : dstValue) >>> 0, true);
      }
      return pushChunk(buf);
    },
    finish() {
      if (chunks.length === 0)
        throw new SmallPenError("empty_spbs_batch", "SPBS MultiOp batch requires at least one operation");
      const out = new Uint8Array(totalBytes);
      const dv = new DataView(out.buffer);
      dv.setUint32(0, 0x53425053, true); // SPBS
      dv.setUint8(4, 1);
      dv.setUint8(5, 4); // Kind 4: MultiOp
      dv.setUint32(8, boardHandle >>> 0, true);
      dv.setUint32(12, baseRevision >>> 0, true);
      dv.setUint32(16, chunks.length >>> 0, true);
      let off = 20;
      for (const c of chunks) {
        out.set(c, off);
        off += c.byteLength;
      }
      return out;
    },
  };
  return api;
}

/**
 * Opens a resident SPBS render session (Approach D direct column drawing by
 * default) for repeated binary edits and renders against an eligible flat
 * board without re-uploading or re-projecting between edits.
 *
 * Ineligible scenes return `{ mode: "fallback", reason }` and leave normal
 * `renderAppProjection` available as the fallback path.
 */
export async function openResidentRenderSession(
  product,
  projection,
  options = {},
) {
  if (projection?.fallbackUsed)
    throw new SmallPenError(
      "preview_fallback_not_renderable",
      "Preview fallback cannot be used for strict rendering",
    );
  const root = projection?.nodes?.[projection.rootId];
  if (!root)
    throw new SmallPenError(
      "missing_root_node",
      "Projection root is unavailable",
    );

  const directOnly = options.directOnly !== false;
  const boardHandle = options.boardHandle ?? 1;

  const enqueue = (fn) => {
    const next = pending.then(fn);
    pending = next.catch(() => {});
    return next;
  };

  return enqueue(async () => {
    const engine = await (initialized ??= loadRenderer().catch((error) => {
      initialized = undefined;
      throw error;
    }));
    if (typeof engine.renderer.createSpbsSession !== "function") {
      return {
        mode: "fallback",
        reason: "missing-spbs-session-api",
        dispose() {},
      };
    }

    const inner = engine.renderer.createSpbsSession({ directOnly });
    const caps = inner.capabilities();
    if (!caps?.available || (directOnly && !caps?.directDraw)) {
      inner.dispose();
      return {
        mode: "fallback",
        reason: directOnly
          ? "missing-spbs-direct-exports"
          : "missing-spbs-exports",
        dispose() {},
      };
    }

    const elig = inner.checkEligibility(projection.nodes, projection.rootId);
    if (!elig?.eligible) {
      inner.dispose();
      return {
        mode: "fallback",
        reason: elig?.reason ?? "ineligible-scene",
        dispose() {},
      };
    }

    const nodeIds = Object.fromEntries(
      await Promise.all(
        Object.keys(projection.nodes).map(async (id) => [
          id,
          await stableRuntimeUuid(
            product.manifest.packageId,
            "render-node",
            id,
          ),
        ]),
      ),
    );
    const loaded = inner.load({
      nodes: projection.nodes,
      rootId: projection.rootId,
      nodeIds,
      boardHandle,
      normalizeOrigin: true,
    });
    if (loaded.mode === "fallback") {
      inner.dispose();
      return { mode: "fallback", reason: loaded.reason, dispose() {} };
    }

    const rowIds = [...(root.children ?? [])];
    const idToRow = new Map(rowIds.map((id, i) => [id, i]));
    let revision = loaded.revision;
    let nextOpId = 1;
    let disposed = false;

    return {
      mode: loaded.mode,
      boardHandle: loaded.boardHandle,
      tokenLo: loaded.tokenLo,
      tokenHi: loaded.tokenHi,
      rowCount: loaded.rowCount,
      rowIds,
      idToRow,
      capabilities: caps,
      kernelHash: engine.kernelHash,
      runtimeHash: engine.runtimeHash,

      execute(scriptBytes, execOpts = {}) {
        return enqueue(async () => {
          if (disposed)
            throw new SmallPenError(
              "spbs_session_disposed",
              "Resident SPBS session has been disposed",
            );
          const rec = inner.execute(scriptBytes, execOpts);
          if (rec?.valid) revision = rec.revision;
          return rec;
        });
      },

      batch(buildFn, execOpts = {}) {
        return enqueue(async () => {
          if (disposed)
            throw new SmallPenError(
              "spbs_session_disposed",
              "Resident SPBS session has been disposed",
            );
          const expectedRevision = execOpts.expectedRevision ?? revision;
          const opId = execOpts.operationId ?? nextOpId++;
          const builder = createSpbsBatch(loaded.boardHandle, expectedRevision);
          buildFn(builder);
          const frame = builder.finish();
          const rec = inner.execute(frame, {
            ...execOpts,
            expectedRevision,
            operationId: opId,
          });
          if (rec?.valid) revision = rec.revision;
          return rec;
        });
      },

      render(renderOpts = {}) {
        return enqueue(async () => {
          if (disposed)
            throw new SmallPenError(
              "spbs_session_disposed",
              "Resident SPBS session has been disposed",
            );
          const scale = renderOpts.scale ?? 1;
          if (!Number.isFinite(scale) || scale <= 0 || scale > 8)
            throw new SmallPenError(
              "invalid_render_scale",
              "Render scale must be within (0, 8]",
            );
          const formatName = renderOpts.format ?? "png";
          const formatMap = {
            png: { code: 0, mimeType: "image/png" },
            jpeg: { code: 1, mimeType: "image/jpeg" },
            webp: { code: 2, mimeType: "image/webp" },
            "png-fast": { code: 3, mimeType: "image/png" },
            "png-store": { code: 4, mimeType: "image/png" },
            rgba: { code: 5, mimeType: "application/octet-stream" },
          };
          const fmt = formatMap[formatName];
          if (!fmt)
            throw new SmallPenError(
              "invalid_render_format",
              `Unsupported render format: ${formatName}`,
            );
          const crop = renderOpts.crop ?? {
            x: 0,
            y: 0,
            width: root.width,
            height: root.height,
          };
          const out = inner.render(scale, crop, fmt.code);
          return {
            bytes: out.bytes,
            width: out.width ?? 0,
            height: out.height ?? 0,
            drawnRows: out.drawnRows ?? 0,
            format: formatName,
            mimeType: fmt.mimeType,
            mode: out.mode,
            revision: out.revision,
            renderer: "app-wasm",
            kernelHash: engine.kernelHash,
            runtimeHash: engine.runtimeHash,
            renderHash: createHash("sha256").update(out.bytes).digest("hex"),
          };
        });
      },

      materialize() {
        return enqueue(async () => {
          if (disposed)
            throw new SmallPenError(
              "spbs_session_disposed",
              "Resident SPBS session has been disposed",
            );
          return { ...projection, nodes: inner.materialize() };
        });
      },

      async exportWithFallback(overrideOptions = {}) {
        const materialized = await this.materialize();
        await this.dispose();
        return renderAppProjection(product, materialized, {
          ...overrideOptions,
          disableDirectSpbs: true,
        });
      },

      dispose() {
        return enqueue(async () => {
          if (!disposed) {
            disposed = true;
            inner.dispose();
          }
        });
      },
    };
  });
}

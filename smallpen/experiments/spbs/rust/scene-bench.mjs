// Real headless exporter baseline and cost attribution benchmark (Task 1).
// Drives the packaged SmallPen renderer.mjs + render-wasm.wasm on:
//   - parity: the contract scene from smallpen/e2e/render-parity.mjs
//   - flat-10k / flat-100k: deterministic flat colored rectangles on one board
//   - mixed: frames + flex + strokes + shadows + opacity + text + rectangles
//
// Usage:
//   node scene-bench.mjs [--fixture parity|flat-10k|flat-100k|mixed|all]
//                        [--wasm-dir <dir>] [--profile] [--runs 3] [--verify-parity]
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  projectDesignView,
  resolveDesignView,
  stableRuntimeUuid,
} from "@smallpen/core";
import { openPackage } from "@smallpen/local-package";
import { provisionFonts } from "../../../packages/local-package/src/render-fonts.mjs";
import { rangeEdit } from "../spbs.mjs";
import { IntegratedSpbsSession } from "./integrated.mjs";
import { LegacyPoolSession } from "./session.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const smallpenRoot = resolve(__dirname, "../../..");
const distDir = resolve(smallpenRoot, "dist/spbs-rust");
const runtimeDir = resolve(smallpenRoot, "packages/local-package/runtime");
const defaultReleaseDir = resolve(distDir, "artifacts/baseline-release");
const profileReleaseDir = resolve(distDir, "artifacts/profile-release");
const require = createRequire(join(smallpenRoot, "package.json"));
const { PNG } = require("pngjs");

export const FIXTURE_SEED = 20261230;

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function makeHexColor(rng) {
  const r = Math.floor(rng() * 256);
  const g = Math.floor(rng() * 256);
  const b = Math.floor(rng() * 256);
  return (
    "#" +
    r.toString(16).padStart(2, "0") +
    g.toString(16).padStart(2, "0") +
    b.toString(16).padStart(2, "0")
  );
}

// Parity fixture copied verbatim from smallpen/e2e/render-parity.mjs.
const STROKES = ["inside", "center", "outside"].flatMap((alignment, index) =>
  [0, 12].map(
    (radius) =>
      `    <div data-shape="rectangle" data-name="Stroke ${alignment} ${radius}" class="left-[${24 + index * 160}px] top-[${144 + (radius ? 100 : 0)}px] w-[120px] h-[64px] border-[2px] border-t-0 border-b-[8px] border-[#18181b] border-${alignment}${radius ? " rounded-[12px]" : ""}"></div>`,
  ),
);
const PARITY_SCENE = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Parity</title>
  <link rel="stylesheet" href="../tokens.css">
</head>
<body data-name="Parity scene" class="w-[2400px] h-[600px] bg-none">
  <div data-name="Render parity" class="left-[0px] top-[0px] w-[800px] h-[600px] bg-[#ffffff]">
    <div data-name="Opacity" class="left-[24px] top-[24px] w-[80px] h-[80px] bg-[#18181b] opacity-[0.5]">
      <div data-shape="rectangle" data-name="White mark" class="left-[20px] top-[20px] w-[40px] h-[40px] bg-[#ffffff]"></div>
    </div>
    <div data-name="Nested" class="left-[128px] top-[24px] w-[80px] h-[80px] bg-[#18181b] opacity-[0.5]">
      <div data-shape="rectangle" data-name="Nested red" class="left-[20px] top-[20px] w-[40px] h-[40px] bg-[#ff0000] opacity-[0.5]"></div>
    </div>
    <div data-shape="rectangle" data-name="Alpha hex" class="left-[232px] top-[24px] w-[80px] h-[80px] bg-[#18181b00]"></div>
    <div data-shape="rectangle" data-name="Alpha fill" class="left-[336px] top-[24px] w-[80px] h-[80px] bg-[#ff000080]"></div>
    <div data-shape="rectangle" data-name="Opacity stroke" class="left-[440px] top-[24px] w-[80px] h-[80px] bg-[#18181b] opacity-[0.5] border-[8px] border-[#ffffff]"></div>
${STROKES.join("\n")}
    <div data-name="Fill row" class="flex flex-row items-center p-[12px] left-[24px] top-[360px] w-[400px] h-[100px]">
      <div data-name="Fill control" class="w-full h-[44px] bg-[#ffffff] border border-[#d4d4d8]">
        <div data-shape="rectangle" data-name="Focus outline" class="left-[-4px] top-[-4px] w-[384px] h-[52px] pin-x-stretch pin-y-stretch border-[2px] border-[#71717a]"></div>
      </div>
    </div>
    <div data-shape="rectangle" data-name="Shadow filled" class="left-[540px] top-[380px] w-[80px] h-[40px] bg-[#ffffff] shadow-[0_6px_12px_0_#0000004d]"></div>
    <div data-shape="rectangle" data-name="Shadow negative" class="left-[660px] top-[380px] w-[80px] h-[40px] bg-[#ffffff] shadow-[0_18px_0_-6px_#00000066]"></div>
    <p data-name="Measured text" class="left-[24px] top-[500px] w-[240px] text-[#18181b] text-[16px] font-[400] leading-[1.25]">Measured without a source edit</p>
  </div>
</body>
</html>
`;

async function buildParityFixture() {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-spbs-parity-"));
  const pkgPath = join(dir, "parity.smallpen");
  await mkdir(join(pkgPath, "pages"), { recursive: true });
  await writeFile(
    join(pkgPath, "index.html"),
    '<!doctype html>\n<html>\n<head>\n  <meta charset="utf-8">\n  <title>Parity</title>\n  <meta name="smallpen:package-id" content="pkg_spbs_parity">\n</head>\n<body></body>\n</html>\n',
  );
  await writeFile(join(pkgPath, "tokens.css"), ":root {\n}\n");
  await writeFile(join(pkgPath, "pages", "Parity.html"), PARITY_SCENE);
  const product = await openPackage(pkgPath);
  const resolved = resolveDesignView(product, {});
  const projection = projectDesignView(product, resolved, {});
  const rootId = Object.keys(projection.nodes).find(
    (k) => projection.nodes[k].name === "Render parity",
  );
  assert.ok(rootId, "Render parity root must exist");
  return {
    product,
    projection: { ...projection, rootId },
    cleanup: () => rm(dir, { recursive: true, force: true }),
    dimensions: { width: 800, height: 600 },
    nodeCount: Object.keys(projection.nodes).length,
  };
}

export function buildFlatRectFixture(
  count,
  { width = 1600, height = 1200, seed = FIXTURE_SEED } = {},
) {
  const rng = mulberry32(seed);
  const boardId = "board_flat";
  const childIds = new Array(count);
  const nodes = {};
  const cols = Math.max(1, Math.ceil(Math.sqrt(count * (width / height))));
  const cellW = width / cols;
  const cellH = height / Math.ceil(count / cols);
  for (let i = 0; i < count; i++) {
    const id = `r_${i}`;
    childIds[i] = id;
    const x = (i % cols) * cellW + rng() * 2;
    const y = Math.floor(i / cols) * cellH + rng() * 2;
    const w = Math.max(2, cellW * (0.6 + rng() * 0.35));
    const h = Math.max(2, cellH * (0.6 + rng() * 0.35));
    const opacity = i % 11 === 0 ? 0.45 : i % 17 === 0 ? 0.0 : 1.0;
    nodes[id] = {
      id,
      name: `Rect ${i}`,
      type: "RECTANGLE",
      x,
      y,
      width: w,
      height: h,
      opacity,
      visible: true,
      fills: [{ type: "solid", color: makeHexColor(rng), opacity: 1 }],
      strokes: [],
      children: [],
    };
  }
  nodes[boardId] = {
    id: boardId,
    name: "Flat Board",
    type: "FRAME",
    x: 0,
    y: 0,
    width,
    height,
    opacity: 1,
    visible: true,
    fills: [{ type: "solid", color: "#ffffff", opacity: 1 }],
    strokes: [],
    children: childIds,
    "show-content": false,
  };
  const product = {
    manifest: { packageId: `pkg_flat_${count}`, entries: { assets: [] } },
    entries: {},
    runtime: { file: "flat", fonts: {}, media: {} },
    blobs: new Map(),
    revision: "rev_0",
  };
  return {
    product,
    projection: { rootId: boardId, nodes },
    cleanup: async () => {},
    dimensions: { width, height },
    nodeCount: count + 1,
  };
}

export function buildMixedFixture({
  rectCount = 1000,
  seed = FIXTURE_SEED + 1,
} = {}) {
  const rng = mulberry32(seed);
  const width = 1200;
  const height = 900;
  const boardId = "board_mixed";
  const children = [];
  const nodes = {};

  for (let i = 0; i < rectCount; i++) {
    const id = `m_rect_${i}`;
    children.push(id);
    const hasStroke = i % 25 === 0;
    const hasShadow = i % 50 === 0;
    nodes[id] = {
      id,
      name: `Tile ${i}`,
      type: "RECTANGLE",
      x: 16 + (i % 40) * 28,
      y: 120 + Math.floor(i / 40) * 28,
      width: 22,
      height: 22,
      opacity: i % 9 === 0 ? 0.65 : 1,
      visible: true,
      fills: [{ type: "solid", color: makeHexColor(rng), opacity: 1 }],
      strokes: hasStroke
        ? [
            {
              type: "solid",
              color: "#18181b",
              opacity: 1,
              width: 1.5,
              alignment: "inner",
              style: "solid",
            },
          ]
        : [],
      ...(hasShadow
        ? {
            shadow: [
              {
                offsetX: 0,
                offsetY: 2,
                blur: 4,
                spread: 0,
                color: "#00000033",
              },
            ],
          }
        : {}),
      children: [],
    };
  }

  for (let t = 0; t < 12; t++) {
    const id = `m_text_${t}`;
    children.push(id);
    nodes[id] = {
      id,
      name: `Label ${t}`,
      type: "TEXT",
      x: 24 + (t % 4) * 280,
      y: 20 + Math.floor(t / 4) * 28,
      width: 240,
      height: 22,
      opacity: 1,
      visible: true,
      text: `Section header ${t} metric 123.45`,
      textStyle: {
        fontFamily: "Source Sans Pro",
        fontSize: 14,
        fontWeight: 400,
        lineHeight: 1.25,
        color: "#18181b",
      },
      growType: "fixed",
      children: [],
    };
  }

  nodes[boardId] = {
    id: boardId,
    name: "Mixed Board",
    type: "FRAME",
    x: 0,
    y: 0,
    width,
    height,
    opacity: 1,
    visible: true,
    fills: [{ type: "solid", color: "#f8fafc", opacity: 1 }],
    strokes: [],
    children,
    "show-content": false,
  };

  const product = {
    manifest: { packageId: "pkg_mixed", entries: { assets: [] } },
    entries: {},
    runtime: { file: "mixed", fonts: {}, media: {} },
    blobs: new Map(),
    revision: "rev_0",
  };
  return {
    product,
    projection: { rootId: boardId, nodes },
    cleanup: async () => {},
    dimensions: { width, height },
    nodeCount: Object.keys(nodes).length,
  };
}

function instrumentWasmModule(module) {
  const counts = {
    poolResets: 0,
    beginLoading: 0,
    endLoading: 0,
    allocCalls: 0,
    batchCalls: 0,
    useShapeCalls: 0,
    setFillsCalls: 0,
    setStrokesCalls: 0,
    propagateModifiersCalls: 0,
    textLayoutCalls: 0,
    rasterCalls: 0,
  };
  const timings = {
    poolInitMs: 0,
    allocMs: 0,
    batchApplyMs: 0,
    hostPropsMs: 0,
    endLoadingMs: 0,
    layoutMs: 0,
    rasterMs: 0,
  };
  const reset = () => {
    for (const k of Object.keys(counts)) counts[k] = 0;
    for (const k of Object.keys(timings)) timings[k] = 0;
  };
  const wrap = (name, onCall) => {
    const orig = module[name];
    if (typeof orig !== "function") return;
    module[name] = function (...args) {
      const t0 = performance.now();
      const res = orig.apply(this, args);
      const dt = performance.now() - t0;
      onCall(dt, args, res);
      return res;
    };
  };
  wrap("_init_shapes_pool", (dt) => {
    counts.poolResets++;
    timings.poolInitMs += dt;
  });
  wrap("_begin_loading", () => {
    counts.beginLoading++;
  });
  wrap("_end_loading", (dt) => {
    counts.endLoading++;
    timings.endLoadingMs += dt;
  });
  wrap("_alloc_bytes", (dt) => {
    counts.allocCalls++;
    timings.allocMs += dt;
  });
  wrap("_set_shapes_batch", (dt) => {
    counts.batchCalls++;
    timings.batchApplyMs += dt;
  });
  wrap("_use_shape", (dt) => {
    counts.useShapeCalls++;
    timings.hostPropsMs += dt;
  });
  wrap("_set_shape_fills", (dt) => {
    counts.setFillsCalls++;
    timings.hostPropsMs += dt;
  });
  wrap("_clear_shape_fills", (dt) => {
    counts.setFillsCalls++;
    timings.hostPropsMs += dt;
  });
  wrap("_set_shape_strokes", (dt) => {
    counts.setStrokesCalls++;
    timings.hostPropsMs += dt;
  });
  wrap("_clear_shape_strokes", (dt) => {
    counts.setStrokesCalls++;
    timings.hostPropsMs += dt;
  });
  wrap("_propagate_modifiers", (dt) => {
    counts.propagateModifiersCalls++;
    timings.layoutMs += dt;
  });
  wrap("_force_update_shape_text_layout_for", (dt) => {
    counts.textLayoutCalls++;
    timings.layoutMs += dt;
  });
  wrap("_render_shape_raster", (dt) => {
    counts.rasterCalls++;
    timings.rasterMs += dt;
  });
  return { counts, timings, reset };
}

function readRustProfile(module) {
  if (typeof module._spbs_profile_read !== "function") return null;
  const ptr = module._spbs_profile_read();
  if (!ptr) return null;
  const dv = new DataView(module.HEAPU8.buffer);
  const len = dv.getUint32(ptr, true);
  const json = Buffer.from(
    module.HEAPU8.subarray(ptr + 4, ptr + 4 + len),
  ).toString("utf8");
  module._free_bytes();
  return JSON.parse(json);
}

async function loadEngine(wasmDir, { instrument = false } = {}) {
  const wasmPath = join(wasmDir, "render-wasm.wasm");
  const jsPath = join(wasmDir, "render-wasm.js");
  const [renderer, factory, wasmBytes] = await Promise.all([
    import(pathToFileURL(join(runtimeDir, "renderer.mjs")).href),
    import(pathToFileURL(jsPath).href),
    readFile(wasmPath),
  ]);
  const kernelHash = createHash("sha256").update(wasmBytes).digest("hex");
  const module = await factory.default({
    wasmBinary: wasmBytes,
    noInitialRun: true,
  });
  const spy = instrument ? instrumentWasmModule(module) : null;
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
        bytes: await readFile(join(runtimeDir, "fonts", variant["ttf-url"])),
      })),
    ),
  );
  return {
    renderer,
    module,
    spy,
    fonts,
    families,
    kernelHash,
    wasmBytes: wasmBytes.byteLength,
  };
}

async function buildHeadlessRequest(engine, product, projection) {
  const root = projection.nodes[projection.rootId];
  const crop = { x: 0, y: 0, width: root.width, height: root.height };
  let cropId = "__smallpen_crop__";
  while (Object.hasOwn(projection.nodes, cropId)) cropId += "_";
  const nodes = {
    ...projection.nodes,
    [projection.rootId]: { ...root, x: -crop.x, y: -crop.y },
    [cropId]: {
      id: cropId,
      name: "Render crop",
      type: "COMPONENT",
      x: 0,
      y: 0,
      width: crop.width,
      height: crop.height,
      children: [projection.rootId],
      fills: [],
      "show-content": false,
    },
  };
  const nodeIds = Object.fromEntries(
    await Promise.all(
      Object.keys(nodes).map(async (id) => [
        id,
        await stableRuntimeUuid(product.manifest.packageId, "render-node", id),
      ]),
    ),
  );
  const sourceIds = Object.fromEntries(
    Object.entries(nodeIds).map(([id, uuid]) => [uuid, id]),
  );
  const request = {
    snapshot: {
      manifest: {
        packageId: product.manifest.packageId,
        entries: { assets: [] },
      },
      entries: {},
      runtime: { file: "bench", fonts: {}, media: {} },
      libraries: [],
    },
    nodes,
    nodeIds,
    rootId: cropId,
    scale: 1,
    measureOnly: false,
    forExport: false,
    fontFamilies: engine.families,
    fonts: [],
    images: [],
  };
  const tDesc = performance.now();
  const described = engine.renderer.describe(request);
  const fontResources = await provisionFonts(
    described.fonts,
    engine.fonts,
    sourceIds,
    (id) => projection.nodes[id]?.textStyle,
  );
  request.fonts = fontResources.fonts;
  const describeFontsMs = performance.now() - tDesc;
  return { request, describeFontsMs };
}

async function runSingleProcess({ fixtureName, wasmDir, instrument, savePng }) {
  const tInput0 = performance.now();
  const fixture =
    fixtureName === "parity"
      ? await buildParityFixture()
      : fixtureName === "flat-10k"
        ? buildFlatRectFixture(10_000)
        : fixtureName === "flat-100k"
          ? buildFlatRectFixture(100_000)
          : buildMixedFixture();
  const inputMs = performance.now() - tInput0;

  try {
    const tBoot0 = performance.now();
    const engine = await loadEngine(wasmDir, { instrument });
    const bootMs = performance.now() - tBoot0;

    const { request, describeFontsMs } = await buildHeadlessRequest(
      engine,
      fixture.product,
      fixture.projection,
    );

    const runExport = () => {
      if (engine.spy) engine.spy.reset();
      if (typeof engine.module._spbs_profile_reset === "function")
        engine.module._spbs_profile_reset();
      const t0 = performance.now();
      const result = engine.renderer.render(request);
      const totalMs = performance.now() - t0;
      const rustProfile = readRustProfile(engine.module);
      const spy = engine.spy
        ? {
            counts: { ...engine.spy.counts },
            timings: { ...engine.spy.timings },
          }
        : null;
      let unattributedMs = null;
      if (spy) {
        const attributed =
          spy.timings.poolInitMs +
          spy.timings.allocMs +
          spy.timings.batchApplyMs +
          spy.timings.hostPropsMs +
          spy.timings.endLoadingMs +
          spy.timings.layoutMs +
          spy.timings.rasterMs;
        unattributedMs = totalMs - attributed;
      }
      const pngHash = createHash("sha256").update(result.bytes).digest("hex");
      return {
        totalMs,
        bytesLength: result.bytes.byteLength,
        pngHash,
        bytes: result.bytes,
        spy,
        unattributedMs,
        rustProfile,
        linearCapacity: engine.module.HEAPU8.byteLength,
        rss: process.memoryUsage().rss,
        maxRSS: process.resourceUsage().maxRSS * 1024,
      };
    };

    const cold = runExport();
    const warm1 = runExport();
    const warm2 = runExport();

    if (savePng) {
      writeFileSync(savePng, cold.bytes);
    }

    const stripBytes = ({ bytes: _b, ...rest }) => rest;
    const out = {
      fixture: fixtureName,
      seed: FIXTURE_SEED,
      wasmDir,
      wasmBytes: engine.wasmBytes,
      kernelHash: engine.kernelHash,
      instrument,
      nodeVersion: process.version,
      dimensions: fixture.dimensions,
      nodeCount: fixture.nodeCount,
      inputMs,
      bootMs,
      describeFontsMs,
      cold: stripBytes(cold),
      warm1: stripBytes(warm1),
      warm2: stripBytes(warm2),
    };
    engine.module._clean_up();
    return out;
  } finally {
    await fixture.cleanup();
  }
}

export async function renderBaselineA(product, projection, wasmDir) {
  const engine = await loadEngine(wasmDir, { instrument: false });
  try {
    const { request } = await buildHeadlessRequest(engine, product, projection);
    const res = engine.renderer.render(request);
    return res.bytes;
  } finally {
    engine.module._clean_up();
  }
}

function percentile(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.floor((p / 100) * s.length));
  return s[idx];
}

async function runSingleProcessModeB({ size, wasmDir, warmEdits = 100 }) {
  const tIn0 = performance.now();
  const fixture = buildFlatRectFixture(size);
  const nodeIds = Object.fromEntries(
    await Promise.all(
      Object.keys(fixture.projection.nodes).map(async (id) => [
        id,
        await stableRuntimeUuid(
          fixture.product.manifest.packageId,
          "render-node",
          id,
        ),
      ]),
    ),
  );
  const inputMs = performance.now() - tIn0;

  const wasmBytes = readFileSync(join(wasmDir, "render-wasm.wasm"));
  const kernelHash = createHash("sha256").update(wasmBytes).digest("hex");
  const { default: factory } = await import(
    pathToFileURL(join(wasmDir, "render-wasm.js")).href
  );
  const tBoot0 = performance.now();
  const mod = await factory({ wasmBinary: wasmBytes, noInitialRun: true });
  mod._init_headless(0, 0);
  const bootMs = performance.now() - tBoot0;

  try {
    const session = new LegacyPoolSession(mod);
    const tFirst0 = performance.now();
    const loadRes = session.load(fixture.projection, nodeIds, {
      boardHandle: 1,
    });
    const firstImg = session.render(1);
    const firstImageMs = performance.now() - tFirst0;

    // Measure warm edit-only (applyScript) AND warm edit-to-image (applyScript + render)
    // across workloads: 1 row, 1% rows, 100% rows.
    const workloads = {};
    let rev = 0;
    let opId = 1;
    const cases = [
      { name: "edit-1row", count: 1, iters: warmEdits, renderIters: 20 },
      {
        name: "edit-1pct",
        count: Math.max(1, Math.floor(size * 0.01)),
        iters: warmEdits,
        renderIters: 20,
      },
      { name: "edit-100pct", count: size, iters: 15, renderIters: 5 },
    ];
    for (const c of cases) {
      const applyOnlyMs = [];
      const editToImageMs = [];
      const renderOnlyMs = [];
      const script = rangeEdit(1, rev, "add", "x", 0, c.count, 1);
      const sdv = new DataView(script.buffer);
      for (let i = 0; i < c.iters; i++) {
        sdv.setUint32(12, rev, true);
        sdv.setFloat64(28, i % 2 === 0 ? 1 : -1, true);
        const t0 = performance.now();
        const r = session.applyScript(script, { operationId: opId++ });
        const tApply = performance.now() - t0;
        rev = r.revision;
        applyOnlyMs.push(tApply);
        if (i < c.renderIters) {
          const tR0 = performance.now();
          session.render(1);
          const tRender = performance.now() - tR0;
          renderOnlyMs.push(tRender);
          editToImageMs.push(tApply + tRender);
        }
      }
      // Restore even parity if odd count of flips.
      if (c.iters % 2 === 1) {
        sdv.setUint32(12, rev, true);
        sdv.setFloat64(28, -1, true);
        rev = session.applyScript(script, { operationId: opId++ }).revision;
      }
      workloads[c.name] = {
        changedRows: c.count,
        applyP50Ms: percentile(applyOnlyMs, 50),
        applyP95Ms: percentile(applyOnlyMs, 95),
        renderP50Ms: percentile(renderOnlyMs, 50),
        renderP95Ms: percentile(renderOnlyMs, 95),
        editToImageP50Ms: percentile(editToImageMs, 50),
        editToImageP95Ms: percentile(editToImageMs, 95),
      };
    }

    return {
      mode: "B",
      size,
      wasmDir,
      kernelHash,
      inputMs,
      bootMs,
      loadMs: loadRes.loadMs,
      firstRenderMs: firstImg.renderMs,
      firstImageMs,
      pngHash: createHash("sha256").update(firstImg.bytes).digest("hex"),
      linearCapacityMB: mod.HEAPU8.byteLength / 1e6,
      rssMB: process.memoryUsage().rss / 1e6,
      peakRssMB: (process.resourceUsage().maxRSS * 1024) / 1e6,
      workloads,
    };
  } finally {
    mod._clean_up();
  }
}

async function runSingleProcessModeCD({
  mode,
  size,
  wasmDir,
  warmEdits = 100,
}) {
  const directOnly = mode === "d";
  const tIn0 = performance.now();
  const fixture = buildFlatRectFixture(size);
  const nodeIds = Object.fromEntries(
    await Promise.all(
      Object.keys(fixture.projection.nodes).map(async (id) => [
        id,
        await stableRuntimeUuid(
          fixture.product.manifest.packageId,
          "render-node",
          id,
        ),
      ]),
    ),
  );
  const inputMs = performance.now() - tIn0;

  const wasmBytes = readFileSync(join(wasmDir, "render-wasm.wasm"));
  const kernelHash = createHash("sha256").update(wasmBytes).digest("hex");
  const { default: factory } = await import(
    pathToFileURL(join(wasmDir, "render-wasm.js")).href
  );
  const tBoot0 = performance.now();
  const mod = await factory({ wasmBinary: wasmBytes, noInitialRun: true });
  mod._init_headless(0, 0);
  const bootMs = performance.now() - tBoot0;

  try {
    const session = new IntegratedSpbsSession(mod, { directOnly });
    const tFirst0 = performance.now();
    const loadRes = session.load(fixture.projection, nodeIds, {
      boardHandle: 1,
    });
    assert.equal(loadRes.mode, directOnly ? "direct-d" : "integrated-c");
    const firstImg = session.render(1);
    const firstImageMs = performance.now() - tFirst0;
    const poolShapeCount = session.poolShapeCount();

    const workloads = {};
    let rev = 0;
    let opId = 1;
    const cases = [
      { name: "edit-1row", count: 1, iters: warmEdits, renderIters: 20 },
      {
        name: "edit-1pct",
        count: Math.max(1, Math.floor(size * 0.01)),
        iters: warmEdits,
        renderIters: 20,
      },
      { name: "edit-100pct", count: size, iters: 15, renderIters: 5 },
    ];
    for (const c of cases) {
      const applyOnlyMs = [];
      const editToImageMs = [];
      const renderOnlyMs = [];
      const script = rangeEdit(1, rev, "add", "x", 0, c.count, 1);
      const sdv = new DataView(script.buffer);
      for (let i = 0; i < c.iters; i++) {
        sdv.setUint32(12, rev, true);
        sdv.setFloat64(28, i % 2 === 0 ? 1 : -1, true);
        const r = session.execute(script, {
          operationId: opId++,
          expectedRevision: rev,
        });
        assert.equal(r.ok, true);
        rev = r.receipt.revision;
        applyOnlyMs.push(r.applyMs);
        if (i < c.renderIters) {
          const tR0 = performance.now();
          session.render(1);
          const tRender = performance.now() - tR0;
          renderOnlyMs.push(tRender);
          editToImageMs.push(r.applyMs + tRender);
        }
      }
      if (c.iters % 2 === 1) {
        sdv.setUint32(12, rev, true);
        sdv.setFloat64(28, -1, true);
        rev = session.execute(script, {
          operationId: opId++,
          expectedRevision: rev,
        }).receipt.revision;
      }
      workloads[c.name] = {
        changedRows: c.count,
        applyP50Ms: percentile(applyOnlyMs, 50),
        applyP95Ms: percentile(applyOnlyMs, 95),
        renderP50Ms: percentile(renderOnlyMs, 50),
        renderP95Ms: percentile(renderOnlyMs, 95),
        editToImageP50Ms: percentile(editToImageMs, 50),
        editToImageP95Ms: percentile(editToImageMs, 95),
      };
    }

    return {
      mode: mode.toUpperCase(),
      size,
      wasmDir,
      kernelHash,
      inputMs,
      bootMs,
      buildPayloadMs: loadRes.buildPayloadMs,
      wasmLoadMs: loadRes.wasmLoadMs,
      loadMs: loadRes.loadMs,
      firstRenderMs: firstImg.renderMs,
      firstImageMs,
      poolShapeCount,
      pngHash: createHash("sha256").update(firstImg.bytes).digest("hex"),
      linearCapacityMB: mod.HEAPU8.byteLength / 1e6,
      rssMB: process.memoryUsage().rss / 1e6,
      peakRssMB: (process.resourceUsage().maxRSS * 1024) / 1e6,
      workloads,
    };
  } finally {
    mod._clean_up();
  }
}

function comparePngRgba(pathA, pathB) {
  const a = PNG.sync.read(readFileSync(pathA));
  const b = PNG.sync.read(readFileSync(pathB));
  assert.equal(a.width, b.width, "width mismatch");
  assert.equal(a.height, b.height, "height mismatch");
  assert.equal(Buffer.compare(a.data, b.data), 0, "RGBA pixel mismatch");
  return { width: a.width, height: a.height, identical: true };
}

function median(vals) {
  const s = [...vals].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const args = process.argv.slice(2);
  const getArg = (flag, fallback) => {
    const i = args.indexOf(flag);
    return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
  };
  const isChild = args.includes("--child");
  const modeArg = getArg("--mode", "a");
  const fixtureArg = getArg("--fixture", "all");
  const wasmDir = getArg(
    "--wasm-dir",
    existsSync(join(defaultReleaseDir, "render-wasm.wasm"))
      ? defaultReleaseDir
      : runtimeDir,
  );
  const instrument = args.includes("--profile");
  const savePng = getArg("--save-png", null);

  if (isChild && (modeArg === "b" || modeArg === "c" || modeArg === "d")) {
    const size = Number(getArg("--size", "10000"));
    const warmEdits = Number(getArg("--warm-edits", "100"));
    const res =
      modeArg === "b"
        ? await runSingleProcessModeB({ size, wasmDir, warmEdits })
        : await runSingleProcessModeCD({
            mode: modeArg,
            size,
            wasmDir,
            warmEdits,
          });
    console.log(JSON.stringify(res));
  } else if (isChild) {
    const res = await runSingleProcess({
      fixtureName: fixtureArg,
      wasmDir,
      instrument,
      savePng,
    });
    console.log(JSON.stringify(res));
  } else if (modeArg === "b" || modeArg === "c" || modeArg === "d") {
    const runs = Number(getArg("--runs", "3"));
    const sizes = getArg("--sizes", "10000,100000").split(",").map(Number);
    const subDir =
      modeArg === "b" ? "task2" : modeArg === "c" ? "task4" : "task6";
    const resolvedWasmDir = getArg(
      "--wasm-dir",
      modeArg === "b"
        ? existsSync(join(defaultReleaseDir, "render-wasm.wasm"))
          ? defaultReleaseDir
          : runtimeDir
        : modeArg === "c"
          ? join(distDir, "artifacts/spbs-release")
          : join(distDir, "artifacts/spbs-direct-release"),
    );
    mkdirSync(join(distDir, subDir), { recursive: true });
    const out = {
      generatedAt: new Date().toISOString(),
      mode: modeArg.toUpperCase(),
      wasmDir: resolvedWasmDir,
      runs,
      sizes: {},
    };
    for (const size of sizes) {
      const samples = [];
      for (let r = 0; r < runs; r++) {
        const proc = spawnSync(
          process.execPath,
          [
            fileURLToPath(import.meta.url),
            "--child",
            "--mode",
            modeArg,
            "--size",
            String(size),
            "--wasm-dir",
            resolvedWasmDir,
          ],
          { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
        );
        assert.equal(proc.status, 0, proc.stderr);
        samples.push(JSON.parse(proc.stdout.trim()));
      }
      out.sizes[size] = {
        loadMedianMs: median(samples.map((s) => s.loadMs)),
        firstRenderMedianMs: median(samples.map((s) => s.firstRenderMs)),
        firstImageMedianMs: median(samples.map((s) => s.firstImageMs)),
        poolShapeCount: samples[0].poolShapeCount ?? null,
        linearCapacityMB: median(samples.map((s) => s.linearCapacityMB)),
        peakRssMB: median(samples.map((s) => s.peakRssMB)),
        pngHash: samples[0].pngHash,
        workloads: Object.fromEntries(
          Object.keys(samples[0].workloads).map((k) => [
            k,
            Object.fromEntries(
              Object.keys(samples[0].workloads[k]).map((m) => [
                m,
                median(samples.map((s) => s.workloads[k][m])),
              ]),
            ),
          ]),
        ),
        samples,
      };
      console.error(
        `[${subDir}-${modeArg.toUpperCase()}] ${size}: firstImg=${out.sizes[size].firstImageMedianMs.toFixed(2)}ms (load=${out.sizes[size].loadMedianMs.toFixed(2)}ms render=${out.sizes[size].firstRenderMedianMs.toFixed(2)}ms) 1%-edit=${out.sizes[size].workloads["edit-1pct"].editToImageP95Ms.toFixed(2)}ms(p95) apply=${out.sizes[size].workloads["edit-1pct"].applyP95Ms.toFixed(3)}ms shapes=${out.sizes[size].poolShapeCount} rss=${out.sizes[size].peakRssMB.toFixed(1)}MB linear=${out.sizes[size].linearCapacityMB.toFixed(1)}MB`,
      );
    }
    const outPath = join(distDir, subDir, `mode-${modeArg}.json`);
    writeFileSync(outPath, JSON.stringify(out, null, 2) + "\n");
    console.log(JSON.stringify({ saved: outPath }));
  } else {
    const runs = Number(getArg("--runs", "3"));
    const verifyParity = args.includes("--verify-parity");
    const fixtures =
      fixtureArg === "all"
        ? ["parity", "mixed", "flat-10k", "flat-100k"]
        : [fixtureArg];
    mkdirSync(join(distDir, "task1"), { recursive: true });
    let rustcVersion = "unknown";
    try {
      rustcVersion = execFileSync("rustc", ["--version"], {
        encoding: "utf8",
      }).trim();
    } catch {}
    const report = {
      generatedAt: new Date().toISOString(),
      seed: FIXTURE_SEED,
      nodeVersion: process.version,
      rustcVersion,
      runs,
      wasmDir,
      fixtures: {},
    };

    for (const fx of fixtures) {
      const uninstSamples = [];
      for (let r = 0; r < runs; r++) {
        const pngPath =
          verifyParity && r === 0
            ? join(distDir, "task1", `${fx}-uninst.png`)
            : null;
        const childArgs = [
          fileURLToPath(import.meta.url),
          "--child",
          "--fixture",
          fx,
          "--wasm-dir",
          wasmDir,
          ...(pngPath ? ["--save-png", pngPath] : []),
        ];
        const proc = spawnSync(process.execPath, childArgs, {
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
        });
        assert.equal(proc.status, 0, proc.stderr);
        uninstSamples.push(JSON.parse(proc.stdout.trim()));
      }

      // Diagnostic attribution run (with JS wrapper + spbs-profile artifact if built).
      const diagWasmDir = existsSync(
        join(profileReleaseDir, "render-wasm.wasm"),
      )
        ? profileReleaseDir
        : wasmDir;
      const diagPng = verifyParity
        ? join(distDir, "task1", `${fx}-profile.png`)
        : null;
      const diagProc = spawnSync(
        process.execPath,
        [
          fileURLToPath(import.meta.url),
          "--child",
          "--fixture",
          fx,
          "--wasm-dir",
          diagWasmDir,
          "--profile",
          ...(diagPng ? ["--save-png", diagPng] : []),
        ],
        { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 },
      );
      assert.equal(diagProc.status, 0, diagProc.stderr);
      const diagnostic = JSON.parse(diagProc.stdout.trim());

      let pixelParity = null;
      if (verifyParity) {
        pixelParity = comparePngRgba(
          join(distDir, "task1", `${fx}-uninst.png`),
          diagPng,
        );
      }

      report.fixtures[fx] = {
        nodeCount: uninstSamples[0].nodeCount,
        dimensions: uninstSamples[0].dimensions,
        kernelHash: uninstSamples[0].kernelHash,
        wasmBytes: uninstSamples[0].wasmBytes,
        coldMedianMs: median(uninstSamples.map((s) => s.cold.totalMs)),
        warmMedianMs: median(
          uninstSamples.flatMap((s) => [s.warm1.totalMs, s.warm2.totalMs]),
        ),
        inputMedianMs: median(uninstSamples.map((s) => s.inputMs)),
        bootMedianMs: median(uninstSamples.map((s) => s.bootMs)),
        describeFontsMedianMs: median(
          uninstSamples.map((s) => s.describeFontsMs),
        ),
        linearCapacityMB:
          median(uninstSamples.map((s) => s.cold.linearCapacity)) / 1e6,
        peakRssMB: median(uninstSamples.map((s) => s.cold.maxRSS)) / 1e6,
        pngHash: uninstSamples[0].cold.pngHash,
        pixelParity,
        samples: uninstSamples,
        diagnostic,
      };
      console.error(
        `[task1] ${fx}: cold=${report.fixtures[fx].coldMedianMs.toFixed(2)}ms warm=${report.fixtures[fx].warmMedianMs.toFixed(2)}ms rss=${report.fixtures[fx].peakRssMB.toFixed(1)}MB linear=${report.fixtures[fx].linearCapacityMB.toFixed(1)}MB`,
      );
    }

    const outPath = join(distDir, "task1", "baseline.json");
    writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
    console.log(
      JSON.stringify({
        saved: outPath,
        fixtures: Object.keys(report.fixtures),
      }),
    );
  }
}

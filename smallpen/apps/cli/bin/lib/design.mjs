import { createHash } from "node:crypto";
import { basename, extname, sep } from "node:path";
import {
  canonicalJSON,
  createSemanticTree,
  elementPath,
  SmallPenError,
  variantLabel,
} from "@smallpen/core";
import { inspectProjection } from "@smallpen/local-package";
import {
  componentLookup,
  componentSummaryText,
  localWireframe,
  outlineTree,
  platformHints,
  resolveDesignLayout,
  selectedDesign,
  themeSettings,
  validateDesign,
  variantDifferences,
} from "../design-output.mjs";
import { inspectionCoverage, inspectionReport, inspectionText } from "../inspection-output.mjs";
import { artifactPath } from "../result-files.mjs";
import { designArgs, designSelector, flag, integerOption, numberOption, option, withExtension } from "./args.mjs";
import { packageOwners } from "./design-helpers.mjs";
import { readOutputJson } from "./delivery-files.mjs";
import { previewNote, publishOutputs, writeOutput } from "./output.mjs";
import { textPrefix } from "./text.mjs";
import { storedNodesOf, tokenWorkspace, workspaceRevisions } from "./workspace.mjs";

// Diagnostics say where by element name, so they read without node IDs.
// Sizes the preview cannot compute become one note, and a font fallback
// one entry per missing family.
function nameDiagnostics(diagnostics = [], projection) {
  const nodes = projection?.nodes ?? {};
  const name = (id) => (Object.hasOwn(nodes, id) ? elementPath(nodes, projection.rootId, id) || nodes[id].name : undefined);
  const limits = diagnostics.filter((diagnostic) => diagnostic.code === "layout_projection_partial");
  const fallbacks = new Map();
  const rest = [];
  for (const diagnostic of diagnostics) {
    if (diagnostic.code === "layout_projection_partial") continue;
    if (diagnostic.code === "font_render_fallback" && !Array.isArray(diagnostic.nodeIds)) {
      const family = diagnostic.details?.requestedFont ?? diagnostic.message;
      const entry = fallbacks.get(family);
      if (entry) {
        entry.count += 1;
        if (diagnostic.nodeId !== undefined) entry.nodeIds.push(diagnostic.nodeId);
        continue;
      }
      const first = { ...diagnostic, count: 1, nodeIds: diagnostic.nodeId !== undefined ? [diagnostic.nodeId] : [] };
      delete first.nodeId;
      fallbacks.set(family, first);
      rest.push(first);
      continue;
    }
    rest.push(diagnostic);
  }
  if (limits.length)
    rest.push({
      code: "layout_projection_partial",
      count: limits.length,
      message: previewNote(limits.length),
    });
  return rest.map((diagnostic) => {
    const at = diagnostic.nodeId ?? diagnostic.instanceId;
    const element = at !== undefined ? name(at) : undefined;
    const elements = Array.isArray(diagnostic.nodeIds) ? diagnostic.nodeIds.map(name).filter(Boolean) : undefined;
    // The stored path spells node IDs; the element name replaces it.
    const { path: _path, ...rest } = element ? diagnostic : { path: undefined, ...diagnostic };
    // A font missing from every text is one fact, not a list of texts.
    const listed = elements?.length > 3 ? { elements: elements.slice(0, 3), moreElements: elements.length - 3 } : elements?.length ? { elements } : {};
    return { ...rest, ...(element ? { element } : {}), ...listed };
  });
}

export async function designForCommand(workspace, args) {
  return selectedDesign(workspace, designSelector(args), {
    componentId: option(args, "--component-id"),
    packageId: option(args, "--package-id"),
    variantId: option(args, "--variant-id"),
    nodeId: option(args, "--node-id"),
  });
}

// Keep custom filenames, but never write a different known file format into
// an image, text companion or evidence manifest. Evidence prefixes are not
// filenames and are expanded separately.
function checkArtifactExtension(file, format) {
  const ext = extname(file).toLowerCase();
  const png = format === "png";
  if ([".jpg", ".jpeg", ".gif", ".webp", ".avif", ".svg", ".bmp", ".pdf", ".html", ".htm", ".json", ".css"].includes(ext) ||
      (png ? [".txt", ".md"].includes(ext) : ext === ".png")) {
    const expected = png ? ".png" : ".txt";
    throw new SmallPenError("output_format_mismatch",
      `The ${format} result does not match ${ext}. Use --output with a ${expected} file or omit the extension.`,
      { field: "output", file, format, expected });
  }
}

// Refreshing a single artifact leaves its review bundle in place. Verify the
// receipt rather than assuming that every sibling JSON file is evidence.
async function staleEvidence(output, design, revision, format) {
  const suffix = /\.(?:png|(spec|wireframe)\.txt)$/i.exec(output);
  if (!suffix) return;
  const evidencePath = output.slice(0, -suffix[0].length) + ".json";
  const previous = await readOutputJson(evidencePath, true).catch(() => ({ kind: "unreadable" }));
  if (["oversized", "unreadable", "unverified"].includes(previous?.kind) ||
      (previous?.kind === "evidence" && (!previous.renderHash || !previous.revision)))
    return {
      code: "evidence_unverified", evidencePath,
      message: "Could not verify the previous evidence. Check the JSON file before refreshing the bundle with --evidence.",
    };
  if (previous?.kind !== "evidence") return;
  const kind = suffix[1]?.toLowerCase() ?? "png";
  if (kind === format && previous.revision === revision && previous.snapshotId === design.layoutSnapshot.id &&
      (kind !== "png" || previous.renderHash === design.render.renderHash)) return;
  return {
    code: "stale_evidence", evidencePath,
    message: "The previous evidence does not match this output. Run export with --evidence to refresh the whole bundle.",
  };
}

// Keep a count for every finding, but show just the first example of each
// kind in a picture receipt. Batch views merge these same examples.
export function issueSummary(issues) {
  const groups = new Map();
  for (const { code, message, count = 1 } of issues) {
    const group = groups.get(code);
    if (group) group.count += count;
    else if (groups.size < 6)
      groups.set(code, { code, count, ...(message ? { message: textPrefix(message, 240) } : {}) });
  }
  return groups.size ? { issueSummary: [...groups.values()] } : {};
}

export async function designCommand(packagePath, args, override, suppliedWorkspace, target) {
  // Check the original path before adding extensions: "review/" would
  // otherwise create hidden files such as "review/.png" and "review/.json".
  const destination = option(args, "--output");
  if (destination !== undefined && (destination.endsWith("/") || destination.endsWith(sep) ||
      ["", ".", ".."].includes(basename(destination))))
    throw new SmallPenError("invalid_output_file",
      "Use --output with a file name or evidence prefix, such as review/Home.png.",
      { field: "output", path: destination });
  const workspace = suppliedWorkspace ?? await tokenWorkspace(packagePath, args);
  let design = override ?? (await designForCommand(workspace, args));
  const format =
    option(args, "--format") ?? (args[0] === "view" ? "outline" : "wireframe");
  // The outline reads sizes from the same native layout as spec and PNG,
  // not from the file's estimate.
  if (["spec", "wireframe", "png", "outline"].includes(format))
    design = await resolveDesignLayout(workspace, design, {
      raster: format === "png", scale: numberOption(args, "--scale"),
      forExport: flag(args, "--evidence"),
    });
  let report;
  if (design.layoutSnapshot) {
    design.validation = await validateDesign(workspace, design);
    report = inspectionReport(workspace, design, {
      components: componentLookup(workspace), stored: storedNodesOf(workspace, design.selection),
      full: flag(args, "--full"),
    });
  }
  // Count the same expanded text as --full but keep the receipt small.
  const countOnly = args[0] === "view" && ["outline", "spec"].includes(format) && integerOption(args, "--limit") === 0;
  const detailed = flag(args, "--full") && !countOnly;
  const receipt = {
    packageId: workspace.product.manifest.packageId,
    ...(design.projection.preview ? { preview: design.projection.preview } : {}),
    ...workspaceRevisions(
      workspace.product,
      workspace.foundation,
      workspace.libraries,
    ),
    selection: design.selection,
    // Path and resolved value say what the selection resolves to; --full
    // adds each binding's reference and source. A PNG says it in pixels,
    // and a wireframe shows structure only.
    ...(countOnly || ((format === "png" || format === "wireframe") && !detailed) ? {} : {
      tokenSources: flag(args, "--full")
        ? design.tokenSources
        : design.tokenSources?.map(({ path, value }) => ({ path, value })),
    }),
    ...(countOnly ? { diagnosticCount: design.projection.diagnostics?.length ?? 0 }
      : { diagnostics: nameDiagnostics(design.projection.diagnostics ?? [], design.projection) }),
    ...(report ? {
      layout: { ...report.snapshot, diagnostics: undefined, diagnosticCount: report.snapshot.diagnostics.length,
        ...(report.snapshot.libraries?.length ? {} : { libraries: undefined }) },
      coverage: detailed ? report.coverage : inspectionCoverage(report.coverage),
      // These are the inspection findings before --as issues groups them.
      issueCount: report.issues.length,
      ...(countOnly ? {} : issueSummary(report.issues)),
      ...(detailed ? { inspection: report } : {}),
    } : {}),
  };
  const specification = () => inspectionText(report, { details: flag(args, "--full") || Boolean(design.selection.nodeId) });
  const wireframeText = () => localWireframe(design, { full: flag(args, "--full") });
  if (flag(args, "--evidence")) {
    const output = destination;
    if (flag(args, "--base64") && !output) return {
      ...receipt, renderHash: design.render.renderHash, semanticTree: design.tree,
      outputNote: "Evidence is inline. No files were written. Use --output to save the bundle.",
      issues: report.issues,
      specification: specification(), wireframe: wireframeText(),
      image: { imageBase64: Buffer.from(design.render.bytes).toString("base64"),
        ...workspaceRevisions(workspace.product, workspace.foundation, workspace.libraries),
        width: design.render.width, height: design.render.height,
        mimeType: "image/png", renderHash: design.render.renderHash },
    };
    // Accept the same PNG filename as a single-image export, or a shared stem.
    const namedPng = output && extname(output).toLowerCase() === ".png";
    const prefix = namedPng ? output.slice(0, -4) : output;
    const image = namedPng ? output : prefix ? `${prefix}.png` : artifactPath("render", "png");
    const spec = prefix ? `${prefix}.spec.txt` : artifactPath("spec", "txt");
    const wireframe = prefix ? `${prefix}.wireframe.txt` : artifactPath("wireframe", "txt");
    const evidence = prefix ? `${prefix}.json` : artifactPath("evidence", "json");
    const regions = [];
    const viewport = design.layoutSnapshot.viewport;
    const scale = numberOption(args, "--scale") ?? 1;
    const regionsOf = node => {
      if (node.bounds) {
        const left = Math.max(0, Math.min(design.render.width, (node.bounds.x - viewport.x) * scale));
        const top = Math.max(0, Math.min(design.render.height, (node.bounds.y - viewport.y) * scale));
        const right = Math.max(0, Math.min(design.render.width, (node.bounds.x + node.bounds.width - viewport.x) * scale));
        const bottom = Math.max(0, Math.min(design.render.height, (node.bounds.y + node.bounds.height - viewport.y) * scale));
        regions.push({ nodeId: node.id, x: left, y: top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) });
      }
      node.children.forEach(regionsOf);
    };
    regionsOf(design.tree.root);
    const metadata = canonicalJSON({
      ...report, semanticTree: { ...design.tree, selection: design.selection }, renderHash: design.render.renderHash,
      ...(design.projection.preview ? { preview: design.projection.preview } : {}),
      packageId: workspace.product.manifest.packageId,
      packageHash: workspace.foundation
        ? createHash("sha256").update(`${workspace.product.revision}\0${workspace.foundation.revision}`).digest("hex")
        : workspace.product.revision,
      ...workspaceRevisions(workspace.product, workspace.foundation, workspace.libraries),
      renderer: design.layoutSnapshot.renderer, kernelHash: design.layoutSnapshot.kernelHash,
      selector: design.selection,
      snapshotId: design.layoutSnapshot.id, nodeRegions: regions,
      viewport: { width: design.render.width, height: design.render.height, scale },
    });
    const paths = await publishOutputs(workspace, [image, spec, wireframe, evidence], async () => ({
      imagePath: await writeOutput(image, design.render.bytes),
      specPath: await writeOutput(spec, specification()),
      wireframePath: await writeOutput(wireframe, wireframeText()),
      evidencePath: await writeOutput(evidence, metadata),
    }), "evidence", [{ file: evidence, text: metadata }]);
    return { ...receipt, ...paths,
      renderHash: design.render.renderHash, width: design.render.width, height: design.render.height,
      ...(flag(args, "--base64") ? { imageBase64: Buffer.from(design.render.bytes).toString("base64") } : {}),
    };
  }
  const hints = platformHints(workspace, design);
  if (hints.length) receipt.hints = hints;
  const textLayout = {
    lineEnding: "LF",
    monospace: true,
    preserveSpaces: true,
    wrap: false,
    reading:
      "Decode the JSON string before displaying; preserve newlines and alignment spaces in a monospace block. Text artifacts contain actual LF characters.",
  };
  const components = componentLookup(workspace);
  const structure = outlineTree(design.tree, design.projection, {
    components,
    full: flag(args, "--full"),
  });
  // A component reads as its properties and what each changes, then the
  // main variant's structure.
  // A chosen variant or element says so instead of "main variant".
  const chosen = design.selection?.componentId
    ? components({
        assetId: design.selection.componentId,
        packageId: design.selection.packageId,
      })?.variants.find(({ id }) => id === design.selection.variantId)
    : undefined;
  const chosenSet = chosen
    ? components({
        assetId: design.selection.componentId,
        packageId: design.selection.packageId,
      })
    : undefined;
  const heading = option(args, "--node-id")
    ? `Element in ${chosenSet ? variantLabel(chosenSet, chosen) : "the main variant"}:`
    : chosen && chosen.id !== chosenSet?.variants[0]?.id
      ? `Structure of ${variantLabel(chosenSet, chosen)}:`
      : undefined;
  const outline = design.component
    ? `${componentSummaryText(design.component, components, heading)}\n${structure}`
    : structure;
  let spec;
  if (format === "spec") {
    spec = specification();
    // The IDs select the main variant even for a whole component. The
    // public target distinguishes that case from an explicit selection.
    if (target?.component && !target.variant && !target.element && chosenSet?.variants.length > 1) {
      const owners = packageOwners(workspace);
      spec += "\n" + variantDifferences(chosenSet, (reference) =>
        owners.find((owner) => owner.manifest.packageId === reference.packageId)?.domain.tokens.get(reference.assetId)?.path);
    }
  }
  if (args[0] === "view") {
    const text =
      format === "wireframe"
        ? wireframeText()
        : format === "spec"
          ? spec
          : outline;
    const lines = text.split("\n");
    // A page outline reads whole; long ones page at 80 lines.
    const offset = integerOption(args, "--offset"),
      limit =
        flag(args, "--full") && !args.includes("--limit")
          ? lines.length
          : args.includes("--limit") ? integerOption(args, "--limit") : 80;
    const rest = limit > 0 ? lines.length - offset - limit : 0;
    return {
      ...receipt,
      format,
      ...(design.component && !countOnly ? { component: design.component } : {}),
      [format === "wireframe" ? "wireframe" : "outline"]:
        format === "wireframe"
          ? text
          : [...lines.slice(offset, offset + limit),
              ...(rest > 0 ? [`… ${rest} more line${rest === 1 ? "" : "s"}: add --offset ${offset + limit}`] : [])].join("\n"),
      ...(format === "outline" || format === "spec"
        ? {
            page: {
              unit: "lines",
              offset,
              limit,
              total: lines.length,
              hasMore: rest > 0,
            },
          }
        : { lineCount: lines.length, textLayout }),
      contentBytes: Buffer.byteLength(text),
      nextOperations: [
        {
          argv: ["check", packagePath, "--render", ...designArgs(args)],
          operation: "smallpen.check",
        },
      ],
    };
  }
  if (format === "png") {
    const render = design.render;
    const file = withExtension(destination, ".png") ?? artifactPath("render", "png");
    const { output, warning } = await publishOutputs(workspace, [file], async () => {
      checkArtifactExtension(file, format);
      const output = await writeOutput(file, render.bytes);
      const warning = destination && await staleEvidence(output, design, receipt.revision, format);
      return { output, warning };
    });
    const relevant = new Set([
      ...Object.keys(design.projection.nodes),
      ...(design.ancestors ?? []).map((node) => node.id),
    ]);
    return {
      ...receipt,
      output,
      ...(warning ? { warnings: [warning] } : {}),
      bytes: render.bytes.length,
      width: render.width,
      height: render.height,
      mimeType: render.mimeType,
      renderHash: render.renderHash,
      ...(flag(args, "--base64")
        ? { imageBase64: Buffer.from(render.bytes).toString("base64") }
        : {}),
      diagnostics: nameDiagnostics(
        design.layoutSnapshot.diagnostics.filter(
          (diagnostic) =>
            diagnostic.code !== "layout_projection_partial" ||
            relevant.has(diagnostic.nodeId),
        ),
        design.renderProjection ?? design.projection,
      ),
    };
  }
  const text = format === "spec" ? `${spec}\n`
    : `${JSON.stringify(receipt)}\n\n${format === "wireframe" ? wireframeText() : outline}\n`;
  const file = withExtension(destination, ".txt") ?? artifactPath(format, "txt");
  const { output, warning } = await publishOutputs(workspace, [file], async () => {
    checkArtifactExtension(file, format);
    const output = await writeOutput(file, text);
    const warning = destination && await staleEvidence(output, design, receipt.revision, format);
    return { output, warning };
  });
  return {
    ...receipt,
    output,
    ...(warning ? { warnings: [warning] } : {}),
    bytes: Buffer.byteLength(text),
    mimeType: "text/plain",
    textLayout,
    artifactHash: createHash("sha256").update(text).digest("hex"),
  };
}


// Measure all captions and samples together. A hugging component's authored
// width is only a seed; widening it to fit the caption would change the sample.
async function buildCompactSheet(workspace, items, { title, transparent = true, preview }) {
  const PAD = 24, GAP = 24, MAX_ROW = 960, MAX_LABEL = MAX_ROW - 2 * PAD;
  const rootId = "node_sheet_root";
  const nodes = {};
  const children = [];
  let seq = 0;
  const addText = (text, size = 12, weight = 600) => {
    const id = `node_sheet_${++seq}`;
    nodes[id] = {
      id, name: text, type: "TEXT", x: 0, y: 0, width: MAX_LABEL, height: 20, children: [],
      growType: "auto-width",
      fills: [{ color: "#334155", type: "solid" }],
      text, textStyle: { fontFamily: "Source Sans Pro", fontSize: size, fontWeight: weight, lineHeight: 1.3 },
    };
    children.push(id);
    return nodes[id];
  };
  const heading = addText(title, 16, 700);
  const cells = items.map(item => {
    const label = addText(item.label);
    if (!item.source && !item.swatch) return { label, width: item.width };
    const boxId = `node_sheet_${++seq}`;
    const box = nodes[boxId] = {
      id: boxId, name: item.label, type: "FRAME", x: 0, y: 0, width: item.width, height: item.height,
      fills: [], children: [],
    };
    children.push(boxId);
    if (item.source) {
      const prefix = `${boxId}::`;
      for (const [cid, child] of Object.entries(item.source.nodes)) {
        nodes[prefix + cid] = {
          ...structuredClone(child), id: prefix + cid,
          children: (child.children ?? []).map((g) => prefix + g),
          ...(cid === item.source.rootId ? { x: 0, y: 0 } : {}),
        };
      }
      box.children.push(prefix + item.source.rootId);
    } else {
      box.type = "RECTANGLE";
      box.cornerRadius = 6;
      box.fills.push({ color: item.swatch, type: "solid" });
    }
    return { label, box };
  });
  const root = nodes[rootId] = {
    id: rootId, name: title, type: "FRAME", x: 0, y: 0, width: MAX_ROW, height: 80,
    fills: transparent ? [] : [{ color: "#f8fafc", type: "solid" }], children,
  };
  const measure = async () => (await inspectProjection(workspace.product, { nodes, rootId }, workspace)).snapshot.nodes;
  let measured = await measure();
  const captions = [heading, ...cells.map(cell => cell.label)];
  const wrap = captions.filter(node => measured[node.id].bounds?.width > MAX_LABEL);
  if (wrap.length) {
    for (const node of wrap) node.growType = "auto-height";
    measured = await measure();
  }
  for (const node of captions) {
    const bounds = measured[node.id].bounds;
    if (bounds) {
      node.width = Math.ceil(bounds.width);
      node.height = Math.ceil(bounds.height);
    }
  }
  heading.x = heading.y = PAD;
  let x = PAD, y = PAD + heading.height + 12, rowH = 0;
  root.width = heading.width + 2 * PAD;
  for (const { label, box, width } of cells) {
    const sample = box?.children[0];
    const bounds = sample && measured[sample].bounds;
    if (bounds) {
      box.width = Math.ceil(bounds.width);
      box.height = Math.ceil(bounds.height);
    }
    const w = Math.max(label.width, box?.width ?? width);
    if (x > PAD && x + w + PAD > MAX_ROW) { x = PAD; y += rowH + GAP; rowH = 0; }
    label.x = x;
    label.y = y;
    if (box) {
      box.x = x;
      box.y = y + label.height + 6;
    }
    rowH = Math.max(rowH, label.height + (box ? 6 + box.height : 0));
    root.width = Math.max(root.width, x + w + PAD);
    x += w + GAP;
  }
  root.height = y + rowH + PAD;
  return { nodes, rootId, ...(preview ? { preview } : {}) };
}

export async function sheetDesign(args, workspace, part, target) {
  const selector = designSelector(args);
  let projection;
  if (part.tokens) {
    const items = part.tokens.map((item) => ({
      label: `${item.token.path}: ${typeof item.value === "string" ? item.value : JSON.stringify(item.value)}`,
      width: 180, height: item.token.type === "color" ? 44 : 24,
      swatch: item.token.type === "color" && /^#[0-9a-f]{3,8}$/i.test(String(item.value)) ? String(item.value) : undefined,
    }));
    projection = await buildCompactSheet(workspace, items, { title: "Tokens", transparent: false });
  } else {
    const { sets, allVariants } = part;
    let context;
    const items = [];
    const components = [];
    for (const { owner, set } of sets) {
      const chosen = allVariants ? set.variants : set.variants.slice(0, 1);
      const propsOf = (v) => Object.fromEntries((set.axes ?? []).map((a) => [a.name, v.selection?.[a.id]]));
      components.push({
        component: set.name,
        mode: allVariants ? "all-variants" : "representative",
        shownVariants: chosen.length,
        totalVariants: set.variants.length,
        shownSamples: chosen.length,
        totalSamples: set.variants.length,
        omittedVariants: set.variants.slice(chosen.length).map(propsOf),
        backdrops: [],
      });
      for (const variant of chosen) {
        const design = selectedDesign(workspace, selector, {
          componentId: set.id, packageId: owner.manifest.packageId, variantId: variant.id,
        });
        context ??= design.projection.context;
        const root = design.projection.nodes[design.projection.rootId];
        items.push({
          label: allVariants ? (variantLabel(set, variant) || set.name) : set.name,
          width: root?.width ?? 120,
          height: root?.height ?? 40,
          source: { nodes: design.projection.nodes, rootId: design.projection.rootId },
        });
      }
    }
    projection = {
      ...await buildCompactSheet(workspace, items, {
        title: allVariants ? sets[0].set.name : "Components",
        transparent: true,
        preview: { kind: "component-catalog", components },
      }),
      ...(context ? { context } : {}),
    };
  }
  return {
    projection,
    tree: createSemanticTree(workspace.product, projection),
    selection: { ...target, ...themeSettings(workspace).selection, ...(projection.context ? { context: projection.context } : {}) },
  };
}

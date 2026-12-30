// Task 5 end-to-end SmallPen headless session tests:
// Exercises the compiled SmallPen renderer.mjs (`createSpbsSession`) on:
//  - A/B/C/D pixel parity on identical input
//  - mixed document fallback with explicit reason
//  - switching modes (resident -> unsupported op -> materialize & normal export)
//  - repeated export & idempotent retry (no stale geometry, no extra revision)
//  - save/reopen round-trip through existing SmallPen HTML format (unchanged format)
//  - rendering/executing after disposal
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
import { Script, rangeEdit } from "../spbs.mjs";
import { buildFlatRectFixture, buildMixedFixture } from "./scene-bench.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const smallpenRoot = resolve(__dirname, "../../..");
const distArtifacts = resolve(smallpenRoot, "dist/spbs-rust/artifacts");
const directDir = join(distArtifacts, "spbs-direct-release");
const defaultDir = join(distArtifacts, "baseline-release");
const rendererMjsPath = resolve(
  smallpenRoot,
  "dist/spbs-rust/artifacts/renderer-candidate.mjs",
);
const require = createRequire(join(smallpenRoot, "package.json"));
const { PNG } = require("pngjs");

async function loadBundledRenderer(wasmDir) {
  const [renderer, factory, wasmBytes] = await Promise.all([
    import(pathToFileURL(rendererMjsPath).href),
    import(pathToFileURL(join(wasmDir, "render-wasm.js")).href),
    readFile(join(wasmDir, "render-wasm.wasm")),
  ]);
  const mod = await factory.default({
    wasmBinary: wasmBytes,
    noInitialRun: true,
  });
  renderer.initialize(mod);
  return { renderer, mod };
}

async function makeRequest(pkgId, projection) {
  const nodeIds = Object.fromEntries(
    await Promise.all(
      Object.keys(projection.nodes).map(async (id) => [
        id,
        await stableRuntimeUuid(pkgId, "render-node", id),
      ]),
    ),
  );
  return {
    snapshot: {
      manifest: { packageId: pkgId, entries: { assets: [] } },
      entries: {},
      runtime: { file: "e2e", fonts: {}, media: {} },
      libraries: [],
    },
    nodes: projection.nodes,
    nodeIds,
    rootId: projection.rootId,
    scale: 1,
    measureOnly: false,
    forExport: false,
    fontFamilies: [],
    fonts: [],
    images: [],
  };
}

function assertPixelsIdentical(pngA, pngB, label) {
  const a = PNG.sync.read(Buffer.from(pngA));
  const b = PNG.sync.read(Buffer.from(pngB));
  assert.equal(a.width, b.width, `${label}: width mismatch`);
  assert.equal(a.height, b.height, `${label}: height mismatch`);
  assert.equal(
    Buffer.compare(a.data, b.data),
    0,
    `${label}: RGBA pixel mismatch`,
  );
}

test("mixed document falls back cleanly through renderer.mjs normal export", async () => {
  const { renderer, mod } = await loadBundledRenderer(directDir);
  try {
    const mixed = buildMixedFixture({ rectCount: 20 });
    const req = await makeRequest("pkg_e2e_mixed", mixed.projection);
    const session = renderer.createSpbsSession({});
    const loaded = session.load(req);
    assert.equal(loaded.mode, "fallback");
    assert.match(
      loaded.reason,
      /child-strokes|child-shadow|unsupported-child-type/,
    );
    assert.ok(loaded.render.bytes.byteLength > 0);

    const normal = renderer.render(req);
    assertPixelsIdentical(
      loaded.render.bytes,
      normal.bytes,
      "fallback matches normal render",
    );
    session.dispose();
  } finally {
    mod._clean_up();
  }
});

test("default artifact without SPBS exports falls back cleanly via createSpbsSession", async () => {
  const { renderer, mod } = await loadBundledRenderer(defaultDir);
  try {
    const flat = buildFlatRectFixture(20, { width: 300, height: 200, seed: 3 });
    const req = await makeRequest("pkg_e2e_default", flat.projection);
    const session = renderer.createSpbsSession({});
    assert.equal(session.capabilities().available, false);
    const loaded = session.load(req);
    assert.equal(loaded.mode, "fallback");
    assert.equal(loaded.reason, "missing-spbs-exports");
    const normal = renderer.render(req);
    assertPixelsIdentical(
      loaded.render.bytes,
      normal.bytes,
      "default fallback",
    );
    session.dispose();
  } finally {
    mod._clean_up();
  }
});

test("resident C and D sessions support repeated export, idempotent retry, unsupported-op fallback, HTML save/reopen, and disposal", async () => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-spbs-html-"));
  const pkgPath = join(dir, "flat.smallpen");
  await mkdir(join(pkgPath, "pages"), { recursive: true });
  await writeFile(
    join(pkgPath, "index.html"),
    '<!doctype html>\n<html>\n<head>\n  <meta charset="utf-8">\n  <title>Flat SPBS</title>\n  <meta name="smallpen:package-id" content="pkg_spbs_html">\n</head>\n<body></body>\n</html>\n',
  );
  await writeFile(join(pkgPath, "tokens.css"), ":root {\n}\n");

  const writePageHtml = async (rects) => {
    const items = rects
      .map(
        (r) =>
          `  <div data-shape="rectangle" data-name="${r.name}" class="left-[${r.x}px] top-[${r.y}px] w-[${r.width}px] h-[${r.height}px] bg-[${r.color}] opacity-[${r.opacity}]"></div>`,
      )
      .join("\n");
    const html = `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Flat</title>
  <link rel="stylesheet" href="../tokens.css">
</head>
<body data-name="Flat board" class="w-[320px] h-[240px] bg-[#ffffff]">
${items}
</body>
</html>
`;
    await writeFile(join(pkgPath, "pages", "Flat.html"), html);
  };

  const initialRects = [
    {
      name: "Card A",
      x: 16,
      y: 20,
      width: 100,
      height: 80,
      color: "#ef4444",
      opacity: 1,
    },
    {
      name: "Card B",
      x: 80,
      y: 60,
      width: 120,
      height: 90,
      color: "#3b82f6",
      opacity: 0.5,
    },
    {
      name: "Card C",
      x: 210,
      y: 120,
      width: 80,
      height: 70,
      color: "#10b981",
      opacity: 0.8,
    },
  ];
  await writePageHtml(initialRects);

  const { renderer, mod } = await loadBundledRenderer(directDir);
  try {
    const product = await openPackage(pkgPath);
    const resolved = resolveDesignView(product, {});
    const projection = projectDesignView(product, resolved, {});
    const req = await makeRequest(product.manifest.packageId, projection);

    // Baseline A render
    const aBytes = renderer.render(req).bytes;

    for (const directOnly of [false, true]) {
      const session = renderer.createSpbsSession({ directOnly });
      const loaded = session.load(req);
      assert.equal(loaded.mode, directOnly ? "direct-d" : "integrated-c");
      assert.equal(loaded.rowCount, 3);

      // Repeated exports match A identically.
      const r1 = session.render(1);
      const r2 = session.render(1);
      assertPixelsIdentical(r1.bytes, aBytes, `${loaded.mode} initial vs A`);
      assertPixelsIdentical(r2.bytes, aBytes, `${loaded.mode} repeat vs A`);

      // Apply an edit and immediately retry with same operationId -> no extra revision!
      const script = new Script(1, 0, 2)
        .add("x", 0, 24)
        .set("opacity", 1, 0.75)
        .finish();
      const rec1 = session.execute(script, { operationId: 42 });
      assert.equal(rec1.revision, 1);
      assert.equal(rec1.changed, 2);
      assert.equal(rec1.replayed, false);

      const recRetry = session.execute(script, {
        operationId: 42,
        expectedRevision: 0,
      });
      assert.equal(recRetry.replayed, true);
      assert.equal(recRetry.revision, 1);

      const editedBytes = session.render(1).bytes;
      assert.notEqual(Buffer.compare(editedBytes, aBytes), 0);

      // Materialize committed geometry (preserving original metadata like `name`)
      // and write back through existing HTML format, then reopen and verify parity!
      const matNodes = session.materialize();
      const childIds = matNodes[projection.rootId].children;
      assert.equal(matNodes[childIds[0]].name, "Card A");
      assert.equal(matNodes[childIds[0]].x, 40);
      assert.equal(matNodes[childIds[1]].opacity, 0.75);

      const updatedRects = childIds.map((id, idx) => ({
        name: matNodes[id].name,
        x: matNodes[id].x,
        y: matNodes[id].y,
        width: matNodes[id].width,
        height: matNodes[id].height,
        color: initialRects[idx].color,
        opacity: matNodes[id].opacity,
      }));
      await writePageHtml(updatedRects);
      const reopened = await openPackage(pkgPath);
      const reopenedProj = projectDesignView(
        reopened,
        resolveDesignView(reopened, {}),
        {},
      );
      const reopenedReq = await makeRequest(
        reopened.manifest.packageId,
        reopenedProj,
      );

      // Switch mode: unsupported operation exits via exportWithFallback using committed geometry.
      const fallbackExport = session.exportWithFallback(null);
      assert.equal(fallbackExport.mode, "fallback");
      assertPixelsIdentical(
        fallbackExport.render.bytes,
        editedBytes,
        `${loaded.mode} exportWithFallback matches committed resident render`,
      );

      const reopenedBytes = renderer.render(reopenedReq).bytes;
      assertPixelsIdentical(
        reopenedBytes,
        editedBytes,
        `${loaded.mode} HTML save/reopen matches resident render`,
      );

      // Restore initial HTML for next mode iteration.
      await writePageHtml(initialRects);

      // Disposal must explicitly reject further calls.
      session.dispose();
      assert.throws(() => session.render(1), /disposed/);
      assert.throws(
        () =>
          session.execute(rangeEdit(1, 1, "add", "x", 0, 1, 1), {
            operationId: 99,
          }),
        /disposed/,
      );
      assert.throws(() => session.load(req), /disposed/);
    }
  } finally {
    mod._clean_up();
    await rm(dir, { recursive: true, force: true });
  }
});

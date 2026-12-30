// Tests for Approach B (LegacyPoolSession) covering Task 2 acceptance criteria:
// 0, 1, 100, 1%, 100% changed rows; disjoint edits; A->B->A scene switches;
// transparent overlap; offscreen-to-onscreen moves; unsupported scene fallback;
// bounds readback and RGBA pixel parity against fresh full renders.
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stableRuntimeUuid } from "@smallpen/core";
import { Script, rangeEdit } from "../spbs.mjs";
import {
  LegacyPoolSession,
  checkEligibility,
  coalesceRows,
} from "./session.mjs";
import {
  buildFlatRectFixture,
  buildMixedFixture,
  renderBaselineA,
} from "./scene-bench.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const smallpenRoot = resolve(__dirname, "../../..");
const releaseDir = resolve(
  smallpenRoot,
  "dist/spbs-rust/artifacts/baseline-release",
);
const runtimeDir = resolve(smallpenRoot, "packages/local-package/runtime");
const wasmDir = existsSync(join(releaseDir, "render-wasm.wasm"))
  ? releaseDir
  : runtimeDir;
const require = createRequire(join(smallpenRoot, "package.json"));
const { PNG } = require("pngjs");

async function createRenderer() {
  const wasmBytes = readFileSync(join(wasmDir, "render-wasm.wasm"));
  const { default: factory } = await import(
    pathToFileURL(join(wasmDir, "render-wasm.js")).href
  );
  const mod = await factory({ wasmBinary: wasmBytes, noInitialRun: true });
  mod._init_headless(0, 0);
  return mod;
}

async function makeNodeIds(pkgId, projection) {
  return Object.fromEntries(
    await Promise.all(
      Object.keys(projection.nodes).map(async (id) => [
        id,
        await stableRuntimeUuid(pkgId, "render-node", id),
      ]),
    ),
  );
}

function assertPixelsIdentical(pngA, pngB, label) {
  const a = PNG.sync.read(Buffer.from(pngA));
  const b = PNG.sync.read(Buffer.from(pngB));
  assert.equal(a.width, b.width, `${label}: width mismatch`);
  assert.equal(a.height, b.height, `${label}: height mismatch`);
  assert.equal(
    Buffer.compare(a.data, b.data),
    0,
    `${label}: RGBA pixels differ from fresh full render`,
  );
}

async function freshFullRender(projection, nodeIds) {
  const freshMod = await createRenderer();
  try {
    const freshSession = new LegacyPoolSession(freshMod);
    const loaded = freshSession.load(projection, nodeIds);
    assert.equal(loaded.mode, "resident-b");
    return freshSession.render(1);
  } finally {
    freshMod._clean_up();
  }
}

test("coalesceRows merges adjacent indices and separates disjoint ranges", () => {
  assert.deepEqual(coalesceRows([]), []);
  assert.deepEqual(coalesceRows([5]), [[5, 1]]);
  assert.deepEqual(coalesceRows([1, 2, 3, 10, 11, 20]), [
    [1, 3],
    [10, 2],
    [20, 1],
  ]);
});

test("0, 1, 100, 1% and 100% changed rows match fresh full renders with minimal submissions", async () => {
  const n = 1000;
  const fixture = buildFlatRectFixture(n, {
    width: 400,
    height: 300,
    seed: 42,
  });
  const nodeIds = await makeNodeIds("pkg_b_1000", fixture.projection);
  const mod = await createRenderer();
  try {
    const session = new LegacyPoolSession(mod);
    const loaded = session.load(fixture.projection, nodeIds, {
      boardHandle: 1,
    });
    assert.equal(loaded.mode, "resident-b");
    assert.equal(session.stats.poolResets, 1);

    const img0 = session.render(1);
    const ref0 = await freshFullRender(fixture.projection, nodeIds);
    assertPixelsIdentical(img0.bytes, ref0.bytes, "initial load");

    // 0 changed rows (no-op: add 0) -> submits nothing, no version bump, 0 pool resets.
    session.resetStats();
    const r0 = session.applyScript(rangeEdit(1, 0, "add", "x", 0, n, 0), {
      operationId: 1,
    });
    assert.equal(r0.changedCells, 0);
    assert.equal(r0.revision, 0);
    assert.equal(r0.submittedRows, 0);
    assert.equal(session.stats.batchCalls, 0);
    assert.equal(session.stats.poolResets, 0);

    // 1 changed row -> submits exactly 1 row, 1 batch, 0 pool resets.
    session.resetStats();
    const r1 = session.applyScript(rangeEdit(1, 0, "add", "x", 7, 1, 25), {
      operationId: 2,
    });
    assert.equal(r1.changedCells, 1);
    assert.equal(r1.revision, 1);
    assert.equal(r1.submittedRows, 1);
    assert.equal(session.stats.batchCalls, 1);
    assert.equal(session.stats.poolResets, 0);
    const orig7 = fixture.projection.nodes["r_7"];
    const b7 = session.getRowBounds(7);
    assert.ok(
      Math.abs(b7.centerX - (orig7.x + 25 + orig7.width / 2)) < 0.05,
      `bounds centerX mismatch: ${JSON.stringify(b7)}`,
    );
    const img1 = session.render(1);
    const ref1 = await freshFullRender(
      session.materializeProjection(),
      nodeIds,
    );
    assertPixelsIdentical(img1.bytes, ref1.bytes, "1 changed row");

    // 1% changed rows (10 rows) -> submits 10 rows.
    session.resetStats();
    const r1pct = session.applyScript(
      rangeEdit(1, 1, "add", "y", 100, 10, 15),
      {
        operationId: 3,
      },
    );
    assert.equal(r1pct.submittedRows, 10);
    assert.equal(session.stats.poolResets, 0);
    const img1pct = session.render(1);
    const ref1pct = await freshFullRender(
      session.materializeProjection(),
      nodeIds,
    );
    assertPixelsIdentical(img1pct.bytes, ref1pct.bytes, "1% changed rows");

    // 100 changed rows -> submits 100 rows.
    session.resetStats();
    const r100 = session.applyScript(
      rangeEdit(1, 2, "add", "x", 200, 100, -5),
      { operationId: 4 },
    );
    assert.equal(r100.submittedRows, 100);
    assert.equal(session.stats.poolResets, 0);
    const img100 = session.render(1);
    const ref100 = await freshFullRender(
      session.materializeProjection(),
      nodeIds,
    );
    assertPixelsIdentical(img100.bytes, ref100.bytes, "100 changed rows");

    // 100% changed rows -> submits all n rows, still 0 pool resets.
    session.resetStats();
    const rAll = session.applyScript(rangeEdit(1, 3, "add", "x", 0, n, 3), {
      operationId: 5,
    });
    assert.equal(rAll.submittedRows, n);
    assert.equal(session.stats.poolResets, 0);
    const imgAll = session.render(1);
    const refAll = await freshFullRender(
      session.materializeProjection(),
      nodeIds,
    );
    assertPixelsIdentical(imgAll.bytes, refAll.bytes, "100% changed rows");
  } finally {
    mod._clean_up();
  }
});

test("disjoint edits, transparent overlap, offscreen-to-onscreen move, and A->B->A scene switches", async () => {
  const mod = await createRenderer();
  try {
    const session = new LegacyPoolSession(mod);

    // Scene A: transparent overlapping rectangles + one offscreen rectangle.
    const sceneA = {
      rootId: "boardA",
      nodes: {
        boardA: {
          id: "boardA",
          name: "Board A",
          type: "FRAME",
          x: 0,
          y: 0,
          width: 200,
          height: 200,
          opacity: 1,
          visible: true,
          fills: [{ type: "solid", color: "#ffffff", opacity: 1 }],
          children: ["a0", "a1", "a2", "a3"],
          "show-content": false,
        },
        a0: {
          id: "a0",
          name: "Red base",
          type: "RECTANGLE",
          x: 20,
          y: 20,
          width: 100,
          height: 100,
          opacity: 1,
          visible: true,
          fills: [{ type: "solid", color: "#ff0000", opacity: 1 }],
          children: [],
        },
        a1: {
          id: "a1",
          name: "Translucent blue overlap",
          type: "RECTANGLE",
          x: 60,
          y: 60,
          width: 100,
          height: 100,
          opacity: 0.5,
          visible: true,
          fills: [{ type: "solid", color: "#0000ff", opacity: 1 }],
          children: [],
        },
        a2: {
          id: "a2",
          name: "Green mid",
          type: "RECTANGLE",
          x: 140,
          y: 10,
          width: 40,
          height: 40,
          opacity: 0.75,
          visible: true,
          fills: [{ type: "solid", color: "#00cc44", opacity: 1 }],
          children: [],
        },
        a3: {
          id: "a3",
          name: "Offscreen yellow",
          type: "RECTANGLE",
          x: 300, // completely outside 200x200 board clip!
          y: 30,
          width: 60,
          height: 60,
          opacity: 1,
          visible: true,
          fills: [{ type: "solid", color: "#ffcc00", opacity: 1 }],
          children: [],
        },
      },
    };
    const idsA = await makeNodeIds("pkg_scene_a", sceneA);
    session.load(sceneA, idsA, { boardHandle: 1 });
    const imgA0 = session.render(1);
    const refA0 = await freshFullRender(sceneA, idsA);
    assertPixelsIdentical(imgA0.bytes, refA0.bytes, "Scene A initial overlap");

    // Disjoint edit: modify row 0 (a0) and row 3 (a3 moves offscreen -> onscreen!).
    session.resetStats();
    const disjoint = new Script(1, 0, 3)
      .add("x", 0, 10)
      .set("opacity", 1, 0.35)
      .set("x", 3, 40) // moves offscreen yellow onscreen at x=40!
      .finish();
    const resDisjoint = session.applyScript(disjoint, { operationId: 10 });
    // Rows 0, 1 coalesced into [0, 2]; row 3 separate [3, 1].
    assert.deepEqual(resDisjoint.dirtyRuns, [
      [0, 2],
      [3, 1],
    ]);
    assert.equal(resDisjoint.submittedRows, 3);
    assert.equal(session.stats.poolResets, 0);

    const imgA1 = session.render(1);
    // Must differ from imgA0 because offscreen yellow moved onscreen and overlap opacity changed.
    assert.notEqual(
      Buffer.compare(imgA0.bytes, imgA1.bytes),
      0,
      "Offscreen-to-onscreen move must change rendered pixels",
    );
    const refA1 = await freshFullRender(session.materializeProjection(), idsA);
    assertPixelsIdentical(
      imgA1.bytes,
      refA1.bytes,
      "Scene A after disjoint + offscreen-to-onscreen move",
    );

    // Switch A -> B (completely different colors/geometry/IDs).
    const sceneB = buildFlatRectFixture(25, {
      width: 200,
      height: 200,
      seed: 99,
    }).projection;
    const idsB = await makeNodeIds("pkg_scene_b", sceneB);
    session.load(sceneB, idsB, { boardHandle: 2 });
    const imgB = session.render(1);
    const refB = await freshFullRender(sceneB, idsB);
    assertPixelsIdentical(imgB.bytes, refB.bytes, "Scene B after A->B switch");

    // Switch B -> A again: verify zero ID or style leakage!
    session.load(sceneA, idsA, { boardHandle: 1 });
    const imgA2 = session.render(1);
    assertPixelsIdentical(
      imgA2.bytes,
      refA0.bytes,
      "Scene A after A->B->A switch (no leakage)",
    );

    // Unsupported mixed scene must route cleanly to fallback.
    const mixed = buildMixedFixture({ rectCount: 20 });
    const elig = checkEligibility(mixed.projection);
    assert.equal(elig.eligible, false);
    const fallbackRes = session.load(mixed.projection, {});
    assert.equal(fallbackRes.mode, "fallback");
    assert.equal(session.active, false);
  } finally {
    mod._clean_up();
  }
});

test("Approach B matches real packaged headless exporter (Approach A) RGBA pixels exactly", async () => {
  const fixture = buildFlatRectFixture(200, {
    width: 400,
    height: 300,
    seed: 77,
  });
  const nodeIds = await makeNodeIds(
    fixture.product.manifest.packageId,
    fixture.projection,
  );
  const aPng = await renderBaselineA(
    fixture.product,
    fixture.projection,
    wasmDir,
  );
  const mod = await createRenderer();
  try {
    const session = new LegacyPoolSession(mod);
    session.load(fixture.projection, nodeIds, { boardHandle: 1 });
    const bPng = session.render(1).bytes;
    assertPixelsIdentical(
      bPng,
      aPng,
      "Approach B vs real Approach A (initial)",
    );

    // Apply an edit and compare materialized projection rendered via real Approach A!
    session.applyScript(rangeEdit(1, 0, "add", "x", 10, 20, 12.5), {
      operationId: 1,
    });
    const bEditedPng = session.render(1).bytes;
    const aEditedPng = await renderBaselineA(
      fixture.product,
      session.materializeProjection(),
      wasmDir,
    );
    assertPixelsIdentical(
      bEditedPng,
      aEditedPng,
      "Approach B vs real Approach A (after edit)",
    );
  } finally {
    mod._clean_up();
  }
});

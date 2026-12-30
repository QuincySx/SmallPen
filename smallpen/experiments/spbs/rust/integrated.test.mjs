// Task 4 integration tests: exercises the real Emscripten candidate artifact
// (--features spbs) AND the default fallback artifact (without spbs).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { stableRuntimeUuid } from "@smallpen/core";
import { Script, rangeEdit, readCell } from "../spbs.mjs";
import {
  IntegratedSpbsSession,
  SPBS_ABI_VERSION,
  detectSpbsCapabilities,
} from "./integrated.mjs";
import { LegacyPoolSession } from "./session.mjs";
import { buildFlatRectFixture, renderBaselineA } from "./scene-bench.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const smallpenRoot = resolve(__dirname, "../../..");
const distArtifacts = resolve(smallpenRoot, "dist/spbs-rust/artifacts");
const candidateDir = process.env.SPBS_CANDIDATE_DIR
  ? resolve(process.env.SPBS_CANDIDATE_DIR)
  : join(distArtifacts, "spbs-release");
const directDir = join(distArtifacts, "spbs-direct-release");
const defaultDir = join(distArtifacts, "baseline-release");
const require = createRequire(join(smallpenRoot, "package.json"));
const { PNG } = require("pngjs");

async function loadWasm(dir) {
  const wasmBytes = readFileSync(join(dir, "render-wasm.wasm"));
  const { default: factory } = await import(
    pathToFileURL(join(dir, "render-wasm.js")).href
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
    `${label}: RGBA pixel mismatch`,
  );
}

test("default artifact lacks SPBS exports and falls back cleanly", async () => {
  const mod = await loadWasm(defaultDir);
  try {
    const caps = detectSpbsCapabilities(mod);
    assert.equal(caps.available, false);
    const fixture = buildFlatRectFixture(10, {
      width: 200,
      height: 200,
      seed: 1,
    });
    const ids = await makeNodeIds("pkg_default_fallback", fixture.projection);
    const session = new IntegratedSpbsSession(mod);
    assert.equal(session.isSupported(), false);
    const res = session.load(fixture.projection, ids);
    assert.equal(res.mode, "fallback");
    assert.equal(res.reason, "missing-spbs-exports");
    // Default build remains fully usable with LegacyPoolSession (Approach B).
    const legacy = new LegacyPoolSession(mod);
    assert.equal(legacy.load(fixture.projection, ids).mode, "resident-b");
    assert.ok(legacy.render(1).bytes.byteLength > 0);
  } finally {
    mod._clean_up();
  }
});

test("integrated C uses single memory, zero JS 112-byte batches, stable UUIDs, and matches A/B pixels", async () => {
  const fixture = buildFlatRectFixture(250, {
    width: 400,
    height: 300,
    seed: 88,
  });
  const ids = await makeNodeIds(
    fixture.product.manifest.packageId,
    fixture.projection,
  );
  const refPngA = await renderBaselineA(
    fixture.product,
    fixture.projection,
    defaultDir,
  );

  const mod = await loadWasm(candidateDir);
  try {
    const caps = detectSpbsCapabilities(mod);
    assert.equal(caps.available, true);
    assert.equal(caps.abiVersion, SPBS_ABI_VERSION);

    // Spy on _set_shapes_batch to prove ZERO intermediate 112-byte JS batches!
    let batchCalls = 0;
    const origBatch = mod._set_shapes_batch;
    mod._set_shapes_batch = function (...args) {
      batchCalls++;
      return origBatch.apply(this, args);
    };

    const session = new IntegratedSpbsSession(mod);
    const loaded = session.load(fixture.projection, ids, { boardHandle: 1 });
    assert.equal(loaded.mode, "integrated-c");
    assert.equal(batchCalls, 0, "spbs_load must not call JS _set_shapes_batch");
    assert.equal(session.poolShapeCount(), 251);

    const img0 = session.render(1);
    assertPixelsIdentical(img0.bytes, refPngA, "Integrated C initial vs A");

    // Edit 20 rows via rangeEdit inside the single WASM instance.
    const edit = rangeEdit(1, 0, "add", "x", 10, 20, 15.5);
    const exec1 = session.execute(edit, { operationId: 1 });
    assert.equal(exec1.ok, true);
    assert.equal(exec1.receipt.revision, 1);
    assert.equal(exec1.receipt.changed, 20);
    assert.equal(exec1.receipt.dirtyRows, 20);
    assert.equal(exec1.receipt.replayed, false);
    assert.equal(batchCalls, 0, "spbs_execute must send zero JS batches");

    // Immediate retry with same operationId & bytes replays receipt without double-applying!
    const retry = session.execute(edit, {
      operationId: 1,
      expectedRevision: 0,
    });
    assert.equal(retry.ok, true);
    assert.equal(retry.receipt.replayed, true);
    assert.equal(retry.receipt.revision, 1);

    // Same operationId with different bytes -> Conflict (-7).
    const diffEdit = rangeEdit(1, 0, "add", "x", 10, 20, 16.5);
    const conflict = session.execute(diffEdit, {
      operationId: 1,
      expectedRevision: 0,
    });
    assert.equal(conflict.ok, false);
    assert.equal(conflict.code, -7);

    // Stable UUID readback matches shifted geometry!
    const orig10 = fixture.projection.nodes["r_10"];
    const b10 = session.getRowBounds(10);
    assert.ok(
      Math.abs(b10.centerX - (orig10.x + 15.5 + orig10.width / 2)) < 0.05,
      `stable UUID bounds mismatch: ${JSON.stringify(b10)}`,
    );

    const img1 = session.render(1);
    const refEditedA = await renderBaselineA(
      fixture.product,
      session.materializeProjection(),
      defaultDir,
    );
    assertPixelsIdentical(img1.bytes, refEditedA, "Integrated C edited vs A");
    assert.equal(batchCalls, 0);
  } finally {
    mod._clean_up();
  }
});

test("injected failure after first write rolls back columns, recovers pool, and allows safe subsequent edits", async () => {
  const fixture = buildFlatRectFixture(20, {
    width: 300,
    height: 200,
    seed: 55,
  });
  // Put -0.0 on row 0 x to verify bit-exact signed-zero restoration on rollback.
  fixture.projection.nodes["r_0"].x = -0;
  const ids = await makeNodeIds("pkg_rollback", fixture.projection);

  const mod = await loadWasm(candidateDir);
  try {
    const session = new IntegratedSpbsSession(mod);
    const loaded = session.load(fixture.projection, ids, { boardHandle: 1 });
    assert.equal(loaded.mode, "integrated-c");

    const beforeColumns = session.readColumns();
    const beforePng = session.render(1).bytes;
    const beforeBounds1 = session.getRowBounds(1);

    // Arm fault injection: fail after the 1st of 5 shape writes!
    mod._spbs_debug_fail_after(1, 0);
    const multiEdit = rangeEdit(1, 0, "add", "x", 0, 5, 50);
    const failed = session.execute(multiEdit, { operationId: 10 });
    assert.equal(failed.ok, false);
    assert.equal(failed.code, -100, "expected rolled-back sync error");

    // Columns must be bit-for-bit identical (including -0.0), pool recovered, pixels identical!
    const afterRollbackColumns = session.readColumns();
    assert.equal(
      Buffer.compare(afterRollbackColumns, beforeColumns),
      0,
      "SPBS columns must be restored bit-for-bit after sync failure",
    );
    assert.equal(session.revision, 0);
    assert.deepEqual(session.getRowBounds(1), beforeBounds1);
    assertPixelsIdentical(
      session.render(1).bytes,
      beforePng,
      "pixels after rollback must match pre-failure state",
    );

    // Subsequent valid edit with same revision 0 succeeds cleanly!
    const goodEdit = new Script(1, 0, 2)
      .add("x", 0, 25)
      .add("y", 1, 15)
      .finish();
    const ok = session.execute(goodEdit, { operationId: 11 });
    assert.equal(ok.ok, true);
    assert.equal(ok.receipt.revision, 1);
    const cols = session.readColumns();
    assert.equal(readCell(cols, "x", 0), 25);

    // Now inject BOTH sync failure AND recovery failure -> explicit invalidation (-101)!
    mod._spbs_debug_fail_after(1, 1);
    const fatal = session.execute(rangeEdit(1, 1, "add", "x", 0, 5, 10), {
      operationId: 12,
    });
    assert.equal(fatal.ok, false);
    assert.equal(fatal.code, -101);
    assert.equal(session.active, false);

    // Further calls against invalidated session fail with InvalidSession (-8).
    const afterFatal = session.execute(rangeEdit(1, 1, "add", "x", 0, 1, 1), {
      operationId: 13,
      sessionToken: loaded.sessionToken,
    });
    assert.equal(afterFatal.ok, false);
    assert.equal(afterFatal.code, -8);
  } finally {
    mod._clean_up();
  }
});

test("pool reset invalidates resident SPBS session and memory growth preserves safety", async () => {
  const fixture = buildFlatRectFixture(10_000, {
    width: 400,
    height: 300,
    seed: 12,
  });
  const ids = await makeNodeIds("pkg_mem_grow", fixture.projection);
  const mod = await loadWasm(candidateDir);
  try {
    const session = new IntegratedSpbsSession(mod);
    const loaded = session.load(fixture.projection, ids, { boardHandle: 1 });
    assert.equal(loaded.mode, "integrated-c");

    // Force a large allocation to exercise memory views refresh cleanly.
    const bigPtr = mod._alloc_bytes(16 * 1024 * 1024);
    assert.ok(bigPtr);
    mod._free_bytes();

    // Resident session still executes and renders cleanly after memory ops.
    const ok = session.execute(rangeEdit(1, 0, "add", "x", 0, 100, 5), {
      operationId: 1,
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.receipt.revision, 1);
    assert.ok(session.render(1).bytes.byteLength > 0);

    // Calling _init_shapes_pool directly releases SPBS state & invalidates token.
    mod._init_shapes_pool(10);
    const staleAfterPoolReset = session.execute(
      rangeEdit(1, 1, "add", "x", 0, 1, 1),
      { operationId: 2 },
    );
    assert.equal(staleAfterPoolReset.ok, false);
    assert.equal(staleAfterPoolReset.code, -8);
  } finally {
    mod._clean_up();
  }
});

test("Approach D direct column drawing materializes zero Shapes and matches A/C on overlaps, zoom, fractional coords, edges, and offscreen moves/pans", async () => {
  const scene = {
    rootId: "boardD",
    nodes: {
      boardD: {
        id: "boardD",
        name: "Board D",
        type: "FRAME",
        x: 0,
        y: 0,
        width: 240,
        height: 180,
        opacity: 1,
        visible: true,
        fills: [{ type: "solid", color: "#ffffff", opacity: 1 }],
        children: ["d0", "d1", "d2", "d3", "d4", "d5"],
        "show-content": false,
      },
      d0: {
        id: "d0",
        name: "Fractional edge left-top",
        type: "RECTANGLE",
        x: -10.35,
        y: -5.75,
        width: 60.4,
        height: 55.25,
        opacity: 1,
        visible: true,
        fills: [{ type: "solid", color: "#e11d48", opacity: 1 }],
        children: [],
      },
      d1: {
        id: "d1",
        name: "Translucent overlap 1",
        type: "RECTANGLE",
        x: 30.25,
        y: 25.5,
        width: 90.75,
        height: 80.5,
        opacity: 0.5,
        visible: true,
        fills: [{ type: "solid", color: "#2563eb", opacity: 1 }],
        children: [],
      },
      d2: {
        id: "d2",
        name: "Translucent overlap 2 (rgba fill + shape opacity)",
        type: "RECTANGLE",
        x: 75.1,
        y: 50.9,
        width: 85.3,
        height: 70.6,
        opacity: 0.65,
        visible: true,
        fills: [{ type: "solid", color: "#16a34a", opacity: 0.8 }],
        children: [],
      },
      d3: {
        id: "d3",
        name: "Right-bottom viewport edge",
        type: "RECTANGLE",
        x: 205.5,
        y: 145.5,
        width: 60,
        height: 60,
        opacity: 1,
        visible: true,
        fills: [{ type: "solid", color: "#f59e0b", opacity: 1 }],
        children: [],
      },
      d4: {
        id: "d4",
        name: "Zero opacity invisible",
        type: "RECTANGLE",
        x: 10,
        y: 10,
        width: 100,
        height: 100,
        opacity: 0,
        visible: true,
        fills: [{ type: "solid", color: "#000000", opacity: 1 }],
        children: [],
      },
      d5: {
        id: "d5",
        name: "Offscreen rect",
        type: "RECTANGLE",
        x: 350,
        y: 40,
        width: 50,
        height: 50,
        opacity: 1,
        visible: true,
        fills: [{ type: "solid", color: "#9333ea", opacity: 1 }],
        children: [],
      },
    },
  };
  const product = {
    manifest: { packageId: "pkg_direct_d", entries: { assets: [] } },
    entries: {},
    runtime: { file: "d", fonts: {}, media: {} },
    blobs: new Map(),
    revision: "rev_0",
  };
  const ids = await makeNodeIds("pkg_direct_d", scene);

  const modC = await loadWasm(directDir);
  const modD = await loadWasm(directDir);
  try {
    assert.equal(detectSpbsCapabilities(modD).directDraw, true);

    const sessionC = new IntegratedSpbsSession(modC, { directOnly: false });
    const sessionD = new IntegratedSpbsSession(modD, { directOnly: true });

    const loadC = sessionC.load(scene, ids, { boardHandle: 1 });
    const loadD = sessionD.load(scene, ids, { boardHandle: 1 });
    assert.equal(loadC.mode, "integrated-c");
    assert.equal(loadD.mode, "direct-d");

    // Materialized Shapes: C has 7 (root + 6 rects); D has 0!
    assert.equal(sessionC.poolShapeCount(), 7);
    assert.equal(sessionD.poolShapeCount(), 0);
    // Resident bytes in D: (20 + 40*6) + 6*16 + 6*4 = 380 bytes!
    assert.equal(modD._spbs_resident_bytes(), 20 + 60 * 6);

    // Compare D vs C AND real Approach A at scale=1 and zoom scale=2 and scale=0.5!
    const refA = await renderBaselineA(product, scene, defaultDir);
    const imgD1 = sessionD.render(1);
    const imgC1 = sessionC.render(1);
    // Culled: d4 has opacity 0, d5 is offscreen -> only 4 drawn rows!
    assert.equal(modD._spbs_last_drawn_rows(), 4);
    assertPixelsIdentical(imgD1.bytes, imgC1.bytes, "D vs C scale=1");
    assertPixelsIdentical(imgD1.bytes, refA, "D vs real A scale=1");

    assertPixelsIdentical(
      sessionD.render(2).bytes,
      sessionC.render(2).bytes,
      "D vs C zoom scale=2",
    );
    assertPixelsIdentical(
      sessionD.render(0.5).bytes,
      sessionC.render(0.5).bytes,
      "D vs C zoom scale=0.5",
    );

    // Offscreen row d5 remains editable while offscreen!
    const editOffscreen = new Script(1, 0, 1).add("y", 5, 10).finish();
    assert.equal(sessionD.execute(editOffscreen, { operationId: 1 }).ok, true);
    assert.equal(sessionC.execute(editOffscreen, { operationId: 1 }).ok, true);
    assert.equal(readCell(sessionD.readColumns(), "y", 5), 50);

    // Unclipped pan over offscreen region shows d5 at (350, 50)!
    const unclippedScene = {
      ...scene,
      nodes: {
        ...scene.nodes,
        boardD: { ...scene.nodes.boardD, "show-content": true },
      },
    };
    const modPan = await loadWasm(directDir);
    try {
      const sPan = new IntegratedSpbsSession(modPan, { directOnly: true });
      sPan.load(unclippedScene, ids, { boardHandle: 2 });
      const panned = sPan.render(1, { x: 340, y: 30, width: 80, height: 80 });
      assert.equal(modPan._spbs_last_drawn_rows(), 1);
      const pPng = PNG.sync.read(Buffer.from(panned.bytes));
      // Center pixel of (350..400, 40..90) in viewport (340, 30) is local (35, 35) -> purple #9333ea!
      const idx = (35 * pPng.width + 35) * 4;
      assert.deepEqual(
        [
          pPng.data[idx],
          pPng.data[idx + 1],
          pPng.data[idx + 2],
          pPng.data[idx + 3],
        ],
        [0x93, 0x33, 0xea, 0xff],
      );
    } finally {
      modPan._clean_up();
    }

    // Move offscreen row d5 onscreen into clipped board -> becomes visible and matches C & A!
    const moveOnscreen = new Script(1, 1, 1).set("x", 5, 110).finish();
    assert.equal(sessionD.execute(moveOnscreen, { operationId: 2 }).ok, true);
    assert.equal(sessionC.execute(moveOnscreen, { operationId: 2 }).ok, true);
    const imgDAfter = sessionD.render(1);
    const imgCAfter = sessionC.render(1);
    assert.equal(modD._spbs_last_drawn_rows(), 5);
    assert.notEqual(Buffer.compare(imgDAfter.bytes, imgD1.bytes), 0);
    assertPixelsIdentical(
      imgDAfter.bytes,
      imgCAfter.bytes,
      "D vs C after offscreen->onscreen move",
    );

    // Large 250-rect fractional + translucent fixture parity between D and real A!
    const flat = buildFlatRectFixture(250, {
      width: 400,
      height: 300,
      seed: 88,
    });
    const flatIds = await makeNodeIds(
      flat.product.manifest.packageId,
      flat.projection,
    );
    const flatRefA = await renderBaselineA(
      flat.product,
      flat.projection,
      defaultDir,
    );
    sessionD.load(flat.projection, flatIds, { boardHandle: 3 });
    assert.equal(sessionD.poolShapeCount(), 0);
    assertPixelsIdentical(
      sessionD.render(1).bytes,
      flatRefA,
      "D vs real A on 250-rect fixture",
    );
  } finally {
    modC._clean_up();
    modD._clean_up();
  }
});

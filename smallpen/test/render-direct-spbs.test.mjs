import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { projectDesignView, resolveDesignView } from "@smallpen/core";
import {
  openPackage,
  openResidentRenderSession,
  renderAppProjection,
} from "@smallpen/local-package";
import { Script, rangeEdit } from "../experiments/spbs/spbs.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const roundtripFixture = join(here, "fixtures", "roundtrip.smallpen");

test("renderAppProjection Approach D fast path matches Approach A bit-for-bit including crop, scale, and measureOnly", async () => {
  const product = await openPackage(roundtripFixture);
  const projection = projectDesignView(
    product,
    resolveDesignView(product, {}),
    {},
  );

  // Full board, scale=1
  const direct = await renderAppProjection(product, projection, { scale: 1 });
  const baseline = await renderAppProjection(product, projection, {
    scale: 1,
    disableDirectSpbs: true,
  });
  assert.equal(direct.renderHash, baseline.renderHash);
  assert.equal(Buffer.compare(direct.bytes, baseline.bytes), 0);
  assert.equal(direct.width, baseline.width);
  assert.equal(direct.height, baseline.height);
  assert.equal(direct.resourcesHash, baseline.resourcesHash);
  assert.deepEqual(
    direct.bounds[projection.rootId],
    baseline.bounds[projection.rootId],
  );
  for (const cid of projection.nodes[projection.rootId].children) {
    assert.deepEqual(direct.bounds[cid], baseline.bounds[cid]);
    assert.deepEqual(direct.layoutBoxes[cid], baseline.layoutBoxes[cid]);
  }

  // Custom crop + scale=2
  const crop = { x: 40, y: 40, width: 320, height: 220 };
  const directCrop = await renderAppProjection(product, projection, {
    scale: 2,
    crop,
  });
  const baseCrop = await renderAppProjection(product, projection, {
    scale: 2,
    crop,
    disableDirectSpbs: true,
  });
  assert.equal(directCrop.renderHash, baseCrop.renderHash);
  assert.equal(Buffer.compare(directCrop.bytes, baseCrop.bytes), 0);
  assert.equal(directCrop.width, 640);
  assert.equal(directCrop.height, 440);
  for (const cid of projection.nodes[projection.rootId].children) {
    assert.deepEqual(directCrop.bounds[cid], baseCrop.bounds[cid]);
  }

  // measureOnly
  const directMeasure = await renderAppProjection(product, projection, {
    scale: 1,
    measureOnly: true,
  });
  const baseMeasure = await renderAppProjection(product, projection, {
    scale: 1,
    measureOnly: true,
    disableDirectSpbs: true,
  });
  assert.equal(directMeasure.bytes.byteLength, 0);
  assert.equal(baseMeasure.bytes.byteLength, 0);
  for (const cid of projection.nodes[projection.rootId].children) {
    assert.deepEqual(directMeasure.bounds[cid], baseMeasure.bounds[cid]);
  }
});

test("openResidentRenderSession supports transactional edits, idempotent retry, materialization, fallback, and disposal", async () => {
  const product = await openPackage(roundtripFixture);
  const projection = projectDesignView(
    product,
    resolveDesignView(product, {}),
    {},
  );
  const root = projection.nodes[projection.rootId];
  const rectId = root.children[0];
  const origRect = projection.nodes[rectId];

  const session = await openResidentRenderSession(product, projection);
  assert.equal(session.mode, "direct-d");
  assert.equal(session.rowCount, 1);
  assert.equal(session.idToRow.get(rectId), 0);

  const img0 = await session.render({ scale: 1 });
  const ref0 = await renderAppProjection(product, projection, {
    scale: 1,
    disableDirectSpbs: true,
  });
  assert.equal(img0.renderHash, ref0.renderHash);

  // Apply transactional edit (move rect +32px right, opacity 0.6)
  const script = new Script(session.boardHandle, 0, 2)
    .add("x", 0, 32)
    .set("opacity", 0, 0.6)
    .finish();
  const r1 = await session.execute(script, { operationId: 100 });
  assert.equal(r1.revision, 1);
  assert.equal(r1.changed, 2);
  assert.equal(r1.replayed, false);

  // Idempotent immediate retry does not apply movement twice or bump revision
  const retry = await session.execute(script, {
    operationId: 100,
    expectedRevision: 0,
  });
  assert.equal(retry.replayed, true);
  assert.equal(retry.revision, 1);

  // Conflicting retry with same operationId and different bytes rejects
  await assert.rejects(
    session.execute(rangeEdit(session.boardHandle, 0, "add", "x", 0, 1, 99), {
      operationId: 100,
      expectedRevision: 0,
    }),
  );

  const img1 = await session.render({ scale: 1 });
  assert.notEqual(img1.renderHash, img0.renderHash);

  // Materialize preserves original metadata and updated geometry
  const materialized = await session.materialize();
  assert.equal(materialized.nodes[rectId].name, origRect.name);
  assert.equal(materialized.nodes[rectId].x, origRect.x + 32);
  assert.equal(materialized.nodes[rectId].opacity, 0.6);

  // Export through fallback path matches resident render bit-for-bit and disposes session
  const fallbackImg = await session.exportWithFallback({ scale: 1 });
  assert.equal(fallbackImg.renderHash, img1.renderHash);
  assert.equal(Buffer.compare(fallbackImg.bytes, img1.bytes), 0);

  // Further calls after disposal fail explicitly
  await assert.rejects(
    session.render({ scale: 1 }),
    (err) => err?.code === "spbs_session_disposed",
  );
  await assert.rejects(
    session.execute(rangeEdit(session.boardHandle, 1, "add", "x", 0, 1, 1), {
      operationId: 101,
    }),
    (err) => err?.code === "spbs_session_disposed",
  );
});

test("openResidentRenderSession returns clean fallback metadata for ineligible mixed scenes", async () => {
  const product = await openPackage(roundtripFixture);
  const baseProj = projectDesignView(
    product,
    resolveDesignView(product, {}),
    {},
  );
  const rectId = baseProj.nodes[baseProj.rootId].children[0];
  const mixedProj = {
    ...baseProj,
    nodes: {
      ...baseProj.nodes,
      [rectId]: {
        ...baseProj.nodes[rectId],
        strokes: [
          {
            type: "solid",
            color: "#18181b",
            opacity: 1,
            width: 2,
            alignment: "inner",
            style: "solid",
          },
        ],
      },
    },
  };
  const session = await openResidentRenderSession(product, mixedProj);
  assert.equal(session.mode, "fallback");
  assert.equal(session.reason, "child-strokes");

  // Normal renderAppProjection still renders mixed scenes through Approach A seamlessly
  const rendered = await renderAppProjection(product, mixedProj, { scale: 1 });
  assert.ok(rendered.bytes.byteLength > 0);
});

test("SPBS MultiOp supports atomic pan, theme recolor, visibility flags, whereSet, and rollback with pixel parity", async () => {
  const product = await openPackage(roundtripFixture);
  const baseProj = projectDesignView(
    product,
    resolveDesignView(product, {}),
    {},
  );
  // Build a 12-rect flat board with distinct widths so `whereSet` can filter selectively.
  const root = baseProj.nodes[baseProj.rootId];
  const childIds = [];
  const nodes = {
    [baseProj.rootId]: {
      ...root,
      x: 0,
      y: 0,
      width: 400,
      height: 240,
      fills: [{ type: "solid", color: "#ffffff", opacity: 1 }],
      children: childIds,
    },
  };
  for (let i = 0; i < 12; i++) {
    const id = `tile_${i}`;
    childIds.push(id);
    nodes[id] = {
      id,
      name: `Tile ${i}`,
      type: "RECTANGLE",
      x: 10 + (i % 4) * 90,
      y: 10 + Math.floor(i / 4) * 70,
      width: 30 + i * 5,
      height: 40,
      opacity: 1,
      visible: true,
      fills: [{ type: "solid", color: "#3b82f6", opacity: 1 }],
      strokes: [],
      children: [],
    };
  }
  const proj = { ...baseProj, nodes };
  const session = await openResidentRenderSession(product, proj);
  assert.equal(session.mode, "direct-d");
  assert.equal(session.capabilities.multiOp, true);

  // One atomic batch: pan (dx=+6, dy=+4), scatter-recolor 3 tiles, hide tiles 0..2,
  // and conditionally highlight tiles with width > 60 in #ef4444.
  const rec = await session.batch((b) => {
    b.rangeAdd("x", 0, 12, 6)
      .rangeAdd("y", 0, 12, 4)
      .scatterSet("color", [2, 3, 4], ["#10b981", "#f59e0b", "#8b5cf6"])
      .rangeSetVisible(0, 2, false)
      .whereSet("width", ">", 60, 0, 12, "color", "#ef4444");
  });
  assert.equal(rec.revision, 1);
  assert.ok(rec.changed > 0);

  const imgD = await session.render({ scale: 1 });

  // Failed batch mid-way (negative width) must leave committed state and pixels untouched.
  await assert.rejects(
    session.batch((b) => {
      b.rangeSetColor(0, 12, "#000000").rangeAdd("width", 0, 12, -500);
    }),
  );
  const imgAfterFail = await session.render({ scale: 1 });
  assert.equal(imgAfterFail.renderHash, imgD.renderHash);

  // Materialized nodes reflect updated x/y, colors, and visibility, and match Approach A bit-for-bit.
  const mat = await session.materialize();
  assert.equal(mat.nodes.tile_0.visible, false);
  assert.equal(mat.nodes.tile_1.visible, false);
  assert.equal(mat.nodes.tile_2.visible, true);
  assert.equal(mat.nodes.tile_2.x, 196);
  assert.equal(mat.nodes.tile_2.fills[0].color, "#10b981");
  assert.equal(mat.nodes.tile_8.fills[0].color, "#ef4444");

  const imgA = await session.exportWithFallback({ scale: 1 });
  assert.equal(imgA.renderHash, imgD.renderHash);
  assert.equal(Buffer.compare(imgA.bytes, imgD.bytes), 0);
});

test("resident dirty-rect repaint and fast PNG/RGBA encoders match standard PNG pixels bit-for-bit", async () => {
  const { createRequire } = await import("node:module");
  const { PNG } = createRequire(import.meta.url)("pngjs");
  const product = await openPackage(roundtripFixture);
  const baseProj = projectDesignView(
    product,
    resolveDesignView(product, {}),
    {},
  );
  const root = baseProj.nodes[baseProj.rootId];
  const childIds = [];
  const nodes = {
    [baseProj.rootId]: {
      ...root,
      x: 0,
      y: 0,
      width: 600,
      height: 400,
      fills: [{ type: "solid", color: "#f8fafc", opacity: 1 }],
      children: childIds,
    },
  };
  for (let i = 0; i < 64; i++) {
    const id = `cell_${i}`;
    childIds.push(id);
    nodes[id] = {
      id,
      name: `Cell ${i}`,
      type: "RECTANGLE",
      x: 10 + (i % 8) * 72,
      y: 10 + Math.floor(i / 8) * 48,
      width: 60,
      height: 36,
      opacity: i % 5 === 0 ? 0.5 : 1,
      visible: true,
      fills: [{ type: "solid", color: i % 2 === 0 ? "#2563eb" : "#059669", opacity: 1 }],
      strokes: [],
      children: [],
    };
  }
  const session = await openResidentRenderSession(product, { ...baseProj, nodes });
  assert.equal(session.capabilities.dirtyRepaint, true);

  // Initial full render draws all 64 rows
  const full0 = await session.render({ scale: 1, format: "png" });
  assert.equal(full0.drawnRows, 64);

  // Re-rendering without edits draws 0 rows
  const cached0 = await session.render({ scale: 1, format: "png" });
  assert.equal(cached0.drawnRows, 0);
  assert.equal(cached0.renderHash, full0.renderHash);

  // Move and recolor 1 single cell (cell_0) -> dirty-rect repaint draws << 64 rows
  await session.batch((b) => {
    b.scatterSet("x", [0], [34])
      .scatterSet("color", [0], ["#ef4444"]);
  });
  const dirtyPng = await session.render({ scale: 1, format: "png" });
  assert.ok(dirtyPng.drawnRows > 0 && dirtyPng.drawnRows < 10, `expected partial repaint, got ${dirtyPng.drawnRows}`);

  // Fast PNG (zlib level 1), Stored PNG (uncompressed valid PNG), and raw RGBA must all decode to identical RGBA pixels!
  const fastPng = await session.render({ scale: 1, format: "png-fast" });
  const storePng = await session.render({ scale: 1, format: "png-store" });
  const rawRgba = await session.render({ scale: 1, format: "rgba" });
  assert.equal(fastPng.drawnRows, 0);
  assert.equal(storePng.drawnRows, 0);
  assert.equal(rawRgba.drawnRows, 0);

  const pxSkia = PNG.sync.read(Buffer.from(dirtyPng.bytes)).data;
  const pxFast = PNG.sync.read(Buffer.from(fastPng.bytes)).data;
  const pxStore = PNG.sync.read(Buffer.from(storePng.bytes)).data;
  assert.equal(Buffer.compare(pxFast, pxSkia), 0);
  assert.equal(Buffer.compare(pxStore, pxSkia), 0);
  assert.equal(Buffer.compare(Buffer.from(rawRgba.bytes), pxSkia), 0);

  // Compare dirty-rect result against fresh Approach A full render (0 RGBA pixel diff!)
  const freshA = await session.exportWithFallback({ scale: 1 });
  const pxA = PNG.sync.read(Buffer.from(freshA.bytes)).data;
  assert.equal(Buffer.compare(pxSkia, pxA), 0);
});

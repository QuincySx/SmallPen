// Approach B: Resident legacy ShapesPool session using the unchanged
// render-wasm ABI. Builds a correctly linked root frame and visible colored
// rectangles once, then submits only coalesced dirty rows on edits via
// _set_shapes_batch (112 bytes/row, section_mask = 0) to preserve UUIDs,
// solid fills, parent links, and draw order.
import assert from "node:assert/strict";
import { BoardWriter, execute, readCell } from "../spbs.mjs";

const HEADER = 20;
const BASE_PROPS_SIZE = 104;
const FILL_U8_SIZE = 160;
const SECTION_CHILDREN = 0x01;
const SECTION_FILLS = 0x200;
const FLAG_CLIP_CONTENT = 0x01;
const BLEND_NORMAL = 3;
const SHAPE_FRAME = 0;
const SHAPE_RECT = 3;
const MAX_ROWS = 100_000;

export function parseUuidToU32(uuidStr) {
  const hex = uuidStr.replaceAll("-", "");
  if (hex.length !== 32) throw new Error(`Invalid UUID: ${uuidStr}`);
  return [
    parseInt(hex.slice(0, 8), 16) >>> 0,
    parseInt(hex.slice(8, 16), 16) >>> 0,
    parseInt(hex.slice(16, 24), 16) >>> 0,
    parseInt(hex.slice(24, 32), 16) >>> 0,
  ];
}

export function parseColorToArgb(color, opacity = 1) {
  if (typeof color !== "string") return null;
  const s = color.trim();
  const hex = s.startsWith("#") ? s.slice(1) : null;
  if (!hex) return null;
  let r,
    g,
    b,
    a = 1;
  if (hex.length === 6) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
  } else if (hex.length === 8) {
    r = parseInt(hex.slice(0, 2), 16);
    g = parseInt(hex.slice(2, 4), 16);
    b = parseInt(hex.slice(4, 6), 16);
    a = parseInt(hex.slice(6, 8), 16) / 255;
  } else {
    return null;
  }
  if (![r, g, b, a].every(Number.isFinite)) return null;
  const effAlpha = Math.floor(
    Math.max(0, Math.min(1, a * (opacity ?? 1))) * 0xff,
  );
  return (
    ((effAlpha << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)) >>>
    0
  );
}

function hasUnsupportedNodeAttrs(node) {
  if (node.visible === false || node.hidden === true) return "hidden-node";
  if (node.rotation && node.rotation !== 0) return "rotation";
  if (node.transform) return "transform";
  if (node.layout) return "layout";
  if (node.blendMode && node.blendMode !== "normal") return "blend-mode";
  if (node.blur || node.backgroundBlur) return "blur";
  if (Array.isArray(node.shadow) && node.shadow.length > 0) return "shadow";
  if (Array.isArray(node.shadows) && node.shadows.length > 0) return "shadow";
  if (Array.isArray(node.strokes) && node.strokes.length > 0) return "strokes";
  if (node.cornerRadius && node.cornerRadius !== 0) return "corners";
  if (node.r1 || node.r2 || node.r3 || node.r4) return "corners";
  if (node.maskedGroup || node["masked-group"]) return "masked-group";
  if (node.grids && node.grids.length > 0) return "grids";
  return null;
}

function extractSingleSolidFill(fills, allowEmpty) {
  if (!fills || fills.length === 0) {
    return allowEmpty ? { hasFill: false, argb: 0 } : null;
  }
  if (fills.length !== 1) return null;
  const fill = fills[0];
  if (fill.type !== "solid") return null;
  const argb = parseColorToArgb(fill.color, fill.opacity ?? 1);
  if (argb === null) return null;
  return { hasFill: true, argb };
}

const f32Tmp = new Float32Array(1);
const u32Tmp = new Uint32Array(f32Tmp.buffer);

export function sizePreservingRange(start, end) {
  const lower = Math.fround(start);
  let upper = Math.fround(end);
  const size = Math.fround(end - start);
  if (
    Number.isFinite(lower) &&
    Number.isFinite(upper) &&
    size > 0 &&
    upper - lower < size
  ) {
    f32Tmp[0] = upper;
    u32Tmp[0] = upper < 0 ? u32Tmp[0] - 1 : u32Tmp[0] + 1;
    upper = f32Tmp[0];
  }
  return [lower, upper];
}

function isRenderableF32(x, y, w, h, opacity) {
  const [x1, x2] = sizePreservingRange(x, x + w);
  const [y1, y2] = sizePreservingRange(y, y + h);
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    Number.isFinite(w) &&
    Number.isFinite(h) &&
    Number.isFinite(opacity) &&
    w >= 0 &&
    h >= 0 &&
    opacity >= 0 &&
    opacity <= 1 &&
    Number.isFinite(x1) &&
    Number.isFinite(y1) &&
    Number.isFinite(x2) &&
    Number.isFinite(y2) &&
    Number.isFinite(Math.fround(opacity))
  );
}

/**
 * Checks whether a SmallPen projection meets the SPBS v1 flat-board contract:
 * 1 board root frame + 1..=100,000 flat axis-aligned leaf rectangles with
 * identity transforms, stable IDs, and one supported solid fill each.
 */
export function checkEligibility(projection) {
  if (!projection || !projection.nodes || !projection.rootId) {
    return { eligible: false, reason: "missing-projection" };
  }
  const root = projection.nodes[projection.rootId];
  if (!root) return { eligible: false, reason: "missing-root" };
  if (root.type !== "FRAME" && root.type !== "COMPONENT") {
    return { eligible: false, reason: `unsupported-root-type:${root.type}` };
  }
  const rootBad = hasUnsupportedNodeAttrs(root);
  if (rootBad) return { eligible: false, reason: `root-${rootBad}` };
  if ((root.opacity ?? 1) !== 1) {
    return { eligible: false, reason: "root-opacity" };
  }
  const rootFill = extractSingleSolidFill(root.fills, true);
  if (!rootFill) return { eligible: false, reason: "root-unsupported-fill" };
  if (
    !isRenderableF32(
      root.x ?? 0,
      root.y ?? 0,
      root.width ?? 0,
      root.height ?? 0,
      1,
    )
  ) {
    return { eligible: false, reason: "root-non-renderable-geometry" };
  }

  const children = root.children ?? [];
  if (children.length < 1 || children.length > MAX_ROWS) {
    return {
      eligible: false,
      reason: `row-count-out-of-range:${children.length}`,
    };
  }
  // Ensure no extra unlinked nodes or nested subtrees are omitted.
  if (Object.keys(projection.nodes).length !== children.length + 1) {
    return { eligible: false, reason: "extra-or-nested-nodes" };
  }

  const seen = new Set();
  for (let i = 0; i < children.length; i++) {
    const childId = children[i];
    if (seen.has(childId))
      return { eligible: false, reason: "duplicate-child" };
    seen.add(childId);
    const child = projection.nodes[childId];
    if (!child) return { eligible: false, reason: "missing-child" };
    if (child.type !== "RECTANGLE") {
      return {
        eligible: false,
        reason: `unsupported-child-type:${child.type}`,
      };
    }
    if (child.children && child.children.length > 0) {
      return { eligible: false, reason: "nested-children" };
    }
    const bad = hasUnsupportedNodeAttrs(child);
    if (bad) return { eligible: false, reason: `child-${bad}` };
    const fill = extractSingleSolidFill(child.fills, false);
    if (!fill) return { eligible: false, reason: "child-unsupported-fill" };
    if (
      !isRenderableF32(
        child.x,
        child.y,
        child.width,
        child.height,
        child.opacity ?? 1,
      )
    ) {
      return { eligible: false, reason: "child-non-renderable-geometry" };
    }
  }
  return { eligible: true, reason: null, rowCount: children.length };
}

/**
 * Coalesces sorted unique row indices into contiguous [first, count] runs.
 */
export function coalesceRows(sortedRows) {
  if (!sortedRows || sortedRows.length === 0) return [];
  const runs = [];
  let first = sortedRows[0];
  let count = 1;
  for (let i = 1; i < sortedRows.length; i++) {
    const r = sortedRows[i];
    if (r === first + count) {
      count++;
    } else if (r > first + count) {
      runs.push([first, count]);
      first = r;
      count = 1;
    }
  }
  runs.push([first, count]);
  return runs;
}

function writeBaseProps(
  dv,
  offset,
  idU32,
  parentU32,
  shapeType,
  flags,
  opacity,
  x1,
  y1,
  x2,
  y2,
) {
  dv.setUint32(offset + 0, idU32[0], true);
  dv.setUint32(offset + 4, idU32[1], true);
  dv.setUint32(offset + 8, idU32[2], true);
  dv.setUint32(offset + 12, idU32[3], true);
  dv.setUint32(offset + 16, parentU32[0], true);
  dv.setUint32(offset + 20, parentU32[1], true);
  dv.setUint32(offset + 24, parentU32[2], true);
  dv.setUint32(offset + 28, parentU32[3], true);
  dv.setUint8(offset + 32, shapeType);
  dv.setUint8(offset + 33, flags);
  dv.setUint8(offset + 34, BLEND_NORMAL);
  dv.setUint8(offset + 35, 0);
  dv.setUint8(offset + 36, 0);
  dv.setUint8(offset + 37, 0);
  dv.setUint8(offset + 38, 0);
  dv.setUint8(offset + 39, 0);
  dv.setFloat32(offset + 40, opacity, true);
  dv.setFloat32(offset + 44, 0, true); // rotation
  dv.setFloat32(offset + 48, 1, true); // transform a
  dv.setFloat32(offset + 52, 0, true); // b
  dv.setFloat32(offset + 56, 0, true); // c
  dv.setFloat32(offset + 60, 1, true); // d
  dv.setFloat32(offset + 64, 0, true); // e
  dv.setFloat32(offset + 68, 0, true); // f
  dv.setFloat32(offset + 72, x1, true);
  dv.setFloat32(offset + 76, y1, true);
  dv.setFloat32(offset + 80, x2, true);
  dv.setFloat32(offset + 84, y2, true);
  dv.setFloat32(offset + 88, 0, true); // corners
  dv.setFloat32(offset + 92, 0, true);
  dv.setFloat32(offset + 96, 0, true);
  dv.setFloat32(offset + 100, 0, true);
}

/**
 * Packs a contiguous slice of rows [first .. first + count) from an SPBS board
 * into a 4 + 112*count byte `_set_shapes_batch` packet using real row UUIDs
 * and the real root parent UUID (section_mask = 0 to preserve resident fills).
 */
export function packRowsWithIds(
  boardBytes,
  rowUuids,
  parentU32,
  first,
  count,
  scratch = null,
) {
  const bdv = new DataView(
    boardBytes.buffer,
    boardBytes.byteOffset,
    boardBytes.byteLength,
  );
  const rows = bdv.getUint32(16, true);
  if (count <= 0 || first < 0 || first + count > rows) {
    throw new Error("Invalid pack range");
  }
  const byteLen = 4 + 112 * count;
  const buf =
    scratch && scratch.byteLength >= byteLen
      ? scratch.subarray(0, byteLen)
      : new Uint8Array(byteLen);
  const dv = new DataView(buf.buffer, buf.byteOffset, byteLen);
  dv.setUint32(0, count, true);
  const stride = rows * 8;
  const idTmp = [0, 0, 0, 0];
  for (let i = 0; i < count; i++) {
    const r = first + i;
    const pos = 4 + 112 * i;
    const base = HEADER + r * 8;
    const x = bdv.getFloat64(base, true);
    const y = bdv.getFloat64(base + stride, true);
    const w = bdv.getFloat64(base + 2 * stride, true);
    const h = bdv.getFloat64(base + 3 * stride, true);
    const op = bdv.getFloat64(base + 4 * stride, true);
    const [x1, x2] = sizePreservingRange(x, x + w);
    const [y1, y2] = sizePreservingRange(y, y + h);
    const opa = Math.fround(op);
    if (
      !Number.isFinite(x1) ||
      !Number.isFinite(y1) ||
      !Number.isFinite(x2) ||
      !Number.isFinite(y2) ||
      !Number.isFinite(opa)
    ) {
      throw new Error("Non-renderable f32 value");
    }
    idTmp[0] = rowUuids[r * 4];
    idTmp[1] = rowUuids[r * 4 + 1];
    idTmp[2] = rowUuids[r * 4 + 2];
    idTmp[3] = rowUuids[r * 4 + 3];
    dv.setUint32(pos, 108, true);
    writeBaseProps(
      dv,
      pos + 4,
      idTmp,
      parentU32,
      SHAPE_RECT,
      0,
      opa,
      x1,
      y1,
      x2,
      y2,
    );
    dv.setUint32(pos + 108, 0, true); // section_mask = 0 (preserve fills!)
  }
  return buf;
}

/**
 * Extracts dirty row indices by inspecting an SPBS script frame after a
 * successful mutation, or returns an empty array if changedCells === 0.
 */
function dirtyRowsForScript(boardBytes, scriptBytes, beforeSnapshot) {
  const bdv = new DataView(
    boardBytes.buffer,
    boardBytes.byteOffset,
    boardBytes.byteLength,
  );
  const sdv = new DataView(
    scriptBytes.buffer,
    scriptBytes.byteOffset,
    scriptBytes.byteLength,
  );
  const kind = sdv.getUint8(5);
  const rows = bdv.getUint32(16, true);
  if (kind === 3) {
    const count = sdv.getUint32(16, true);
    const c = sdv.getUint8(21);
    const first = sdv.getUint32(24, true);
    const changed = [];
    const beforeView = beforeSnapshot
      ? new DataView(
          beforeSnapshot.buffer,
          beforeSnapshot.byteOffset,
          beforeSnapshot.byteLength,
        )
      : null;
    for (let i = 0; i < count; i++) {
      const r = first + i;
      if (!beforeView) {
        changed.push(r);
      } else {
        const off = HEADER + (c * rows + r) * 8;
        if (bdv.getFloat64(off, true) !== beforeView.getFloat64(off, true)) {
          changed.push(r);
        }
      }
    }
    return changed;
  }
  // Kind 2: <= 256 instructions.
  const stepCount = sdv.getUint32(16, true);
  const set = new Set();
  for (let i = 0; i < stepCount; i++) {
    const pos = HEADER + i * 16;
    const op = sdv.getUint8(pos);
    if (op >= 2 && op <= 4) {
      set.add(sdv.getUint32(pos + 4, true));
    }
  }
  const sorted = [...set].sort((a, b) => a - b);
  if (!beforeSnapshot) return sorted;
  const beforeView = new DataView(
    beforeSnapshot.buffer,
    beforeSnapshot.byteOffset,
    beforeSnapshot.byteLength,
  );
  const stride = rows * 8;
  return sorted.filter((r) => {
    const base = HEADER + r * 8;
    for (let c = 0; c < 5; c++) {
      const off = base + c * stride;
      if (bdv.getFloat64(off, true) !== beforeView.getFloat64(off, true)) {
        return true;
      }
    }
    return false;
  });
}

export class LegacyPoolSession {
  constructor(wasmModule, { fallbackRender = null } = {}) {
    this.module = wasmModule;
    this.fallbackRender = fallbackRender;
    this.sessionToken = 1;
    this.active = false;
    this.boardHandle = 0;
    this.boardBytes = null;
    this.rowCount = 0;
    this.rootId = null;
    this.rootUuid = null;
    this.rowIds = null;
    this.rowUuids = null;
    this.idToRow = null;
    this.rowFillsArgb = null;
    this.rootMeta = null;
    this.originalProjection = null;
    this.lastReceipt = null;
    this.scratchPacket = null;
    this.stats = {
      poolResets: 0,
      batchCalls: 0,
      submittedRows: 0,
      fallbackCalls: 0,
    };
  }

  resetStats() {
    this.stats.poolResets = 0;
    this.stats.batchCalls = 0;
    this.stats.submittedRows = 0;
    this.stats.fallbackCalls = 0;
  }

  reset() {
    this.sessionToken++;
    this.active = false;
    this.boardHandle = 0;
    this.boardBytes = null;
    this.rowCount = 0;
    this.rootId = null;
    this.rootUuid = null;
    this.rowIds = null;
    this.rowUuids = null;
    this.idToRow = null;
    this.rowFillsArgb = null;
    this.rootMeta = null;
    this.originalProjection = null;
    this.lastReceipt = null;
    this.scratchPacket = null;
    return this.sessionToken;
  }

  /**
   * Loads a scene into the resident legacy ShapesPool.
   * `nodeIds`: map of `{ [sourceId]: uuidString }` (real UUIDs, no synthetic IDs).
   * If ineligible, resets resident state and returns `{ mode: "fallback", reason }`.
   */
  load(projection, nodeIds, { boardHandle = 1 } = {}) {
    const check = checkEligibility(projection);
    if (!check.eligible) {
      this.reset();
      this.stats.fallbackCalls++;
      return { mode: "fallback", reason: check.reason };
    }

    const root = projection.nodes[projection.rootId];
    const children = root.children;
    const n = children.length;
    const rootUuidStr = nodeIds[projection.rootId];
    assert.ok(rootUuidStr, "Missing real UUID for root");
    const rootUuid = parseUuidToU32(rootUuidStr);

    const rowUuids = new Uint32Array(n * 4);
    const idToRow = new Map();
    const rowFillsArgb = new Uint32Array(n);
    const writer = new BoardWriter(boardHandle, 0, n);
    const originX = root.x ?? 0;
    const originY = root.y ?? 0;

    for (let i = 0; i < n; i++) {
      const id = children[i];
      const child = projection.nodes[id];
      const uuidStr = nodeIds[id];
      assert.ok(uuidStr, `Missing real UUID for child ${id}`);
      const q = parseUuidToU32(uuidStr);
      rowUuids[i * 4] = q[0];
      rowUuids[i * 4 + 1] = q[1];
      rowUuids[i * 4 + 2] = q[2];
      rowUuids[i * 4 + 3] = q[3];
      idToRow.set(id, i);
      const fill = extractSingleSolidFill(child.fills, false);
      rowFillsArgb[i] = fill.argb;
      // Children in Penpot WASM are stored in absolute coordinates (shifted by
      // root origin when root is normalized to 0,0 as in render-shared.mjs).
      writer.append(
        child.x,
        child.y,
        child.width,
        child.height,
        child.opacity ?? 1,
      );
    }

    const boardBytes = writer.finish();
    const rootFill = extractSingleSolidFill(root.fills, true);
    const clipContent =
      root["show-content"] !== true && root.showContent !== true;

    const t0 = performance.now();
    // Reset ShapesPool cleanly so no previous scene IDs or styles leak.
    this.module._init_shapes_pool(n + 2);
    this.stats.poolResets++;
    this.module._begin_loading();

    // 1. Upload root frame with CHILDREN + FILLS in a single batch record.
    // Note: ShapesPool::children_paint_order paints children[0] bottom -> children[n-1] top.
    const rootChildrenBytes = 4 + n * 16;
    const rootFillsBytes = rootFill.hasFill ? 4 + FILL_U8_SIZE : 4;
    const rootMask = SECTION_CHILDREN | (rootFill.hasFill ? SECTION_FILLS : 0);
    const rootPayloadLen =
      BASE_PROPS_SIZE +
      4 +
      rootChildrenBytes +
      (rootFill.hasFill ? rootFillsBytes : 0);
    const rootBuf = new Uint8Array(4 + 4 + rootPayloadLen);
    const rdv = new DataView(rootBuf.buffer);
    rdv.setUint32(0, 1, true);
    rdv.setUint32(4, rootPayloadLen, true);
    writeBaseProps(
      rdv,
      8,
      rootUuid,
      [0, 0, 0, 0],
      SHAPE_FRAME,
      clipContent ? FLAG_CLIP_CONTENT : 0,
      1.0,
      originX,
      originY,
      originX + root.width,
      originY + root.height,
    );
    rdv.setUint32(8 + BASE_PROPS_SIZE, rootMask, true);
    let off = 8 + BASE_PROPS_SIZE + 4;
    rdv.setUint32(off, n, true);
    off += 4;
    for (let i = 0; i < n; i++) {
      rdv.setUint32(off, rowUuids[i * 4], true);
      rdv.setUint32(off + 4, rowUuids[i * 4 + 1], true);
      rdv.setUint32(off + 8, rowUuids[i * 4 + 2], true);
      rdv.setUint32(off + 12, rowUuids[i * 4 + 3], true);
      off += 16;
    }
    if (rootFill.hasFill) {
      rdv.setUint8(off, 1);
      rdv.setUint8(off + 4, 0); // Solid
      rdv.setUint32(off + 8, rootFill.argb, true);
    }
    this.#submitBatch(rootBuf, 1);

    // 2. Upload all leaf rectangles with BASE_PROPS + SECTION_FILLS (1 solid fill each).
    const rectPayloadLen = BASE_PROPS_SIZE + 4 + 4 + FILL_U8_SIZE; // 272 bytes
    const rectRecLen = 4 + rectPayloadLen; // 276 bytes
    const chunkRows = Math.min(n, 25_000);
    const chunkBuf = new Uint8Array(4 + chunkRows * rectRecLen);
    const cdv = new DataView(chunkBuf.buffer);
    const bdv = new DataView(boardBytes.buffer);
    const stride = n * 8;
    const idTmp = [0, 0, 0, 0];

    for (let baseRow = 0; baseRow < n; baseRow += chunkRows) {
      const count = Math.min(chunkRows, n - baseRow);
      cdv.setUint32(0, count, true);
      for (let i = 0; i < count; i++) {
        const r = baseRow + i;
        const pos = 4 + i * rectRecLen;
        const cellBase = HEADER + r * 8;
        const x = bdv.getFloat64(cellBase, true);
        const y = bdv.getFloat64(cellBase + stride, true);
        const w = bdv.getFloat64(cellBase + 2 * stride, true);
        const h = bdv.getFloat64(cellBase + 3 * stride, true);
        const op = bdv.getFloat64(cellBase + 4 * stride, true);
        idTmp[0] = rowUuids[r * 4];
        idTmp[1] = rowUuids[r * 4 + 1];
        idTmp[2] = rowUuids[r * 4 + 2];
        idTmp[3] = rowUuids[r * 4 + 3];
        const [sx1, sx2] = sizePreservingRange(x, x + w);
        const [sy1, sy2] = sizePreservingRange(y, y + h);
        cdv.setUint32(pos, rectPayloadLen, true);
        writeBaseProps(
          cdv,
          pos + 4,
          idTmp,
          rootUuid,
          SHAPE_RECT,
          0,
          Math.fround(op),
          sx1,
          sy1,
          sx2,
          sy2,
        );
        const maskOff = pos + 4 + BASE_PROPS_SIZE;
        cdv.setUint32(maskOff, SECTION_FILLS, true);
        const fillOff = maskOff + 4;
        cdv.setUint32(fillOff, 1, true); // u8 n=1 + 3 pad bytes
        // Zero out fill slot (only solid tag=0 + color u32 needed).
        chunkBuf.fill(0, fillOff + 4, fillOff + 4 + FILL_U8_SIZE);
        cdv.setUint32(fillOff + 8, rowFillsArgb[r], true);
      }
      this.#submitBatch(chunkBuf.subarray(0, 4 + count * rectRecLen), count);
    }

    this.module._end_loading();
    const loadMs = performance.now() - t0;

    this.active = true;
    this.sessionToken++;
    this.boardHandle = boardHandle;
    this.boardBytes = boardBytes;
    this.rowCount = n;
    this.rootId = projection.rootId;
    this.rootUuid = rootUuid;
    this.rowIds = [...children];
    this.rowUuids = rowUuids;
    this.idToRow = idToRow;
    this.rowFillsArgb = rowFillsArgb;
    this.rootMeta = {
      width: root.width,
      height: root.height,
      x: originX,
      y: originY,
      clipContent,
      rootFill,
    };
    this.originalProjection = projection;
    this.lastReceipt = null;

    return {
      mode: "resident-b",
      sessionToken: this.sessionToken,
      boardHandle,
      revision: 0,
      rowCount: n,
      loadMs,
    };
  }

  #submitBatch(packet, rowCount) {
    const dest = this.module._alloc_bytes(packet.byteLength);
    assert.ok(dest, "_alloc_bytes returned 0");
    this.module.HEAPU8.set(packet, dest);
    this.module._set_shapes_batch();
    assert.equal(this.module._read_error_code(), 0, "WASM error on batch");
    this.stats.batchCalls++;
    this.stats.submittedRows += rowCount;
  }

  /**
   * Executes an SPBS script against the resident board and uploads ONLY
   * coalesced dirty rows (preserving UUIDs, fills, and draw order).
   */
  applyScript(scriptBytes, { operationId = null, sessionToken = null } = {}) {
    if (!this.active) throw new Error("Session is not active");
    if (sessionToken !== null && sessionToken !== this.sessionToken) {
      throw new Error("Invalid session token");
    }

    // Immediate retry deduplication when operationId is supplied.
    if (operationId !== null && this.lastReceipt) {
      if (this.lastReceipt.operationId === operationId) {
        if (Buffer.compare(this.lastReceipt.scriptBytes, scriptBytes) === 0) {
          return { ...this.lastReceipt.receipt, replayed: true };
        }
        throw new Error("Operation ID conflict with different script bytes");
      }
    }

    const t0 = performance.now();
    // Save minimal snapshot only for checking actual cell diffs on small scripts;
    // for range edits check cells inline without copying the whole board!
    const sdv = new DataView(
      scriptBytes.buffer,
      scriptBytes.byteOffset,
      scriptBytes.byteLength,
    );
    const kind = sdv.getUint8(5);
    const rows = this.rowCount;
    let dirtyRuns = [];
    let receipt;

    if (kind === 3) {
      // Kind 3 range edit: save only the target column slice before execute so
      // we can compute exact changed rows without copying the whole board.
      const count = sdv.getUint32(16, true);
      const col = sdv.getUint8(21);
      const first = sdv.getUint32(24, true);
      const startOff = HEADER + (col * rows + first) * 8;
      const beforeSlice =
        count <= rows && first + count <= rows && col < 5
          ? this.boardBytes.slice(startOff, startOff + count * 8)
          : null;
      receipt = execute(this.boardBytes, scriptBytes);
      if (receipt.changedCells > 0 && beforeSlice) {
        const bdv = new DataView(
          this.boardBytes.buffer,
          this.boardBytes.byteOffset,
          this.boardBytes.byteLength,
        );
        const prevDv = new DataView(beforeSlice.buffer);
        // Find contiguous changed runs inside [first .. first + count).
        let runStart = -1;
        for (let i = 0; i < count; i++) {
          const changed =
            bdv.getFloat64(startOff + i * 8, true) !==
            prevDv.getFloat64(i * 8, true);
          if (changed) {
            if (runStart < 0) runStart = first + i;
          } else if (runStart >= 0) {
            dirtyRuns.push([runStart, first + i - runStart]);
            runStart = -1;
          }
        }
        if (runStart >= 0) {
          dirtyRuns.push([runStart, first + count - runStart]);
        }
      }
    } else {
      // Kind 2 script (<= 256 steps): save only the targeted row cells before execute.
      const stepCount = sdv.getUint32(16, true);
      const touched = new Set();
      for (
        let i = 0;
        i < stepCount && HEADER + (i + 1) * 16 <= scriptBytes.byteLength;
        i++
      ) {
        const pos = HEADER + i * 16;
        const op = sdv.getUint8(pos);
        if (op >= 2 && op <= 4) {
          const r = sdv.getUint32(pos + 4, true);
          if (r < rows) touched.add(r);
        }
      }
      const saved = new Map();
      const bdv = new DataView(
        this.boardBytes.buffer,
        this.boardBytes.byteOffset,
        this.boardBytes.byteLength,
      );
      const stride = rows * 8;
      for (const r of touched) {
        const base = HEADER + r * 8;
        saved.set(r, [
          bdv.getFloat64(base, true),
          bdv.getFloat64(base + stride, true),
          bdv.getFloat64(base + 2 * stride, true),
          bdv.getFloat64(base + 3 * stride, true),
          bdv.getFloat64(base + 4 * stride, true),
        ]);
      }
      receipt = execute(this.boardBytes, scriptBytes);
      if (receipt.changedCells > 0) {
        const changedRows = [];
        for (const r of [...touched].sort((a, b) => a - b)) {
          const prev = saved.get(r);
          const base = HEADER + r * 8;
          let diff = false;
          for (let c = 0; c < 5; c++) {
            if (bdv.getFloat64(base + c * stride, true) !== prev[c]) {
              diff = true;
              break;
            }
          }
          if (diff) changedRows.push(r);
        }
        dirtyRuns = coalesceRows(changedRows);
      }
    }

    let submittedRows = 0;
    if (dirtyRuns.length > 0) {
      // Pack all dirty runs into a single batch packet when small, or per-run.
      const totalRows = dirtyRuns.reduce((acc, [, c]) => acc + c, 0);
      const totalBytes = 4 + 112 * totalRows;
      if (!this.scratchPacket || this.scratchPacket.byteLength < totalBytes) {
        this.scratchPacket = new Uint8Array(totalBytes);
      }
      const out = this.scratchPacket.subarray(0, totalBytes);
      const outDv = new DataView(out.buffer, out.byteOffset, totalBytes);
      outDv.setUint32(0, totalRows, true);
      let cursor = 4;
      for (const [first, count] of dirtyRuns) {
        const runPacket = packRowsWithIds(
          this.boardBytes,
          this.rowUuids,
          this.rootUuid,
          first,
          count,
        );
        out.set(runPacket.subarray(4), cursor);
        cursor += 112 * count;
      }
      this.#submitBatch(out, totalRows);
      submittedRows = totalRows;
    }

    const applyMs = performance.now() - t0;
    const result = {
      ...receipt,
      dirtyRuns,
      submittedRows,
      applyMs,
      replayed: false,
    };
    if (operationId !== null) {
      this.lastReceipt = {
        operationId,
        scriptBytes: scriptBytes.slice(),
        receipt: result,
      };
    }
    return result;
  }

  render(scale = 1) {
    if (!this.active) throw new Error("Session is not active");
    const t0 = performance.now();
    const ptr = this.module._render_shape_raster(
      this.rootUuid[0],
      this.rootUuid[1],
      this.rootUuid[2],
      this.rootUuid[3],
      scale,
      0, // PNG
    );
    assert.equal(this.module._read_error_code(), 0, "WASM error on raster");
    const dv = new DataView(this.module.HEAPU8.buffer);
    const len = dv.getUint32(ptr, true);
    const width = dv.getUint32(ptr + 4, true);
    const height = dv.getUint32(ptr + 8, true);
    const bytes = this.module.HEAPU8.slice(ptr + 12, ptr + 12 + len);
    this.module._free_bytes();
    const renderMs = performance.now() - t0;
    return { bytes, width, height, renderMs };
  }

  getRowBounds(rowIndex) {
    if (!this.active) throw new Error("Session is not active");
    const ptr = this.module._alloc_bytes(16);
    const u32 = new Uint32Array(this.module.HEAPU8.buffer, ptr, 4);
    u32[0] = this.rowUuids[rowIndex * 4];
    u32[1] = this.rowUuids[rowIndex * 4 + 1];
    u32[2] = this.rowUuids[rowIndex * 4 + 2];
    u32[3] = this.rowUuids[rowIndex * 4 + 3];
    const rectPtr = this.module._get_selection_rect();
    assert.ok(rectPtr);
    const fields = Array.from(
      new Float32Array(this.module.HEAPU8.buffer, rectPtr, 4),
    );
    this.module._free_bytes();
    return {
      width: fields[0],
      height: fields[1],
      centerX: fields[2],
      centerY: fields[3],
    };
  }

  /**
   * Materializes current resident geometry back into a fresh normal projection
   * object, preserving all original node metadata.
   */
  materializeProjection() {
    if (!this.active) throw new Error("Session is not active");
    const nodes = { ...this.originalProjection.nodes };
    for (let i = 0; i < this.rowCount; i++) {
      const id = this.rowIds[i];
      nodes[id] = {
        ...nodes[id],
        x: readCell(this.boardBytes, "x", i),
        y: readCell(this.boardBytes, "y", i),
        width: readCell(this.boardBytes, "width", i),
        height: readCell(this.boardBytes, "height", i),
        opacity: readCell(this.boardBytes, "opacity", i),
      };
    }
    return { ...this.originalProjection, nodes };
  }
}

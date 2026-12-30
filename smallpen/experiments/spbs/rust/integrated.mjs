// Approach C (and D when directOnly=true): Resident SPBS v1 session integrated
// directly inside one render-wasm Emscripten instance.
// Zero separate spbs.wasm instance, zero intermediate 112-byte JS batch
// round-trips during edits. Always refreshes HEAPU8 views across WASM calls.
import assert from "node:assert/strict";
import { BoardWriter, readCell } from "../spbs.mjs";
import {
  checkEligibility,
  parseColorToArgb,
  parseUuidToU32,
} from "./session.mjs";

export const SPBS_ABI_VERSION = 1;
export const CAP_INTEGRATED_TX = 1 << 0;
export const CAP_DIRECT_DRAW = 1 << 1;

const LOAD_FLAG_CLIP_CONTENT = 1 << 0;
const LOAD_FLAG_ROOT_HAS_FILL = 1 << 1;
const LOAD_FLAG_DIRECT_ONLY = 1 << 2;

export function detectSpbsCapabilities(wasmModule) {
  if (
    !wasmModule ||
    typeof wasmModule._spbs_abi_version !== "function" ||
    typeof wasmModule._spbs_capabilities !== "function" ||
    typeof wasmModule._spbs_load !== "function" ||
    typeof wasmModule._spbs_execute !== "function" ||
    typeof wasmModule._spbs_read_receipt !== "function" ||
    typeof wasmModule._spbs_read_columns !== "function" ||
    typeof wasmModule._spbs_reset !== "function"
  ) {
    return { available: false, abiVersion: 0, capabilities: 0 };
  }
  const abiVersion = wasmModule._spbs_abi_version() >>> 0;
  if (abiVersion !== SPBS_ABI_VERSION) {
    return { available: false, abiVersion, capabilities: 0 };
  }
  const capabilities = wasmModule._spbs_capabilities() >>> 0;
  return {
    available: (capabilities & CAP_INTEGRATED_TX) !== 0,
    directDraw: (capabilities & CAP_DIRECT_DRAW) !== 0,
    abiVersion,
    capabilities,
  };
}

function splitU64(n) {
  const big = BigInt(n);
  return [
    Number(big & 0xffffffffn) >>> 0,
    Number((big >> 32n) & 0xffffffffn) >>> 0,
  ];
}

export class IntegratedSpbsSession {
  constructor(wasmModule, { directOnly = false } = {}) {
    this.module = wasmModule;
    this.directOnly = directOnly;
    this.caps = detectSpbsCapabilities(wasmModule);
    this.active = false;
    this.sessionToken = 0n;
    this.boardHandle = 0;
    this.revision = 0;
    this.rowCount = 0;
    this.rootId = null;
    this.rootUuid = null;
    this.rowIds = null;
    this.rowUuids = null;
    this.idToRow = null;
    this.originalProjection = null;
  }

  isSupported() {
    if (!this.caps.available) return false;
    if (this.directOnly && !this.caps.directDraw) return false;
    return true;
  }

  reset() {
    this.active = false;
    this.sessionToken = 0n;
    this.boardHandle = 0;
    this.revision = 0;
    this.rowCount = 0;
    this.rootId = null;
    this.rootUuid = null;
    this.rowIds = null;
    this.rowUuids = null;
    this.idToRow = null;
    this.originalProjection = null;
    if (this.caps.available) {
      this.module._spbs_reset();
    }
  }

  /**
   * Builds the SPBS board directly from eligible projection nodes (no JSON
   * round-trip) and loads it into the single render-wasm instance.
   */
  load(projection, nodeIds, { boardHandle = 1 } = {}) {
    if (!this.isSupported()) {
      return {
        mode: "fallback",
        reason: this.directOnly
          ? "missing-spbs-direct-exports"
          : "missing-spbs-exports",
      };
    }
    const check = checkEligibility(projection);
    if (!check.eligible) {
      this.reset();
      return { mode: "fallback", reason: check.reason };
    }

    const root = projection.nodes[projection.rootId];
    const children = root.children;
    const n = children.length;
    const rootUuid = parseUuidToU32(nodeIds[projection.rootId]);
    const rowUuids = new Uint32Array(n * 4);
    const rowArgbs = new Uint32Array(n);
    const idToRow = new Map();

    const tBuild0 = performance.now();
    const writer = new BoardWriter(boardHandle, 0, n);
    for (let i = 0; i < n; i++) {
      const id = children[i];
      const child = projection.nodes[id];
      const q = parseUuidToU32(nodeIds[id]);
      rowUuids[i * 4] = q[0];
      rowUuids[i * 4 + 1] = q[1];
      rowUuids[i * 4 + 2] = q[2];
      rowUuids[i * 4 + 3] = q[3];
      idToRow.set(id, i);
      const fill = child.fills[0];
      rowArgbs[i] = parseColorToArgb(fill.color, fill.opacity ?? 1);
      writer.append(
        child.x,
        child.y,
        child.width,
        child.height,
        child.opacity ?? 1,
      );
    }
    const boardBytes = writer.finish();

    const hasRootFill = Array.isArray(root.fills) && root.fills.length === 1;
    const rootFillArgb = hasRootFill
      ? parseColorToArgb(root.fills[0].color, root.fills[0].opacity ?? 1)
      : 0;
    const clipContent =
      root["show-content"] !== true && root.showContent !== true;
    const flags =
      (clipContent ? LOAD_FLAG_CLIP_CONTENT : 0) |
      (hasRootFill ? LOAD_FLAG_ROOT_HAS_FILL : 0) |
      (this.directOnly ? LOAD_FLAG_DIRECT_ONLY : 0);

    // Payload: 48-byte header + boardBytes + n*16 rowUuids + n*4 rowArgbs
    const payloadLen = 48 + boardBytes.byteLength + n * 20;
    const payload = new Uint8Array(payloadLen);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, SPBS_ABI_VERSION, true);
    dv.setUint32(4, flags, true);
    dv.setUint32(8, rootUuid[0], true);
    dv.setUint32(12, rootUuid[1], true);
    dv.setUint32(16, rootUuid[2], true);
    dv.setUint32(20, rootUuid[3], true);
    dv.setFloat32(24, Math.fround(root.x ?? 0), true);
    dv.setFloat32(28, Math.fround(root.y ?? 0), true);
    dv.setFloat32(32, Math.fround(root.width), true);
    dv.setFloat32(36, Math.fround(root.height), true);
    dv.setUint32(40, rootFillArgb, true);
    dv.setUint32(44, boardBytes.byteLength, true);
    payload.set(boardBytes, 48);
    let off = 48 + boardBytes.byteLength;
    for (let i = 0; i < n; i++) {
      dv.setUint32(off, rowUuids[i * 4], true);
      dv.setUint32(off + 4, rowUuids[i * 4 + 1], true);
      dv.setUint32(off + 8, rowUuids[i * 4 + 2], true);
      dv.setUint32(off + 12, rowUuids[i * 4 + 3], true);
      off += 16;
    }
    for (let i = 0; i < n; i++) {
      dv.setUint32(off, rowArgbs[i], true);
      off += 4;
    }
    const buildPayloadMs = performance.now() - tBuild0;

    const tWasm0 = performance.now();
    const ptr = this.module._alloc_bytes(payloadLen);
    assert.ok(ptr, "_alloc_bytes failed for spbs_load");
    // Refresh HEAPU8 after _alloc_bytes (may grow memory).
    this.module.HEAPU8.set(payload, ptr);
    const resPtr = this.module._spbs_load();
    assert.equal(this.module._read_error_code(), 0, "spbs_load failed");
    assert.ok(resPtr, "spbs_load returned null");
    // Refresh DataView after _spbs_load (may grow memory).
    const rdv = new DataView(this.module.HEAPU8.buffer);
    const tokenLo = BigInt(rdv.getUint32(resPtr, true));
    const tokenHi = BigInt(rdv.getUint32(resPtr + 4, true));
    const sessionToken = (tokenHi << 32n) | tokenLo;
    const loadedBoard = rdv.getUint32(resPtr + 8, true);
    const loadedRev = rdv.getUint32(resPtr + 12, true);
    const loadedRows = rdv.getUint32(resPtr + 16, true);
    this.module._free_bytes();
    const wasmLoadMs = performance.now() - tWasm0;

    this.active = true;
    this.sessionToken = sessionToken;
    this.boardHandle = loadedBoard;
    this.revision = loadedRev;
    this.rowCount = loadedRows;
    this.rootId = projection.rootId;
    this.rootUuid = rootUuid;
    this.rowIds = [...children];
    this.rowUuids = rowUuids;
    this.idToRow = idToRow;
    this.originalProjection = projection;

    return {
      mode: this.directOnly ? "direct-d" : "integrated-c",
      sessionToken,
      boardHandle: loadedBoard,
      revision: loadedRev,
      rowCount: loadedRows,
      buildPayloadMs,
      wasmLoadMs,
      loadMs: buildPayloadMs + wasmLoadMs,
    };
  }

  /**
   * Executes an SPBS script inside the single render-wasm instance.
   * Zero 112-byte JS batch allocations or copies.
   */
  execute(
    scriptBytes,
    {
      operationId,
      expectedRevision = this.revision,
      boardHandle = this.boardHandle,
      sessionToken = this.sessionToken,
    },
  ) {
    const t0 = performance.now();
    const ptr = this.module._alloc_bytes(scriptBytes.byteLength);
    assert.ok(ptr, "_alloc_bytes failed for spbs_execute");
    this.module.HEAPU8.set(scriptBytes, ptr);
    const [sLo, sHi] = splitU64(sessionToken);
    const [oLo, oHi] = splitU64(operationId);
    const code = this.module._spbs_execute(
      sLo,
      sHi,
      boardHandle >>> 0,
      expectedRevision >>> 0,
      oLo,
      oHi,
    );
    assert.equal(this.module._read_error_code(), 0, "unexpected WASM trap");
    const applyMs = performance.now() - t0;

    if (code === -101) {
      this.active = false;
      return {
        ok: false,
        code,
        error: "recovery-failed-session-invalidated",
        applyMs,
      };
    }
    const receipt = this.readReceipt();
    if (code < 0) {
      return { ok: false, code, receipt, applyMs };
    }
    this.revision = receipt.revision;
    return { ok: true, code, receipt, applyMs };
  }

  readReceipt() {
    const ptr = this.module._spbs_read_receipt();
    assert.ok(ptr, "spbs_read_receipt returned null");
    const dv = new DataView(this.module.HEAPU8.buffer);
    const flags = dv.getUint32(ptr, true);
    const errorCode = dv.getInt32(ptr + 4, true);
    const token =
      (BigInt(dv.getUint32(ptr + 12, true)) << 32n) |
      BigInt(dv.getUint32(ptr + 8, true));
    const boardId = dv.getUint32(ptr + 16, true);
    const revision = dv.getUint32(ptr + 20, true);
    const changed = dv.getUint32(ptr + 24, true);
    const dirtyRows = dv.getUint32(ptr + 28, true);
    const valueCount = dv.getUint32(ptr + 32, true);
    const values = new Array(valueCount);
    for (let i = 0; i < valueCount; i++) {
      values[i] = dv.getFloat64(ptr + 36 + i * 8, true);
    }
    this.module._free_bytes();
    return {
      valid: (flags & 2) !== 0,
      replayed: (flags & 1) !== 0,
      errorCode,
      sessionToken: token,
      boardId,
      revision,
      changed,
      dirtyRows,
      values,
    };
  }

  readColumns() {
    const ptr = this.module._spbs_read_columns();
    assert.equal(this.module._read_error_code(), 0);
    const dv = new DataView(this.module.HEAPU8.buffer);
    const len = dv.getUint32(ptr, true);
    const bytes = this.module.HEAPU8.slice(ptr + 4, ptr + 4 + len);
    this.module._free_bytes();
    return bytes;
  }

  render(scale = 1, viewOverride = null) {
    if (!this.active) throw new Error("Session is not active");
    const t0 = performance.now();
    let ptr;
    if (this.directOnly) {
      const vx = viewOverride?.x ?? NaN;
      const vy = viewOverride?.y ?? NaN;
      const vw = viewOverride?.width ?? NaN;
      const vh = viewOverride?.height ?? NaN;
      ptr = this.module._spbs_render_direct_raster(scale, 0, vx, vy, vw, vh);
    } else {
      ptr = this.module._render_shape_raster(
        this.rootUuid[0],
        this.rootUuid[1],
        this.rootUuid[2],
        this.rootUuid[3],
        scale,
        0,
      );
    }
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

  poolShapeCount() {
    return this.module._spbs_pool_shape_count() >>> 0;
  }

  materializeProjection() {
    if (!this.active) throw new Error("Session is not active");
    const boardBytes = this.readColumns();
    const nodes = { ...this.originalProjection.nodes };
    for (let i = 0; i < this.rowCount; i++) {
      const id = this.rowIds[i];
      nodes[id] = {
        ...nodes[id],
        x: readCell(boardBytes, "x", i),
        y: readCell(boardBytes, "y", i),
        width: readCell(boardBytes, "width", i),
        height: readCell(boardBytes, "height", i),
        opacity: readCell(boardBytes, "opacity", i),
      };
    }
    return { ...this.originalProjection, nodes };
  }
}

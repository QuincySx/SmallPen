// Exercise the SmallPen headless renderer on validated fixture packets.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BoardWriter, rangeEdit } from "../spbs.mjs";
import assert from "node:assert/strict";

const size = Number(process.argv[2]);
const n = Math.min(size, 100000);
const count = size / n;
assert.ok(Number.isInteger(count) && count >= 1 && count <= 10);
assert.ok(Number.isInteger(n) && n > 0 && n <= 100000);

const defaultReleaseDir = resolve(
  import.meta.dirname,
  "../../../dist/spbs-rust/artifacts/baseline-release",
);
const installedDir = resolve(
  import.meta.dirname,
  "../../../packages/local-package/runtime",
);
const wasmDir = process.env.RENDER_WASM_DIR
  ? resolve(process.env.RENDER_WASM_DIR)
  : existsSync(resolve(defaultReleaseDir, "render-wasm.wasm"))
    ? defaultReleaseDir
    : installedDir;

const wasmBytes = readFileSync(resolve(wasmDir, "render-wasm.wasm"));
const kernelHash = createHash("sha256").update(wasmBytes).digest("hex");
const { default: factory } = await import(
  pathToFileURL(resolve(wasmDir, "render-wasm.js")).href
);

const renderer = await factory({
  wasmBinary: wasmBytes,
  noInitialRun: true,
});
const w = new WebAssembly.Instance(
  new WebAssembly.Module(
    readFileSync(new URL("../../../dist/spbs-rust/spbs.wasm", import.meta.url)),
  ),
).exports;

function readProfile() {
  if (typeof renderer._spbs_profile_read !== "function") return null;
  const ptr = renderer._spbs_profile_read();
  if (!ptr) return null;
  const dv = new DataView(renderer.HEAPU8.buffer);
  const len = dv.getUint32(ptr, true);
  const json = Buffer.from(
    renderer.HEAPU8.subarray(ptr + 4, ptr + 4 + len),
  ).toString("utf8");
  renderer._free_bytes();
  return JSON.parse(json);
}

const writer = new BoardWriter(1, 0, n);
for (let i = 0; i < n; i++)
  writer.append(
    (i % 400) * 20,
    Math.floor(i / 400) * 20,
    16,
    16,
    i % 11 ? 1 : 0,
  );
const b = writer.finish();
const cmd = w.init(count, b.length);
for (let i = 0; i < count; i++) {
  new DataView(b.buffer).setUint32(8, i + 1, true);
  new Uint8Array(w.memory.buffer, w.board(i), b.length).set(b);
}
const packetSize = 4 + 112 * n;
renderer._init_headless(800, 500);
try {
  if (typeof renderer._spbs_profile_reset === "function")
    renderer._spbs_profile_reset();
  const tPool = performance.now();
  renderer._init_shapes_pool(size + 1);
  const poolInitMs = performance.now() - tPool;
  renderer._begin_loading();
  const samples = [];
  let firstProfile = null;
  let repeatProfile = null;
  const iters = count === 1 ? 6 : 2;
  for (let i = 0; i < iters; i++) {
    if (typeof renderer._spbs_profile_reset === "function")
      renderer._spbs_profile_reset();
    let copyMs = 0,
      applyMs = 0;
    for (let j = 0; j < count; j++) {
      const src = w.pack(j);
      assert.ok(src);
      const packet = new Uint8Array(w.memory.buffer, src, packetSize);
      const t = performance.now(),
        dest = renderer._alloc_bytes(packet.length);
      assert.ok(dest);
      renderer.HEAPU8.set(packet, dest);
      const upload = performance.now();
      renderer._set_shapes_batch();
      const end = performance.now();
      assert.equal(renderer._read_error_code(), 0);
      copyMs += upload - t;
      applyMs += end - upload;
    }
    if (i === 0) firstProfile = readProfile();
    else if (i === 1) repeatProfile = readProfile();
    samples.push([copyMs, applyMs]);
  }
  const tEnd = performance.now();
  renderer._end_loading();
  const endLoadingMs = performance.now() - tEnd;

  function checkRect(x) {
    const ptr = renderer._alloc_bytes(16);
    new Uint32Array(renderer.HEAPU8.buffer, ptr, 4).set([1, 0, 0, 43]);
    const rect = renderer._get_selection_rect();
    assert.ok(rect);
    const fields = Array.from(
      new Float32Array(renderer.HEAPU8.buffer, rect, 4),
    );
    renderer._free_bytes();
    assert.deepEqual(fields, [16, 16, x + 8, 8]);
  }
  checkRect(840);
  const one = [];
  const edit = rangeEdit(1, 0, "add", "x", 42, 1, 1);
  const v = new DataView(edit.buffer);
  for (let i = 0; i < 101; i++) {
    v.setUint32(12, i, true);
    v.setFloat64(28, i % 2 ? -1 : 1, true);
    new Uint8Array(w.memory.buffer, cmd, 40).set(edit);
    const start = performance.now();
    const changed = w.execute(0, 40);
    const addr = w.pack_rows(0, 42, 1);
    const bytes = new Uint8Array(w.memory.buffer, addr, 116);
    const dest = renderer._alloc_bytes(116);
    renderer.HEAPU8.set(bytes, dest);
    renderer._set_shapes_batch();
    one.push((performance.now() - start) * 1000);
    assert.equal(changed, 1);
    assert.equal(
      new DataView(bytes.buffer, addr).getFloat32(80, true),
      840 + (i % 2 ? 0 : 1),
    );
    assert.equal(renderer._read_error_code(), 0);
  }
  checkRect(841);
  const mem = process.memoryUsage();
  const ru = process.resourceUsage();
  console.log(
    JSON.stringify({
      n: size,
      wasmDir,
      wasmBytes: wasmBytes.byteLength,
      kernelHash,
      nodeVersion: process.version,
      linear: renderer.HEAPU8.byteLength,
      rss: mem.rss,
      maxRSS: ru.maxRSS * 1024,
      bytes: packetSize * count,
      poolInitMs,
      endLoadingMs,
      samples,
      oneUs: one.sort((a, b) => a - b)[50],
      firstProfile,
      repeatProfile,
    }),
  );
} finally {
  renderer._clean_up();
}

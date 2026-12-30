import { BoardWriter, Script, rangeEdit, execute } from "../spbs.mjs";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
const dist = resolve(import.meta.dirname, "../../../dist/spbs-rust");
const kernel = readFileSync(join(dist, "spbs.wasm"));
const now = () => performance.now();
const us = (t) => (now() - t) * 1000;
function measure(fn) {
  let repeat = 1;
  function sample() {
    const t = now();
    for (let i = 0; i < repeat; i++) fn();
    return us(t);
  }
  while (sample() < 4000 && repeat < 131072) repeat *= 2;
  return Array.from({ length: 9 }, sample).sort((a, b) => a - b)[4] / repeat;
}
const tasks = ["read", "sum", "hidden", "single", "move", "pack"];
function make(n) {
  const b = new BoardWriter(1, 0, n);
  for (let i = 0; i < n; i++)
    b.append((i % 400) * 20, Math.floor(i / 400) * 20, 16, 16, i % 11 ? 1 : 0);
  return b.finish();
}
function commands(n) {
  return {
    read: new Script(1, 0, 1).read("width", 42).finish(),
    sum: new Script(1, 0, 1).reduce("sum", "width", 0, n).finish(),
    hidden: new Script(1, 0, 1).reduce("countZero", "opacity", 0, n).finish(),
    single: new Script(1, 0, 1).add("x", 42, 1).finish(),
    move: rangeEdit(1, 0, "add", "x", 0, n, 1),
  };
}
function pack(data, out, n) {
  out.setUint32(0, n, true);
  for (let i = 0; i < n; i++) {
    const pos = 4 + 112 * i;
    out.setUint32(pos, 108, true);
    out.setUint32(pos + 4, data.getUint32(8, true), true);
    out.setUint32(pos + 16, i + 1, true);
    out.setUint8(pos + 36, 3);
    out.setUint8(pos + 38, 3);
    const offset = 20 + 8 * i,
      stride = n * 8;
    const x = data.getFloat64(offset, true),
      y = data.getFloat64(offset + stride, true);
    out.setFloat32(pos + 44, data.getFloat64(offset + 4 * stride, true), true);
    out.setFloat32(pos + 52, 1, true);
    out.setFloat32(pos + 64, 1, true);
    out.setFloat32(pos + 76, x, true);
    out.setFloat32(pos + 80, y, true);
    out.setFloat32(
      pos + 84,
      x + data.getFloat64(offset + 2 * stride, true),
      true,
    );
    out.setFloat32(
      pos + 88,
      y + data.getFloat64(offset + 3 * stride, true),
      true,
    );
  }
}
function native(input, cmd, count) {
  const cwd = mkdtempSync(join(dist, "run-"));
  try {
    for (const [name, bytes] of Object.entries({ input, ...cmd }))
      writeFileSync(join(cwd, name), bytes);
    const timed = process.platform === "darwin";
    const exe = join(dist, "native");
    const t = now();
    const r = spawnSync(
      timed ? "/usr/bin/time" : exe,
      timed ? ["-l", exe, String(count)] : [String(count)],
      { cwd, encoding: "utf8" },
    );
    const total = us(t);
    assert.equal(r.status, 0, r.stderr);
    const numbers = r.stdout.trim().split(/\s+/).map(Number);
    assert.equal(numbers.length, tasks.length + 1);
    return {
      batch: readFileSync(join(cwd, "native.batch")),
      times: Object.fromEntries(
        ["init", ...tasks].map((k, i) => [k, numbers[i]]),
      ),
      peakRSS: Number(r.stderr.match(/(\d+)\s+maximum resident/)?.[1]) || null,
      total,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
function run(size) {
  const n = Math.min(size, 100000),
    count = size / n;
  const input = make(n),
    cmd = commands(n);
  const ref = native(input, cmd, count);
  let t = now();
  const w = new WebAssembly.Instance(new WebAssembly.Module(kernel)).exports;
  const compile = us(t);
  t = now();
  const ptr = w.init(count, input.length);
  assert.ok(ptr);
  const slots = Array.from({ length: count }, (_, i) => w.board(i));
  const alloc = us(t);
  const upload = () => {
    for (const [i, p] of slots.entries()) {
      new Uint8Array(w.memory.buffer, p, input.length).set(input);
      new DataView(w.memory.buffer).setUint32(p + 8, i + 1, true);
    }
  };
  t = now();
  upload();
  const firstUpload = us(t);
  const wasm = { compile, alloc, firstUpload, reload: measure(upload) };
  const js = {};
  const boards = slots.map((_, i) => {
    const b = input.slice();
    new DataView(b.buffer).setUint32(8, i + 1, true);
    return b;
  });
  const views = boards.map((b) => new DataView(b.buffer));
  const arr = new Uint8Array(4 + 112 * n),
    out = new DataView(arr.buffer);
  const linear = w.memory.buffer.byteLength;
  const expected = {
    read: 16,
    sum: 16 * size,
    hidden: count * Math.ceil(n / 11),
    single: 1,
    move: size,
  };
  for (const mode of ["js", "wasm"]) {
    const isWasm = mode === "wasm",
      times = isWasm ? wasm : js;
    const revisions = new Uint32Array(count);
    for (const name of tasks) {
      if (name === "pack") {
        let addr;
        const sync = () => {
          for (let i = 0; i < count; i++) {
            if (isWasm) addr = w.pack(i);
            else pack(views[i], out, n);
          }
        };
        sync();
        const bytes = isWasm
          ? new Uint8Array(w.memory.buffer, addr, arr.length)
          : arr;
        assert.equal(
          Buffer.compare(ref.batch, bytes),
          0,
          "renderer packet mismatch",
        );
        times.pack = measure(sync);
        continue;
      }
      const change = name === "move" || name === "single";
      const limit = name === "read" || name === "single" ? 1 : count;
      let sign = 1,
        last = 0;
      const bytes = cmd[name],
        v = new DataView(bytes.buffer);
      function invoke() {
        let value = 0;
        for (let i = 0; i < limit; i++) {
          v.setUint32(8, i + 1, true);
          v.setUint32(12, revisions[i], true);
          if (change) v.setFloat64(28, sign, true);
          let changed;
          if (isWasm) {
            new Uint8Array(w.memory.buffer, ptr, bytes.length).set(bytes);
            changed = w.execute(i, bytes.length);
            if (changed < 0) throw Error(String(changed));
            value += change ? changed : w.result(0);
          } else {
            const r = execute(boards[i], bytes);
            changed = r.changedCells;
            value += change ? changed : r.results[0];
          }
          if (changed) revisions[i]++;
        }
        sign = -sign;
        last = value;
      }
      times[name] = measure(invoke);
      assert.equal(last, expected[name]);
      if (change && sign < 0) invoke();
    }
    for (let i = 0; i < count; i++) {
      const data = isWasm
        ? new Uint8Array(w.memory.buffer, slots[i], input.length)
        : boards[i];
      assert.equal(Buffer.compare(data.subarray(20), input.subarray(20)), 0);
      assert.equal(
        new DataView(data.buffer, data.byteOffset).getUint32(12, true),
        revisions[i],
      );
    }
  }
  return {
    size,
    count,
    bytes: input.length * count,
    linear,
    linearWithUpload: w.memory.buffer.byteLength,
    native: ref.times,
    nativeRSS: ref.peakRSS,
    js,
    wasm,
  };
}
for (const size of process.argv.slice(2).map(Number))
  console.log(JSON.stringify(run(size)));

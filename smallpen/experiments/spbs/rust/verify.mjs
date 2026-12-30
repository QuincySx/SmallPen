import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { BoardWriter, Script, rangeEdit, execute } from "../spbs.mjs";
const dist = resolve(import.meta.dirname, "../../../dist/spbs-rust");
const w = new WebAssembly.Instance(
  new WebAssembly.Module(readFileSync(dist + "/spbs.wasm")),
).exports;
const data = new BoardWriter(1, 7, 4)
  .append(-1, 1, 1, 3, 0)
  .append(0, 3, 2, 4)
  .append(-0, -2, 3, 5, 0.2)
  .append(1, 4, 0, 2, 0.5)
  .finish();
const ptr = w.init(1, data.length),
  b = w.board(0);
const vectors = [];
function word(x) {
  const out = Buffer.alloc(4);
  out.writeUInt32LE(x);
  return out;
}
function add(bytes) {
  vectors.push(word(bytes.length), Buffer.from(bytes));
}
function compare(script, source = data) {
  const expected = source.slice();
  let receipt;
  try {
    receipt = execute(expected, script);
  } catch {
    assert.deepEqual(expected, source);
  }
  new Uint8Array(w.memory.buffer, b, data.length).set(source);
  new Uint8Array(w.memory.buffer, ptr, script.length).set(script);
  const code = w.execute(0, script.length);
  if (receipt) assert.equal(code, receipt.changedCells);
  else assert.ok(code < 0);
  const actual = new Uint8Array(w.memory.buffer, b, data.length);
  assert.deepEqual(actual, expected);
  const results = receipt?.results ?? [];
  assert.equal(w.result_count(), results.length);
  const encoded = Buffer.alloc(8 * results.length);
  results.forEach((r, i) => {
    assert.equal(w.result(i), r);
    encoded.writeDoubleLE(r, 8 * i);
  });
  add(source);
  add(script);
  add(expected);
  vectors.push(word(receipt?.changedCells ?? 0xffffffff));
  add(encoded);
}
for (const field of ["x", "y", "width", "height", "opacity"]) {
  for (const op of ["set", "add", "multiply"])
    for (const value of [-1, -0, 0, 0.5, 2, Number.MAX_VALUE]) {
      compare(rangeEdit(1, 7, op, field, 0, 4, value));
      compare(
        new Script(1, 7, 3)
          .read(field, 2)
          .emit(op, field, 2, value)
          .read(field, 2)
          .finish(),
      );
    }
  for (const op of ["min", "max", "countZero", "sum"]) {
    compare(
      new Script(1, 7, 3)
        .set(field, 1, 0)
        .reduce(op, field, 0, 4)
        .read(field, 1)
        .finish(),
    );
    compare(new Script(1, 7, 1).reduce(op, field, 1, 2).finish());
  }
}
const edit = rangeEdit(1, 7, "add", "x", 0, 4, 1);
for (const s of [
  edit,
  new Script(1, 7, 4)
    .read("width", 0)
    .add("x", 0, 1)
    .multiply("height", 0, 2)
    .set("x", 0, -1)
    .finish(),
]) {
  for (let i = 0; i < s.length; i++) {
    compare(s.slice(0, i));
    const bad = s.slice();
    bad[i] ^= 255;
    compare(bad);
  }
  compare(new Uint8Array([...s, 0]));
}
for (let i = 0; i < 20; i++) {
  const bad = data.slice();
  bad[i] ^= 255;
  compare(edit, bad);
}
const max = data.slice();
new DataView(max.buffer).setUint32(12, 0xffffffff, true);
compare(rangeEdit(1, 0xffffffff, "add", "x", 0, 4, 1), max);
const result = spawnSync(dist + "/verify", [], {
  input: Buffer.concat([word(vectors.length / 9), ...vectors]),
  encoding: "utf8",
});
assert.equal(result.status, 0, result.stderr);
console.log(result.stdout.trim(), "WASM parity:", vectors.length / 9);

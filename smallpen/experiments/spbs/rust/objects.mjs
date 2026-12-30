// Numeric-only baseline. JSON decode and resident JS loops are timed separately.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
const size = Number(process.argv[2]),
  n = Math.min(100000, size),
  count = size / n;
const source = Buffer.from(
  JSON.stringify(
    Array.from({ length: n }, (_, i) => ({
      x: (i % 400) * 20,
      y: Math.floor(i / 400) * 20,
      width: 16,
      height: 16,
      opacity: i % 11 ? 1 : 0,
    })),
  ),
);
function mem() {
  global.gc();
  global.gc();
  const m = process.memoryUsage();
  return m.heapUsed + m.arrayBuffers;
}
await new Promise((resolve) => setImmediate(resolve));
const base = mem();
const t = performance.now();
const boards = Array.from({ length: count }, () =>
  JSON.parse(source.toString()),
);
const init = (performance.now() - t) * 1000;
const retained = mem() - base;
let sink = 0;
function measure(fn) {
  let repeat = 1;
  function sample() {
    const t = performance.now();
    for (let i = 0; i < repeat; i++) sink += fn();
    return (performance.now() - t) * 1000;
  }
  while (sample() < 4000 && repeat < 131072) repeat *= 2;
  return Array.from({ length: 9 }, sample).sort((a, b) => a - b)[4] / repeat;
}
let delta = 1;
function sum() {
  let v = 0;
  for (const rows of boards) for (const r of rows) v += r.width;
  return v;
}
function hidden() {
  let v = 0;
  for (const rows of boards) for (const r of rows) if (r.opacity === 0) v++;
  return v;
}
function move() {
  delta = -delta;
  for (const rows of boards) for (const r of rows) r.x += delta;
  return boards[0][0].x;
}
const result = {
  size,
  init,
  retained,
  bytes: source.length * count,
  sum: measure(sum),
  hidden: measure(hidden),
  move: measure(move),
};
if (delta === -1) move();
assert.equal(sum(), 16 * size);
assert.equal(hidden(), count * Math.ceil(n / 11));
for (const rows of boards)
  for (let i = 0; i < n; i++) assert.equal(rows[i].x, (i % 400) * 20);
assert.ok(Number.isFinite(sink));
console.log(JSON.stringify(result));

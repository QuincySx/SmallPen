// Microseconds per edit including instruction construction and execution.
// Each trial uses a private board. Scalar scripts publish per 256-row chunk.
import assert from "node:assert/strict";
import { encodeBoard, execute, rangeEdit, readCell, Script } from "./spbs.mjs";
const node = { x: 0, y: 0, width: 10, height: 10 };
for (const n of [100, 256, 10000, 100000]) {
  const board = encodeBoard(1, 0, Array(n).fill(node));
  let revision = 0;
  function edit(range, delta) {
    const size = range ? n : 256;
    let changed = 0;
    for (let start = 0; start < n; start += size) {
      const count = Math.min(n - start, size);
      let program;
      if (range)
        program = rangeEdit(1, revision, "add", "x", start, count, delta);
      else {
        const s = new Script(1, revision, count);
        for (let i = 0; i < count; i++) s.add("x", start + i, delta);
        program = s.finish();
      }
      const r = execute(board, program);
      revision = r.revision;
      changed += r.changedCells;
    }
    return changed;
  }
  function sample(range) {
    const rounds = Math.max(1, Math.ceil(50000 / n));
    const start = performance.now();
    let changed = 0;
    for (let i = 0; i < rounds; i++)
      changed += edit(range, 1) + edit(range, -1);
    const us = ((performance.now() - start) * 1000) / (2 * rounds);
    assert.equal(changed, 2 * n * rounds);
    assert.equal(readCell(board, "x", n - 1), 0);
    return us;
  }
  const scalar = [],
    range = [];
  for (let i = 0; i < 14; i++) {
    (i % 2 ? [true, false] : [false, true]).forEach((b) => {
      const t = sample(b);
      if (i >= 5) (b ? range : scalar).push(t);
    });
  }
  const median = (a) => a.sort((a, b) => a - b)[4];
  console.log({
    rows: n,
    scalarBytes: 16 * n + 20 * Math.ceil(n / 256),
    rangeBytes: 40,
    scalarUs: median(scalar),
    rangeUs: median(range),
    speedup: scalar[4] / range[4],
  });
}

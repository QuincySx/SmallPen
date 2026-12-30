import assert from "node:assert/strict";
import test from "node:test";
import {
  packRows,
  unpackRows,
  sumWidths,
} from "../experiments/spbs/row-trial.mjs";
import { compareTransactions } from "../experiments/spbs/transactions.mjs";
import {
  BoardWriter,
  Script,
  rangeEdit,
  readCell,
  encodeBoard,
  encodeScript,
  execute,
} from "../experiments/spbs/spbs.mjs";

const node = { x: -1, y: 2, width: 3, height: 4 };
const board = () => encodeBoard(7, 1, [node, node]);
const script = (...steps) => encodeScript(7, 1, steps);
const read = { op: "read", field: "opacity", row: 0 };
const zero = { ...read, op: "set", value: 0 };
const sum = { op: "sum", field: "opacity", row: 0, count: 2 };

test("SPBS transfers a revision-bound edit and reads its pending changes", () => {
  const data = board();
  const bytes = script(read, zero, sum, {
    op: "multiply",
    row: 1,
    field: "width",
    value: 0.5,
  });
  assert.equal(bytes.length, 84);
  assert.deepEqual(execute(data, bytes), {
    revision: 2,
    changedCells: 2,
    results: [1, 1],
  });
  const saved = data.slice();
  assert.throws(() => execute(data, bytes), /Stale revision/);
  assert.deepEqual(data, saved);
  assert.deepEqual(
    execute(
      data,
      encodeScript(7, 2, [read, { ...read, row: 1, field: "width" }]),
    ),
    { revision: 2, changedCells: 0, results: [0, 1.5] },
  );
});

test("SPBS cancellation preserves bytes and revision on an unaligned subview", () => {
  const data = new Uint8Array(board().length + 2).subarray(1, -1);
  data.set(board());
  const result = execute(data, script(zero, { ...read, op: "add", value: 1 }));
  assert.equal(result.changedCells, 0);
  assert.deepEqual(data, board());
});

test("SPBS rejects malformed frames and invalid final steps before publishing any edits", () => {
  const data = board();
  for (const bytes of [
    script(zero, { ...read, row: 2 }),
    script(zero, { ...zero, value: -1 }),
    script(zero, { ...sum, count: 3 }),
    encodeScript(8, 1, [zero]),
    script(zero).slice(0, -1),
    new Uint8Array([...script(zero), 0]),
  ]) {
    assert.throws(() => execute(data, bytes));
    assert.deepEqual(data, board());
  }
  for (const index of [0, 4, 5, 6, 16, 36, 37, 38]) {
    const bad = script(zero, read);
    bad[index] = 255;
    assert.throws(() => execute(data, bad));
    assert.deepEqual(data, board());
  }
  assert.throws(() => script({ ...zero, value: NaN }));
  assert.throws(() => script({ ...read, op: "eval" }));
  assert.throws(() => encodeBoard(1, 1, [{ ...node, opacity: null }]));
});

test("SPBS fails closed on work, revision and arithmetic overflow", () => {
  const data = encodeBoard(7, 1, Array(100_000).fill(node));
  assert.throws(
    () =>
      execute(
        data,
        script(zero, ...Array(11).fill({ ...sum, count: 100_000 })),
      ),
    /Work limit/,
  );
  assert.deepEqual(execute(data, script(read)).results, [1]);
  const full = encodeBoard(7, 0xffffffff, [node]);
  assert.throws(
    () => execute(full, encodeScript(7, 0xffffffff, [zero])),
    /Revision/,
  );
  const large = encodeBoard(
    7,
    1,
    Array(2).fill({ ...node, width: Number.MAX_VALUE }),
  );
  assert.throws(
    () => execute(large, script(zero, { ...sum, field: "width" })),
    /overflow/,
  );
  assert.deepEqual(execute(large, script(read)).results, [1]);
});

test("SPBS ranges support extrema and zero counts including pending edits", () => {
  const data = board();
  const min = { ...sum, op: "min" };
  const max = { ...sum, op: "max" };
  const hidden = { ...sum, op: "countZero" };
  const r = execute(
    data,
    script(min, max, hidden, zero, min, max, hidden, {
      ...min,
      row: 1,
      count: 1,
    }),
  );
  assert.deepEqual(r.results, [1, 1, 0, 0, 1, 1, 1]);
  assert.equal(r.changedCells, 1);
  for (const step of [min, max, hidden]) {
    assert.throws(
      () => execute(board(), script(zero, { ...step, row: 1 })),
      /Invalid instruction/,
    );
    assert.throws(() => script({ ...step, value: 0 }));
  }
});

test("row trial preserves child states, local offsets and UTF-8 IDs across trees", () => {
  const uuid = "1c79f84d-b50e-47de-b070-01953d4e8d64";
  const trees = [
    [
      ["page"],
      ["runtime"],
      [
        ["a", uuid, 1, [1, 2]],
        ["\u00e9", uuid, 0, null],
        ["b", uuid, 1],
      ],
    ],
    [["component"], ["variants"], [["c", uuid, 0, []]]],
  ];
  const { bytes, directory } = packRows(trees);
  assert.deepEqual(unpackRows(directory, bytes), trees);
  assert.equal(sumWidths(bytes, 4, [{ width: 0 }, { width: 1.25 }]), 2.5);
  assert.throws(() => packRows([[[], [], [["d", uuid, 0, [1]]]]]));
});

test("JSON and binary transactions agree after each benchmark workload", () => {
  const cases = compareTransactions((fn) => {
    fn(0);
    return 1;
  });
  assert.equal(Object.keys(cases).length, 6);
});

test("direct instructions match legacy bytes and range edits publish once", () => {
  const data = board();
  const steps = new Script(7, 1, 2).read("opacity", 0).set("opacity", 0, 0);
  assert.deepEqual(steps.finish(), script(read, zero));
  const range = rangeEdit(7, 1, "multiply", "width", 0, 2, 2);
  assert.equal(range.length, 40);
  assert.deepEqual(execute(data, range), {
    revision: 2,
    changedCells: 2,
    results: [],
  });
  assert.equal(readCell(data, "width", 1), 6);
  assert.throws(() => execute(data, range), /Stale/);
  assert.equal(
    execute(data, rangeEdit(7, 2, "set", "width", 0, 2, 6)).revision,
    2,
  );
  assert.equal(
    execute(data, rangeEdit(7, 2, "add", "x", 1, 1, 3)).changedCells,
    1,
  );
  assert.equal(readCell(data, "x", 0), -1);
  assert.equal(readCell(data, "x", 1), 2);
});

test("range validation rejects a bad last value without partial writes", () => {
  const data = encodeBoard(7, 1, [node, { ...node, width: 0 }]);
  const before = data.slice();
  const bad = rangeEdit(7, 1, "add", "width", 0, 2, -1);
  assert.throws(() => execute(data, bad), /width/);
  assert.throws(() => execute(data, bad.subarray(0, 39)));
  assert.throws(() => execute(data, rangeEdit(7, 1, "set", "x", 1, 2, 0)));
  assert.throws(() => rangeEdit(7, 1, "sum", "x", 0, 1, 1));
  assert.throws(() => readCell(data, "x", 2));
  assert.throws(() => new Script(7, 1, 2).read("width", 0).finish());
  assert.deepEqual(data, before);
});

test("binary writers stream rows and preserve the original frame layout", () => {
  const writer = new BoardWriter(7, 1, 2).append(-1, 2, 3, 4);
  assert.throws(() => writer.append(1, 2, 3, 4, 2));
  assert.throws(() => writer.finish());
  const data = writer.append(-1, 2, 3, 4).finish();
  assert.deepEqual(data, board());
  assert.deepEqual(
    execute(data, new Script(7, 1, 1).reduce("sum", "height", 0, 2).finish())
      .results,
    [8],
  );
  assert.throws(() => writer.append(1, 2, 3, 4));
});

test("range frames validate reserved bytes, arithmetic and revision before writing", () => {
  const data = encodeBoard(7, 1, [node, { ...node, width: Number.MAX_VALUE }]);
  const before = data.slice();
  const packet = rangeEdit(7, 1, "multiply", "width", 0, 2, 2);
  assert.throws(() => execute(data, packet), /Invalid width/);
  for (const index of [20, 21, 22, 36]) {
    const bad = rangeEdit(7, 1, "set", "width", 0, 2, 2);
    bad[index] = 255;
    assert.throws(() => execute(data, bad));
  }
  assert.deepEqual(data, before);
  const final = encodeBoard(7, 0xffffffff, [node]);
  assert.throws(
    () => execute(final, rangeEdit(7, 0xffffffff, "set", "width", 0, 1, 2)),
    /Revision exhausted/,
  );
  assert.equal(readCell(final, "width", 0), 3);
});

import { compareTransactions } from "./transactions.mjs";
// Run with node --expose-gc experiments/spbs/benchmark.mjs [PACKAGE ...]
// The flat benchmark compares equal numeric data. The compact benchmark keeps
// all editor rows, IDs, child lists and nonnumeric attributes on both sides.
import { packRows, unpackRows, sumWidths } from "./row-trial.mjs";
import assert from "node:assert/strict";
import { brotliCompressSync, constants } from "node:zlib";
import { performance } from "node:perf_hooks";
import { basename, resolve } from "node:path";
import { encodeBoard, encodeScript, execute } from "./spbs.mjs";

const fields = ["x", "y", "width", "height", "opacity"];
const median = (values) =>
  values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)];
const compress = (bytes) =>
  brotliCompressSync(bytes, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 4 },
  }).length;
const json = (value) => Buffer.from(JSON.stringify(value));
let sink = 0;
function time(fn) {
  let runs = 1;
  function sample() {
    const t = performance.now();
    for (let i = 0; i < runs; i++) sink += fn(i);
    return (performance.now() - t) * 1000;
  }
  while (sample() < 4000 && runs < 131072) runs *= 2;
  return +median(Array.from({ length: 9 }, () => sample() / runs)).toFixed(4);
}
function used() {
  global.gc();
  global.gc();
  const { heapUsed, arrayBuffers } = process.memoryUsage();
  return heapUsed + arrayBuffers;
}
function retained(make) {
  return median(
    Array.from({ length: 5 }, () => {
      const before = used();
      globalThis.hold = make();
      const delta = used() - before;
      globalThis.hold = null;
      return delta;
    }),
  );
}
function compare(a, b) {
  // A fresh byte buffer for binary, parsed objects without source text for JSON.
  const memory = (input) =>
    retained(() =>
      input.map((buf, i) =>
        i === 0 ? JSON.parse(buf.toString()) : Uint8Array.from(buf),
      ),
    );
  const stats = (input) => ({
    bytes: input.reduce((sum, buf) => sum + buf.length, 0),
    br: input.reduce((sum, buf) => sum + compress(buf), 0),
    memory: memory(input),
  });
  return { json: stats(a), mixed: stats(b) };
}

async function compact(path) {
  const { openPackage } = await import("@smallpen/local-package");
  const { createWebWorkspaceSnapshot } =
    await import("../../apps/background/src/web-projection.mjs");
  const product = await openPackage(resolve(path));
  const { editorRows } = await createWebWorkspaceSnapshot(product, {
    editorOnly: true,
    compact: true,
  });
  const { trees, attributes } = editorRows;
  const rest = attributes.map(
    ({ x, y, width, height, opacity, ...other }) => other,
  );
  const frame = encodeBoard(1, 0, attributes);
  const mask = Uint8Array.from(attributes, (a) =>
    Number(a.opacity !== undefined),
  );
  const mixed = [json({ trees, attributes: rest }), frame, mask];
  const restored = JSON.parse(mixed[0]);
  const data = new DataView(frame.buffer);
  for (let i = 0; i < attributes.length; i++) {
    fields.forEach((name, c) => {
      if (c !== 4 || mask[i])
        restored.attributes[i][name] = data.getFloat64(
          20 + 8 * (c * attributes.length + i),
          true,
        );
    });
  }
  const original = json(editorRows);
  assert.deepEqual(restored, JSON.parse(original));
  const nodes = trees.reduce((n, t) => n + t[2].length, 0);
  const { directory, bytes } = packRows(trees);
  const header = json({ attributes, directory });
  const parsed = JSON.parse(original);
  assert.deepEqual(unpackRows(directory, bytes), parsed.trees);
  const scan = (model) => {
    let sum = 0;
    for (const tree of model.trees)
      for (const row of tree[2]) sum += model.attributes[row[2]].width;
    return sum;
  };
  assert.equal(scan(parsed), sumWidths(bytes, nodes, parsed.attributes));
  const current = compare([original], mixed);
  const rowTrial = compare([original], [header, bytes]).mixed;
  const timings = {
    jsonEncode: time(() => json(editorRows).length),
    trialEncode: time(() => {
      const packed = packRows(trees);
      return (
        packed.bytes.length +
        json({ attributes, directory: packed.directory }).length
      );
    }),
    jsonRead: time(() => scan(JSON.parse(original.toString()))),
    trialRead: time(() =>
      sumWidths(
        Buffer.from(bytes),
        nodes,
        JSON.parse(header.toString()).attributes,
      ),
    ),
    trialExpand: time(() => {
      const meta = JSON.parse(header.toString());
      return scan({
        attributes: meta.attributes,
        trees: unpackRows(meta.directory, Buffer.from(bytes)),
      });
    }),
    jsSum: time(() => scan(parsed)),
    trialSum: time(() => sumWidths(bytes, nodes, parsed.attributes)),
  };
  return {
    package: basename(path),
    nodes,
    attributes: attributes.length,
    ...current,
    rowTrial,
    timings,
  };
}

function flat(n, irregular) {
  const source = Array.from({ length: n }, (_, i) => ({
    x: irregular ? i * 0.125 : (i % 40) * 20,
    y: irregular ? (i % 111) * 0.375 : Math.floor(i / 40) * 20,
    width: irregular ? 12 + (i % 301) / 16 : 16,
    height: irregular ? 15 + (i % 191) / 8 : 16,
    opacity: i % 11 === 0 ? 0 : irregular ? (i % 256) / 256 : 1,
  }));
  const text = json(source);
  const rows = JSON.parse(text);
  const data = encodeBoard(1, 0, source);
  const result = {
    n,
    irregular,
    json: {
      bytes: text.length,
      br: compress(text),
      memory: retained(() => JSON.parse(text.toString())),
      encode: time(() => json(rows).length),
      decode: time(() => JSON.parse(text.toString()).length),
    },
    binary: {
      bytes: data.length,
      br: compress(data),
      memory: retained(() => Uint8Array.from(data)),
      encode: time(() => encodeBoard(1, 0, rows).length),
      copy: time(() => Uint8Array.from(data).length),
    },
    ops: {},
  };
  // Native JS is an optimistic resident baseline without script validation.
  const row = n - 3;
  const read = { op: "read", field: "width", row };
  const steps = {
    read: [read],
    sum: [{ op: "sum", field: "width", row: 0, count: n }],
    min: [{ op: "min", field: "x", row: 0, count: n }],
    max: [{ op: "max", field: "height", row: 0, count: n }],
    hidden: [{ op: "countZero", field: "opacity", row: 0, count: n }],
    read100: Array.from({ length: 100 }, (_, i) => ({
      ...read,
      row: (i * 997) % n,
    })),
  };
  const native = {
    read: () => rows[row].width,
    sum: () => {
      let x = 0;
      for (const r of rows) x += r.width;
      return x;
    },
    min: () => {
      let x = Infinity;
      for (const r of rows) x = Math.min(x, r.x);
      return x;
    },
    max: () => {
      let x = -Infinity;
      for (const r of rows) x = Math.max(x, r.height);
      return x;
    },
    hidden: () => {
      let x = 0;
      for (const r of rows) if (r.opacity === 0) x++;
      return x;
    },
    read100: () => steps.read100.map((s) => rows[s.row].width),
  };
  for (const [key, instructions] of Object.entries(steps)) {
    const program = encodeScript(1, 0, instructions);
    const run = () => execute(data, program).results;
    assert.deepEqual(run(), [native[key]()].flat());
    result.ops[key] = {
      js: time(() => (key === "read100" ? native[key]()[99] : native[key]())),
      spbs: time(() => run().at(-1)),
      jsonBytes: json({ board: 1, revision: 0, steps: instructions }).length,
      scriptBytes: program.length,
    };
  }
  const program = encodeScript(1, 0, steps.sum);
  result.receiveSum = {
    json: time(() => {
      let x = 0;
      for (const r of JSON.parse(text.toString())) x += r.width;
      return x;
    }),
    binary: time(() => execute(Uint8Array.from(data), program).results[0]),
  };
  let revision = 0;
  for (const [op, size] of [
    ["set", 1],
    ["add", 100],
    ["multiply", 100],
    ["add", 256],
  ]) {
    const instructions = Array.from({ length: size }, (_, i) => ({
      op,
      row: i,
      field: "width",
      value: 1,
    }));
    const packet = encodeScript(1, revision, instructions);
    const view = new DataView(packet.buffer);
    const arg = (i) =>
      op === "set"
        ? 20 + (i % 2)
        : op === "add"
          ? i % 2
            ? -1
            : 1
          : i % 2
            ? 0.5
            : 2;
    function binary(i) {
      view.setUint32(12, revision, true);
      for (let j = 0; j < size; j++) view.setFloat64(28 + 16 * j, arg(i), true);
      const receipt = execute(data, packet);
      revision = receipt.revision;
      return receipt.changedCells;
    }
    function js(i) {
      const value = arg(i);
      for (let j = 0; j < size; j++) {
        const r = rows[j];
        r.width =
          op === "set"
            ? value
            : op === "add"
              ? r.width + value
              : r.width * value;
      }
      return rows[0].width;
    }
    binary(0);
    js(0);
    assert.deepEqual(
      execute(
        data,
        encodeScript(
          1,
          revision,
          instructions.map((s) => ({ ...read, row: s.row })),
        ),
      ).results,
      rows.slice(0, size).map((r) => r.width),
    );
    binary(1);
    js(1);
    result.ops[op + size] = {
      js: time(js),
      spbs: time(binary),
      scriptBytes: packet.length,
      jsonBytes: json({ board: 1, revision: 0, steps: instructions }).length,
    };
    // The adaptive warmup can run an odd number of writes. Restore both inputs.
    rows.splice(0, size, ...source.slice(0, size).map((r) => ({ ...r })));
    data.set(encodeBoard(1, 0, source));
    revision = 0;
  }
  return result;
}

if (!global.gc) throw new Error("Use node --expose-gc");
if (!process.env.ROWS_ONLY) {
  console.log(JSON.stringify({ transactions: compareTransactions(time) }));
  for (const irregular of [false, true]) {
    for (const n of [1000, 10000, 50000, 100000])
      console.log(JSON.stringify(flat(n, irregular)));
  }
}
for (const path of process.argv.slice(2))
  console.log(JSON.stringify(await compact(path)));
assert.ok(Number.isFinite(sink));

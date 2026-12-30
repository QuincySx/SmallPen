// JSON reference for the width-only edit workload. Both paths enforce
// revision, bounds, ordered reads, atomic writes and net-change accounting.
import assert from "node:assert/strict";
import { encodeBoard, encodeScript, execute } from "./spbs.mjs";

function apply(model, bytes) {
  const { board, revision, steps } = JSON.parse(bytes.toString());
  if (
    board !== 1 ||
    revision !== model.revision ||
    !Array.isArray(steps) ||
    steps.length < 1 ||
    steps.length > 256
  )
    throw new Error("Invalid envelope");
  const pending = new Map(),
    results = [];
  for (const { op, field, row, value } of steps) {
    if (
      field !== "width" ||
      !Number.isInteger(row) ||
      row < 0 ||
      row >= model.rows.length
    )
      throw new Error("Invalid target");
    const base = model.rows[row].width;
    const old = pending.get(row) ?? base;
    if (op === "read") {
      results.push(old);
      continue;
    }
    if (!Number.isFinite(value)) throw new Error("Invalid operand");
    const next =
      op === "add"
        ? old + value
        : op === "set"
          ? value
          : op === "multiply"
            ? old * value
            : NaN;
    if (!Number.isFinite(next) || next < 0)
      throw new Error("Invalid operation");
    if (base === next) pending.delete(row);
    else pending.set(row, next);
  }
  if (pending.size && revision === 0xffffffff)
    throw new Error("Revision exhausted");
  for (const [row, value] of pending) model.rows[row].width = value;
  if (pending.size) model.revision++;
  return { revision: model.revision, changedCells: pending.size, results };
}

export function compareTransactions(time) {
  const rows = Array.from({ length: 100_000 }, () => ({
    x: 0,
    y: 0,
    height: 16,
    width: 16,
  }));
  const model = { rows, revision: 0 };
  const board = encodeBoard(1, 0, rows);
  let revision = 0;
  const cases = {};
  for (const [op, size] of [
    ["read", 1],
    ["set", 1],
    ["read", 100],
    ["add", 100],
    ["multiply", 100],
    ["add", 256],
  ]) {
    const steps = Array.from({ length: size }, (_, i) => ({
      op,
      row: i * 389,
      field: "width",
    }));
    const update = (i) => {
      if (op === "read") return;
      const arg =
        op === "add"
          ? i % 2
            ? -1
            : 1
          : op === "set"
            ? 16 + (i % 2)
            : i % 2
              ? 0.5
              : 2;
      for (const step of steps) step.value = arg;
    };
    const json = (i) => {
      update(i);
      return apply(
        model,
        Buffer.from(
          JSON.stringify({ board: 1, revision: model.revision, steps }),
        ),
      );
    };
    const binary = (i) => {
      update(i);
      const receipt = execute(board, encodeScript(1, revision, steps));
      revision = receipt.revision;
      return receipt;
    };
    for (const i of [0, 1, 0, 1]) assert.deepEqual(binary(i), json(i));
    const run = (fn) =>
      time((i) => {
        const first = fn(2 * i);
        const second = fn(2 * i + 1);
        return first.revision + second.results.length;
      }) / 2;
    cases[op + size] = { json: run(json), spbs: run(binary) };
    const read = steps.map(({ field, row }) => ({ field, row, op: "read" }));
    assert.deepEqual(
      execute(board, encodeScript(1, revision, read)).results,
      read.map((s) => rows[s.row].width),
    );
    model.revision = revision;
  }
  return cases;
}

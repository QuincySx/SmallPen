// Run with node experiments/spbs/demo.mjs. Only writes to a fresh directory.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BoardWriter, Script, execute } from "./spbs.mjs";

const dir = await mkdtemp(join(tmpdir(), "smallpen-spbs-"));
const path = join(dir, "board.spbs");
const count = 100_000;
const writer = new BoardWriter(1, 7, count);
for (let i = 0; i < count; i++)
  writer.append((i % 400) * 20, Math.floor(i / 400) * 20, 16, 16);
const board = writer.finish();
const script = new Script(1, 7, 4)
  .reduce("sum", "width", 0, count)
  .multiply("width", 42, 2)
  .set("opacity", 42, 0)
  .read("width", 42)
  .finish();
const channel = new MessageChannel();
const received = new Promise((resolve) => {
  channel.port2.onmessage = (event) => resolve(event.data);
});
channel.port1.postMessage(script, [script.buffer]);
const incoming = await received;
channel.port1.close();
channel.port2.close();
const receipt = execute(board, incoming);
assert.deepEqual(receipt, {
  revision: 8,
  changedCells: 2,
  results: [1_600_000, 32],
});
await writeFile(path + ".tmp", board, { flag: "wx" });
await rename(path + ".tmp", path);
const reopened = await readFile(path);
assert.deepEqual(
  execute(
    reopened,
    new Script(1, 8, 2)
      .read("opacity", 42)
      .reduce("sum", "width", 0, count)
      .finish(),
  ).results,
  [0, 1_600_016],
);
console.log({
  path,
  boardBytes: board.length,
  scriptBytes: incoming.length,
  receipt,
});

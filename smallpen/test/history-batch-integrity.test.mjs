import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyOperationBatch, batchHistoryPath, openPackage, readBatchHistory, replayRecordedBatch } from "@smallpen/local-package";
import { copyLegacyFixture } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

async function example(t) {
  const root = await mkdtemp(join(tmpdir(), "sp-batch-history-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await copyLegacyFixture("roundtrip", join(root, "test.smallpen"));
  const batch = { batchId: "first", baseRevision: (await openPackage(path)).revision, operations: [{
    type: "update-presentation-node", screenId: "scr_roundtrip", presentationId: "pres_desktop",
    nodeId: "node_rectangle", changes: { opacity: 0.25 },
  }] };
  const result = await applyOperationBatch(path, batch);
  const ledger = await batchHistoryPath(path);
  const original = await readFile(ledger, "utf8");
  return { path, batch, result, ledger, original, receipt: JSON.parse(original).first };
}

test("invalid batch metadata cannot produce fictitious history or a replay confirmation", async t => {
  const { path, batch, receipt, ledger, original, result } = await example(t);
  const damaged = [
    null, [], {}, { ...receipt, result: null }, { ...receipt, committedAt: 12 },
    { ...receipt, baseRevision: {} }, { ...receipt, identityHash: true }, { ...receipt, operationsHash: 23 },
    { ...receipt, cliIntentHash: [] }, { ...receipt, revision: null },
    ...[
      { batchId: "other" }, { revision: batch.baseRevision }, { affectedIds: 23 }, { affectedIds: [null] },
      { history: "partial" }, { history: { status: 4 } }, { inverseBatch: { operations: 4 } },
      { changedFiles: true }, { deletedFiles: [false] },
    ].map(change => ({ ...receipt, result: { ...receipt.result, ...change } })),
  ];
  for (const entry of damaged) {
    const bytes = JSON.stringify({ first: entry });
    await writeFile(ledger, bytes);
    for (const read of [() => readBatchHistory(path), () => replayRecordedBatch(path, batch)]) {
      await assert.rejects(read(), error => {
        assert.equal(error.code, "batch_history_unavailable");
        assert.equal(error.details.ledgerPath, ledger);
        assert.equal(error.details.batchId, batch.batchId);
        return true;
      });
    }
    assert.equal(await readFile(ledger, "utf8"), bytes);
  }
  await writeFile(ledger, original);
  assert.equal((await replayRecordedBatch(path, batch)).alreadyApplied, true);
  assert.equal((await readBatchHistory(path))[0].revision, result.revision);
});

test("a malformed receipt cannot be treated as a new write against the current revision", async t => {
  const { path, batch, ledger, original, result } = await example(t);
  const next = { ...batch, baseRevision: result.revision,
    operations: [{ ...batch.operations[0], changes: { opacity: 0.55 } }] };
  const broken = '{"first":null}';
  await writeFile(ledger, broken);
  const file = join(path, "pages", "Round Trip.html");
  const before = await stat(file);
  await assert.rejects(applyOperationBatch(path, next), { code: "batch_history_unavailable" });
  assert.equal((await openPackage(path)).revision, result.revision);
  assert.equal((await stat(file)).mtimeMs, before.mtimeMs);
  assert.equal(await readFile(ledger, "utf8"), broken);
  await writeFile(ledger, original);
  assert.equal((await applyOperationBatch(path, batch)).alreadyApplied, true);
  await assert.rejects(applyOperationBatch(path, next), { code: "batch_id_conflict" });
});

test("changes and explicit replay report damaged history without rewriting it", async t => {
  const { path, batch, ledger } = await example(t);
  for (const bytes of ['{"first":null}', '{"first":{"result":{"affectedIds":23}}}', '{"first":']) {
    await writeFile(ledger, bytes);
    await assert.rejects(replayRecordedBatch(path, batch), { code: "batch_history_unavailable" });
    for (const args of [[], ["--since", batch.baseRevision]]) {
      const reply = spawnSync(process.execPath, [cli, "changes", path, ...args, "--json"], { encoding: "utf8" });
      assert.equal(reply.status, 1, reply.stdout + reply.stderr);
      const { error } = JSON.parse(reply.stdout);
      assert.equal(error.code, "batch_history_unavailable");
      assert.equal(error.writeState, "not-applied");
      assert.equal(error.details.ledgerPath, ledger);
      assert.match(error.message, /preserv/i);
    }
    assert.equal(await readFile(ledger, "utf8"), bytes);
  }
});

test("a legacy receipt still replays without time, operations hash, or base revision metadata", async t => {
  const { path, batch, receipt, ledger, result } = await example(t);
  const entry = { identityHash: receipt.identityHash, revision: receipt.revision,
    result: { batchId: batch.batchId, revision: receipt.revision } };
  await writeFile(ledger, JSON.stringify({ first: entry }));
  assert.deepEqual((await readBatchHistory(path))[0].affectedIds, []);
  const replay = await applyOperationBatch(path, batch);
  assert.equal(replay.alreadyApplied, true);
  assert.equal(replay.revision, result.revision);
});

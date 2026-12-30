import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { renderWithReceipt } from "../apps/cli/bin/lib/check-replay.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const original = pageHtml('<body class="bg-[#ffffff]"><p class="text-[#ffffff]">First</p></body>');
const bad = text => pageHtml('<body><p style="color:red">' + text + '</p></body>');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "sp-check-replay-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "test.smallpen"), { "pages/Home.html": original });
  const file = join(pkg, "pages/Home.html");
  const call = (args, status = 0, cache = "A") => {
    const result = spawnSync(process.execPath, [cli, ...args, ...(args.includes("--json") ? [] : ["--json"])], {
      encoding: "utf8",
      env: { ...process.env, HOME: dir, TMPDIR: dir, SMALLPEN_HISTORY_CACHE_DIR: join(dir, cache) },
    });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  const check = (args = [], status, cache) => call(["check", pkg, ...args], status, cache);
  const base = check();
  return { dir, pkg, file, call, check, base };
}

async function receiptPath(dir) {
  const cache = join(dir, "A");
  return join(cache, (await readdir(cache, { recursive: true })).find(entry => entry.endsWith("checks.json")));
}

test("a new package at a familiar path cannot inherit or restore files from its predecessor", async t => {
  const { pkg, file, check, base, call } = await fixture(t);
  const index = join(pkg, "index.html");
  const previous = await readFile(index, "utf8");
  const current = previous.replace(/<meta name="smallpen:package-id" content="[^"]+">/,
    '<!-- <meta name="smallpen:package-id" content="pkg_test"> --><meta content="pkg_second" name="smallpen:package-id">');
  assert.notEqual(previous, current);
  await writeFile(index, current);
  const edit = bad("Next package");
  await writeFile(file, edit);
  const invalid = check([], 1);
  assert.equal(invalid.previousRevision, null);
  assert.equal(invalid.gate.revert, undefined);
  assert.match(invalid.gate.note, /different package/i);
  for (const args of [["--revert"], ["--revert", "--if-revision", base.revision]]) {
    const { error } = check(args, 1);
    assert.equal(error.writeState, "not-applied");
    assert.match(error.message, /different package/i);
    assert.equal(await readFile(file, "utf8"), edit);
  }
  const correct = original.replace("First", "The second design");
  await writeFile(file, correct);
  const next = check();
  assert.equal(next.baselineCreated, true);
  assert.equal(next.previousRevision, null);
  assert.equal(call(["changes", pkg, "--since", next.revision]).changeCount, 0);
  await writeFile(file, bad("Bad edit"));
  assert.equal(call(check([], 1).gate.revert.argv).gate.revertStatus, "reverted");
  assert.equal(await readFile(file, "utf8"), correct);
});

test("a broken package ID can still be restored from the last accepted index", async t => {
  const { pkg, check, call } = await fixture(t);
  const index = join(pkg, "index.html");
  const originalIndex = await readFile(index, "utf8");
  await writeFile(index, originalIndex.replace(/name="smallpen:package-id" content="[^"]+"/, 'name="smallpen:package-id" content="broken"'));
  assert.equal(call(check([], 1).gate.revert.argv).gate.revertStatus, "reverted");
  assert.equal(await readFile(index, "utf8"), originalIndex);
});

for (const target of ["file", "pages", "cache"]) {
  test("a read-only " + target + " blocks a rollback before any writes and allows a safe retry", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async t => {
    const { file, dir, check, call } = await fixture(t);
    const edit = bad("Read-only");
    await writeFile(file, edit);
    const argv = check([], 1).gate.revert.argv;
    const receipt = await receiptPath(dir);
    const path = target === "file" ? file : dirname(target === "pages" ? file : receipt);
    const before = await readFile(receipt);
    const originalMode = (await stat(path)).mode & 0o777;
    const initial = await stat(file);
    try {
      await chmod(path, originalMode & ~0o222);
      const { error } = call(argv, 1);
      assert.equal(error.code, target === "cache" ? "check_cache_unavailable" : "package_not_writable");
      assert.equal(error.writeState, "not-applied");
      assert.equal(await readFile(file, "utf8"), edit);
      assert.equal((await stat(file)).mtimeMs, initial.mtimeMs);
      assert.deepEqual(await readFile(receipt), before);
    } finally {
      await chmod(path, originalMode);
    }
    assert.equal(call(argv).gate.revertStatus, "reverted");
    assert.equal(call(argv).replayed, true);
    await writeFile(file, edit);
    assert.equal(call(argv, 1).error.code, "stale_content");
    assert.equal(await readFile(file, "utf8"), edit);
  });
}

test("an interrupted rollback consumes the old authorization even if identical edits return", async t => {
  const { file, dir, check, call } = await fixture(t);
  const edit = bad("Repeated");
  await writeFile(file, edit);
  const argv = check([], 1).gate.revert.argv;
  const path = await receiptPath(dir);
  const requestId = argv[argv.indexOf("--request-id") + 1];
  const { reserveRollback } = await import("../apps/cli/bin/lib/check-replay.mjs");
  await reserveRollback({ path, requestId, prior: JSON.parse(await readFile(path)) });
  // The worker stopped after restoring the file but before finalizing its receipt.
  await writeFile(file, original);
  await writeFile(file, edit);
  assert.equal(call(argv, 1).error.code, "stale_revert");
  assert.equal(check(["--revert"], 1).error.code, "stale_revert");
  assert.equal(check(["--revert", "--request-id", "other"], 1).error.code, "stale_revert");
  assert.equal(await readFile(file, "utf8"), edit);
  const fresh = check([], 1).gate.revert.argv;
  assert.notDeepEqual(fresh, argv);
  assert.equal(call(argv, 1).error.code, "stale_revert");
  assert.equal(call(fresh).gate.revertStatus, "reverted");
  assert.equal(await readFile(file, "utf8"), original);
});

test("broken receipt structures cannot authorize an unguarded rollback or overwrite a receipt", async t => {
  const { file, dir, check, call } = await fixture(t);
  const edit = bad("Uncommitted");
  await writeFile(file, edit);
  const argv = check(["--request-id", "inspected"], 1).gate.revert.argv;
  const path = await receiptPath(dir);
  const originalCache = await readFile(path);
  const record = JSON.parse(originalCache);
  for (const damaged of [
    "{}", "null", "{", '{"receipts":{}}', '{"receipts":[null]}', '{"receipts":[{}]}',
    JSON.stringify({ ...record, guard: [] }),
    JSON.stringify({ ...record, receipts: [{ ...record.receipts[0], contentRevision: undefined }] }),
    JSON.stringify({ ...record, receipts: [...record.receipts, ...record.receipts] }),
  ]) {
    await writeFile(path, damaged);
    for (const error of [check(["--revert"], 1).error, call(argv, 1).error]) {
      assert.equal(error.code, "check_cache_unavailable");
      assert.match(error.message, /history cache/i);
      assert.equal(error.writeState, "not-applied");
    }
    assert.equal(await readFile(path, "utf8"), damaged);
    assert.equal(await readFile(file, "utf8"), edit);
  }
  await writeFile(path, originalCache);
  assert.equal(call(argv).gate.revertStatus, "reverted");
});

test("a damaged observation cannot be ignored or silently replaced", async t => {
  const { file, dir, pkg, check, call } = await fixture(t);
  const edit = bad("Observed");
  await writeFile(file, edit);
  const argv = check([], 1).gate.revert.argv;
  const path = join(dirname(await receiptPath(dir)), "observed.json");
  await writeFile(path, "{}");
  const blocked = call(argv, 1);
  assert.equal(blocked.error.code, "check_cache_unavailable");
  assert.equal(blocked.error.writeState, "not-applied");
  await writeFile(file, original.replace("First", "Changed"));
  const read = call(["view", pkg]);
  assert.ok(read.revision);
  assert.equal(read.warnings?.[0].code, "check_cache_unavailable");
  assert.match(read.warnings[0].message, /observed revision/);
  assert.equal(check([], 1).error.code, "check_cache_unavailable");
  assert.equal(await readFile(path, "utf8"), "{}");
});

test("a damaged asset cache blocks acceptance with the original recovery hint", async t => {
  const { file, dir, pkg, check } = await fixture(t);
  await mkdir(join(pkg, "assets"), { recursive: true });
  await writeFile(join(pkg, "assets/note.txt"), "keep");
  check(["--request-id", "asset"]);
  const gate = dirname(await receiptPath(dir));
  const accepted = await readFile(join(gate, "accepted.gz"));
  const blob = join(gate, "blobs", createHash("sha256").update("keep").digest("hex"));
  await writeFile(blob, "bad");
  const edit = original.replace("First", "Second");
  await writeFile(file, edit);
  const { error } = check([], 1);
  assert.equal(error.code, "check_cache_unavailable");
  assert.match(error.message, /SMALLPEN_HISTORY_CACHE_DIR/);
  assert.equal(error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), edit);
  assert.deepEqual(await readFile(join(gate, "accepted.gz")), accepted);
});

test("new rollback commands fail closed on older CLIs and pending legacy IDs remain usable", async t => {
  const { dir, file, check, call } = await fixture(t);
  await writeFile(file, bad("Legacy"));
  const args = check([], 1).gate.revert.argv;
  const id = args.indexOf("--request-id") + 1;
  assert.match(args[id], /^revert\/v2\//);
  assert.doesNotMatch(args[id], /^(revert[:/])?[a-f0-9-]{36}$/, "older readers must refuse the new command");
  assert.doesNotMatch(args[id], /^[A-Za-z0-9_.:-]{1,128}$/);
  const oldId = randomUUID();
  const legacy = [...args];
  legacy[id] = oldId;
  const filePath = await receiptPath(dir);
  const record = JSON.parse(await readFile(filePath, "utf8"));
  record.guard.revertId = oldId;
  await writeFile(filePath, JSON.stringify(record));
  const current = check([], 1).gate.revert.argv;
  assert.equal(current[id], "revert/v2/" + oldId);
  assert.equal(call(legacy).gate.revertStatus, "reverted");
  assert.equal(call(legacy).replayed, true);
  await writeFile(file, bad("Legacy"));
  assert.equal(call(current, 1).error.code, "stale_revert");
  assert.equal(await readFile(file, "utf8"), bad("Legacy"));
});

test("a completed first-generation rollback can replay after an upgrade", async t => {
  const { file, check, call, dir } = await fixture(t);
  await writeFile(file, bad("Legacy"));
  const args = check([], 1).gate.revert.argv;
  const id = args.indexOf("--request-id") + 1;
  const first = call(args);
  const path = await receiptPath(dir);
  const data = JSON.parse(await readFile(path, "utf8"));
  args[id] = args[id].replace("revert/v2/", "revert/");
  data.receipts[0].requestId = args[id];
  await writeFile(path, JSON.stringify(data));
  const retried = call(args);
  assert.equal(retried.replayed, true);
  assert.equal(retried.revision, first.revision);
  assert.equal(retried.writeState, "unchanged");
  assert.equal(await readFile(file, "utf8"), original);
});

test("upgrading a pending rejection without file identity requires one new inspection", async t => {
  const { dir, file, call, check } = await fixture(t);
  const edit = bad("From an older build");
  await writeFile(file, edit);
  const args = ["--request-id", "previous-build"];
  const old = check(args, 1).gate.revert.argv;
  const path = await receiptPath(dir);
  const record = JSON.parse(await readFile(path, "utf8"));
  delete record.guard.editKey;
  const id = old.indexOf("--request-id") + 1;
  old[id] = old[id].replace("revert/v2/", "revert/");
  const legacy = JSON.stringify(record);
  await writeFile(path, legacy);
  assert.equal(check(args, 1).error.code, "stale_revert");
  assert.equal(call(old, 1).error.code, "stale_revert");
  assert.equal(await readFile(path, "utf8"), legacy);
  assert.equal(await readFile(file, "utf8"), edit);
  const next = check([], 1).gate.revert.argv;
  assert.notDeepEqual(next, old);
  assert.equal(call(next).gate.revertStatus, "reverted");
  assert.equal(await readFile(file, "utf8"), original);
});

test("a regular file blocking a missing asset directory keeps the original diagnostic", async t => {
  const { dir, pkg, file, call, check } = await fixture(t);
  const folder = join(pkg, "assets");
  const image = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#ff0000"/></svg>';
  await mkdir(folder);
  await writeFile(join(folder, "photo.svg"), image);
  await writeFile(file, pageHtml('<body><img src="../assets/photo.svg" class="w-[16px] h-[16px]"></body>'));
  check();
  await rm(folder, { recursive: true });
  await writeFile(folder, "keep me");
  const missing = check([], 1);
  assert.ok(missing.issues?.some(issue => issue.code === "missing_asset"), JSON.stringify(missing));
  const path = await receiptPath(dir);
  const record = await readFile(path);
  const { error } = call(missing.gate.revert.argv, 1);
  assert.equal(error.code, "package_not_writable");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(await readFile(path), record);
  assert.equal(await readFile(folder, "utf8"), "keep me");
  await rm(folder);
  const fresh = check([], 1);
  assert.equal(call(fresh.gate.revert.argv).gate.revertStatus, "reverted");
  assert.equal(await readFile(join(folder, "photo.svg"), "utf8"), image);
});

test("hand-written guarded rollback IDs explain the legacy UUID reservation", async t => {
  const { file, check, call } = await fixture(t);
  await writeFile(file, bad("Manual"));
  const args = check([], 1).gate.revert.argv;
  const id = args.indexOf("--request-id") + 1;
  args[id] = randomUUID();
  const { error } = call(args, 1);
  assert.equal(error.code, "stale_revert");
  assert.match(error.message, /UUID.*reserved/);
  assert.equal(await readFile(file, "utf8"), bad("Manual"));
  args[id] = "job-" + randomUUID();
  assert.equal(call(args).gate.revertStatus, "reverted");
});

test("an exact legacy render retry verifies its receipt before allowing a different page", async t => {
  const { dir, check } = await fixture(t);
  const args = ["--render", "--page", "Home", "--request-id", "old-page", "--limit", "0"];
  check(args);
  const path = await receiptPath(dir);
  const record = JSON.parse(await readFile(path, "utf8"));
  const receipt = record.receipts[0];
  const original = createHash("sha256").update(JSON.stringify([["--limit", "0"], ["--page", "Home"], ["--render", true]])).digest("hex");
  assert.equal(receipt.signature, original, "legacy CLI can replay the original arguments");
  delete receipt.operationSignature;
  delete receipt.renderKey;
  await writeFile(path, JSON.stringify(record));
  const page = [...args.slice(0, -1), "1"];
  const conflict = check(page, 1).error;
  assert.equal(conflict.code, "request_conflict");
  assert.match(conflict.message, /original arguments/i);
  const verified = check(args);
  assert.equal(verified.replayed, true);
  const retry = check(page);
  assert.equal(retry.replayed, true);
  assert.equal(retry.renderReplayed, true);
  assert.equal(retry.render.issues.length, 1);
  assert.equal(check([...page, "--revert"], 1).error.code, "request_conflict");
});

async function variantFixture(t) {
  const testCase = await fixture(t);
  const directory = join(testCase.pkg, "components");
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "Button.html"), `<sp-component name="Button" props="Tone: primary | secondary; Size: sm | lg">
    <div class="w-[100px] h-[48px] bg-[#ffffff]"><p data-name="Label" class="text-[#ffffff]">Send</p></div>
  </sp-component>`);
  const args = (variant, limit = "0") => [
    "--render", "--component", "Button", "--variant", variant, "--request-id", "named-variant", "--limit", limit,
  ];
  return { ...testCase, args };
}

test("a named variant can page through the same report in either property order", async t => {
  const { check, args, dir } = await variantFixture(t);
  const first = check(args("Tone: secondary; Size: lg"));
  assert.equal(first.writeState, "committed");
  assert.equal(first.render.coverage.targetCount, 1);
  const path = await receiptPath(dir);
  const before = await readFile(path);
  for (const variant of ["Size: lg; Tone: secondary", "Size=lg, Tone=secondary"]) {
    const retry = check(args(variant, "1"));
    assert.equal(retry.replayed, true);
    assert.equal(retry.renderReplayed, true);
    assert.equal(retry.writeState, "unchanged");
    assert.deepEqual(retry.render.coverage.targets, first.render.coverage.targets);
    assert.equal(retry.render.issues.length, 1);
  }
  for (const variant of [
    "Size: sm; Tone: secondary", "Tone: secondary", "lg secondary", "Size: lg; secondary",
    "Tone: primary; Tone: secondary; Size: lg", "Size: lg; size: lg; Tone: secondary", "Tone: secondary; Size:",
  ]) {
    assert.equal(check(args(variant), 1).error.code, "request_conflict");
  }
  assert.deepEqual(await readFile(path), before);
});

test("old variant signatures require the original selector before accepting reordered properties", async t => {
  const { check, args, dir } = await variantFixture(t);
  const original = "Tone: secondary; Size: lg";
  const reordered = "Size: lg; Tone: secondary";
  check(args(original));
  const path = await receiptPath(dir);
  const record = JSON.parse(await readFile(path));
  const fields = [["--component", "Button"], ["--render", true], ["--variant", original]];
  const digest = entries => createHash("sha256").update(JSON.stringify(entries.sort())).digest("hex");
  assert.equal(record.receipts[0].signature, digest([...fields, ["--limit", "0"]]));
  record.receipts[0].operationSignature = digest(fields);
  await writeFile(path, JSON.stringify(record));
  assert.equal(check(args(reordered, "1"), 1).error.code, "request_conflict");
  assert.equal(check(args(original, "1")).renderReplayed, true);
  assert.equal(check(args(reordered, "1")).renderReplayed, true);
  assert.equal(check(args("Size: sm; Tone: secondary"), 1).error.code, "request_conflict");
});

test("a generated rollback cannot be spent in another cache on an identical later edit", async t => {
  const { file, check, call, base } = await fixture(t);
  assert.equal(check([], 0, "B").revision, base.revision);
  const edit = bad("Same bytes");
  await writeFile(file, edit);
  const old = check([], 1).gate.revert.argv;
  call(old);
  await writeFile(file, edit);
  const current = check([], 1, "B").gate.revert.argv;
  const { error } = call(old, 1, "B");
  assert.equal(error.code, "stale_revert");
  assert.equal(error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), edit);
  assert.equal(call(current, 0, "B").gate.revertStatus, "reverted");
});

for (const mode of ["modified", "deleted"]) {
  test(`two caches cannot reuse authorizations for the same ${mode} file after a peer restores it`, async t => {
    const { file, pkg, check, call, base } = await fixture(t);
    assert.equal(check([], 0, "B").revision, base.revision);
    const index = join(pkg, "index.html");
    const change = () => mode === "modified" ? writeFile(file, bad("Same edit")) : rm(index);
    await change();
    const a = check(["--request-id", "inspect-a"], 1).gate.revert.argv;
    const args = ["--request-id", "inspect-b"];
    const b = check(args, 1, "B").gate.revert.argv;
    assert.equal(call(a).gate.revertStatus, "reverted");
    await change();
    assert.equal(check(args, 1, "B").error?.code, "stale_revert");
    assert.equal(call(b, 1, "B").error.code, "stale_revert");
    if (mode === "modified") assert.equal(await readFile(file, "utf8"), bad("Same edit"));
    else await assert.rejects(stat(index), { code: "ENOENT" });
    const next = check([], 1, "B").gate.revert.argv;
    assert.notDeepEqual(next, b);
    assert.equal(call(next, 0, "B").gate.revertStatus, "reverted");
  });
}

test("deleting and recreating an identical file retires its old rollback even after a read-only view", async t => {
  const { pkg, call, check, base } = await fixture(t);
  const file = join(pkg, "pages/New.html");
  const edit = bad("Same edit");
  await writeFile(file, edit);
  const old = check([], 1).gate.revert.argv;
  await rm(file);
  assert.equal(call(["view", pkg]).revision, base.revision);
  await writeFile(file, edit);
  const before = await stat(file, { bigint: true });
  const { error } = call(old, 1);
  assert.equal(error.code, "stale_revert");
  assert.equal((await stat(file, { bigint: true })).mtimeNs, before.mtimeNs);
  assert.equal(await readFile(file, "utf8"), edit);
  const next = check([], 1).gate.revert.argv;
  assert.notDeepEqual(next, old);
  assert.equal(call(next).gate.revertStatus, "reverted");
});

function evictReceipts(dir, pkg, count = 64) {
  // Send the later checks through one hot process, as the daemon does.
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", `
    import { executeCli } from ${JSON.stringify(pathToFileURL(cli).href)};
    for (let n = 0; n < ${count}; n++)
      if (await executeCli(["check", process.argv[1], "--request-id", "later-" + n, "--json"])) break;
  `, pkg], { encoding: "utf8", env: { ...process.env, HOME: dir, TMPDIR: dir, SMALLPEN_HISTORY_CACHE_DIR: join(dir, "A") } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, count);
}

for (const mode of ["pinned", "plain", "unchanged"]) {
  test(`a custom ${mode} rollback ID cannot undo a later edit in a peer cache`, async t => {
    const { file, check, base } = await fixture(t);
    assert.equal(check([], 0, "B").revision, base.revision);
    const edit = bad("Repeated");
    const args = ["--revert", "--request-id", "rollback-owner"];
    if (mode !== "unchanged") await writeFile(file, edit);
    if (mode === "pinned") args.push("--if-revision", base.revision, "--if-content", check([], 1).contentRevision);
    assert.equal(check(args).gate.revertStatus, mode === "unchanged" ? "unchanged" : "reverted");
    assert.equal(check(args).replayed, true);
    await writeFile(file, edit);
    const { error } = check(args, 1, "B");
    assert.equal(error.code, "stale_revert");
    assert.equal(error.writeState, "not-applied");
    assert.match(error.message, /without --revert/);
    assert.equal(await readFile(file, "utf8"), edit);
    assert.equal(check(["--revert", "--request-id", "rollback-peer"], 0, "B").gate.revertStatus, "reverted");
  });
}

test("a damaged eviction shard cannot advance the accepted revision before an error", async t => {
  const { file, dir, pkg, check, base } = await fixture(t);
  const id = "job-old";
  check(["--revert", "--request-id", id]);
  evictReceipts(dir, pkg, 63);
  const receipts = await receiptPath(dir);
  const gate = dirname(receipts);
  const accepted = join(gate, "accepted.gz");
  const digest = createHash("sha256").update(id).digest("hex");
  const path = join(gate, "spent-reverts", digest.slice(0, 2) + ".json");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, "[truncated");
  const before = await readFile(accepted);
  const ledger = await readFile(receipts);
  await writeFile(file, original.replace("First", "Second"));
  const args = ["--request-id", "job-new", "--if-revision", base.revision];
  const { error } = check(args, 1);
  assert.equal(error.code, "check_cache_unavailable");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(await readFile(accepted), before);
  assert.deepEqual(await readFile(receipts), ledger);
  await rm(path);
  assert.equal(check(args).writeState, "committed");
  assert.equal(check(args).replayed, true);
});

test("a crash between writing the spent-ID shard and dropping its receipt can be retried", async t => {
  const { file, dir, pkg, check } = await fixture(t);
  const digest = id => createHash("sha256").update(id).digest("hex");
  const first = "owner-0";
  const key = digest(first).slice(0, 2);
  let next = 1;
  while (!digest("owner-" + next).startsWith(key)) next++;
  const second = "owner-" + next;
  for (const id of [first, second]) check(["--revert", "--request-id", id]);
  evictReceipts(dir, pkg, 63);
  const shard = join(dirname(await receiptPath(dir)), "spent-reverts", key + ".json");
  assert.deepEqual(JSON.parse(await readFile(shard)), [digest(first)]);
  const both = [digest(first), digest(second)];
  await writeFile(shard, JSON.stringify(both));
  const args = ["--request-id", "after-interrupt"];
  check(args);
  assert.equal(check(args).replayed, true);
  assert.deepEqual(JSON.parse(await readFile(shard)), both);
  const edit = bad("Later edit");
  await writeFile(file, edit);
  for (const id of [first, second])
    assert.equal(check(["--revert", "--request-id", id], 1).error.code, "stale_revert");
  await writeFile(shard, JSON.stringify([digest(first)]));
  assert.equal(check(["--revert", "--request-id", second], 1).error.code, "check_cache_unavailable");
  assert.equal(await readFile(file, "utf8"), edit);
});

test("a rollback stays spent after 64 other requests evict its receipt", async t => {
  const { dir, pkg, file, check, call } = await fixture(t);
  const edit = bad("Same bytes");
  await writeFile(file, edit);
  const old = check([], 1).gate.revert.argv;
  call(old);
  evictReceipts(dir, pkg);
  await writeFile(file, edit);
  const current = check([], 1).gate.revert.argv;
  const { error } = call(old, 1);
  assert.equal(error.code, "stale_revert");
  assert.equal(error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), edit);
  assert.equal(call(current).gate.revertStatus, "reverted");
});

test("custom rollback IDs cannot authorize later edits once their detailed receipts expire", async t => {
  const { dir, pkg, file, check, call } = await fixture(t);
  const edit = bad("Same bytes");
  const unpinned = ["check", pkg, "--revert", "--request-id", "owner-unpinned", "--file", "pages/Home.html"];
  const noop = ["check", pkg, "--revert", "--request-id", "owner-noop"];
  assert.equal(call(noop).gate.revertStatus, "unchanged");
  await writeFile(file, bad("First"));
  check([], 1);
  call(unpinned);
  await writeFile(file, edit);
  const pinned = check([], 1).gate.revert.argv;
  pinned[pinned.indexOf("--request-id") + 1] = "owner-pinned";
  call(pinned);
  evictReceipts(dir, pkg);
  await writeFile(file, edit);
  const before = await readFile(await receiptPath(dir));
  for (const old of [unpinned, pinned, noop]) {
    const { error } = call(old, 1);
    assert.equal(error.code, "stale_revert");
    assert.equal(error.writeState, "not-applied");
    assert.equal(await readFile(file, "utf8"), edit);
    assert.deepEqual(await readFile(await receiptPath(dir)), before);
  }
  const digest = createHash("sha256").update("owner-unpinned").digest("hex");
  const shard = join(dirname(await receiptPath(dir)), "spent-reverts", digest.slice(0, 2) + ".json");
  const ids = await readFile(shard, "utf8");
  assert.ok(JSON.parse(ids).includes(digest));
  assert.doesNotMatch(ids, /owner-unpinned|Same bytes/);
  for (const corrupt of ["invalid", "[]", JSON.stringify(["f".repeat(64)]), undefined]) {
    if (corrupt) await writeFile(shard, corrupt);
    else await rm(shard);
    assert.equal(call(unpinned, 1).error.code, "check_cache_unavailable");
    assert.equal(await readFile(file, "utf8"), edit);
  }
  await writeFile(shard, ids);
  assert.equal(call([...unpinned.slice(0, 4), "owner-new"]).gate.revertStatus, "reverted");
  assert.equal(await readFile(file, "utf8"), original);
});

test("an old inspection cannot reopen a closed rejection when identical file contents return", async t => {
  const { file, check, call } = await fixture(t);
  const args = ["--request-id", "inspect-first"];
  const edit = bad("Duplicate");
  await writeFile(file, edit);
  const rejection = check(args, 1);
  call(rejection.gate.revert.argv);
  await writeFile(file, edit);
  const retry = check(args, 1);
  assert.equal(retry.error.code, "stale_revert");
  assert.equal(await readFile(file, "utf8"), edit);
  const fresh = check([], 1);
  assert.notDeepEqual(fresh.gate.revert.argv, rejection.gate.revert.argv);
  const next = ["--request-id", "inspect-next"];
  const newer = check(next, 1);
  assert.deepEqual(newer.gate.revert.argv, fresh.gate.revert.argv);
  const old = check(args, 1);
  assert.equal(old.error.code, "stale_revert");
  assert.equal(old.error.writeState, "unchanged");
  assert.equal(await readFile(file, "utf8"), edit);
  assert.deepEqual(check(next, 1).gate.revert.argv, fresh.gate.revert.argv);
  assert.equal(call(fresh.gate.revert.argv).gate.revertStatus, "reverted");
});

test("alternating replays keep the latest guard and can use a read-only receipt cache", async t => {
  const { dir, file, check, call } = await fixture(t);
  await writeFile(file, bad("Original"));
  const old = check([], 1).gate.revert.argv;
  call(old);
  const clean = ["--request-id", "later"];
  check(clean);
  const path = await receiptPath(dir);
  const initial = await stat(path, { bigint: true });
  const before = await readFile(path);
  for (const mode of [0o755, 0o555]) {
    try {
      await chmod(dirname(path), mode);
      assert.equal(call(old).replayed, true);
      assert.deepEqual(await readFile(path), before);
      assert.equal(check(clean).replayed, true);
      assert.equal((await stat(path, { bigint: true })).ino, initial.ino);
    } finally {
      await chmod(dirname(path), 0o755);
    }
  }
});

test("a scoped rollback replays equivalent relative file lists and rejects a different target", async t => {
  const { file, check, call } = await fixture(t);
  await writeFile(file, bad("Same target"));
  const argv = check([], 1).gate.revert.argv;
  const first = call([...argv, "--file", "./pages/Home.html"]);
  assert.equal(first.gate.revertStatus, "reverted");
  const again = call([...argv, "--file", "pages/Home.html", "--file", "./pages/Home.html"]);
  assert.equal(again.replayed, true);
  assert.equal(again.writeState, "unchanged");
  assert.match(again.gate.note, /already restored 1 file/i);
  assert.equal(again.originalResult.revertedFileCount, 1);
  assert.equal(call([...argv, "--file", "pages/Other.html"], 1).error.code, "request_conflict");
  assert.equal(call(argv, 1).error.code, "request_conflict");
  assert.equal(await readFile(file, "utf8"), original);
});

test("two owners sharing a rollback command get a fresh inspection when their file scopes diverge", async t => {
  const { file, pkg, check, call } = await fixture(t);
  const other = join(pkg, "pages/Other.html");
  await writeFile(file, bad("First owner"));
  await writeFile(other, bad("Second owner"));
  const argv = check([], 1).gate.revert.argv;
  call([...argv, "--file", "pages/Home.html"], 1);
  const { error } = call([...argv, "--file", "pages/Other.html"], 1);
  assert.equal(error.code, "request_conflict");
  assert.equal(error.writeState, "not-applied");
  assert.match(error.message, /gate\.revert\.argv/);
  assert.doesNotMatch(error.message, /use a new ID/i);
  const [next] = error.details.nextOperations;
  assert.equal(next.operation, "smallpen.check");
  assert.deepEqual(next.argv, ["check", argv[1], "--json"]);
  const current = call(next.argv, 1).gate.revert.argv;
  assert.notDeepEqual(current, argv);
  assert.equal(call([...current, "--file", "pages/Other.html"]).gate.revertStatus, "reverted");
  assert.equal(await readFile(file, "utf8"), original);
});

test("a partial acceptance retry names the files accepted before the response was lost", async t => {
  const { dir, file, pkg, check } = await fixture(t);
  await writeFile(file, original.replace("First", "Accepted"));
  await writeFile(join(pkg, "pages/Other.html"), bad("Other owner"));
  const args = ["--request-id", "multi-person"];
  const first = check(args, 1);
  assert.deepEqual(first.changedFiles, ["pages/Home.html"]);
  for (const extra of [[], ["--full"]]) {
    const replay = check([...args, ...extra], 1);
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.changedFiles, []);
    assert.deepEqual(replay.originalResult.changedFiles, first.changedFiles);
    assert.equal(replay.originalResult.writeState, "committed");
  }
  const text = spawnSync(process.execPath, [cli, "check", pkg, ...args], {
    encoding: "utf8", env: { ...process.env, HOME: dir, TMPDIR: dir, SMALLPEN_HISTORY_CACHE_DIR: join(dir, "A") },
  });
  assert.equal(text.status, 1);
  assert.match(text.stdout, /previously accepted pages\/Home\.html/i);
});

test("a retry bounds its original changed paths and reports all omissions", async t => {
  const { pkg, check } = await fixture(t);
  for (let n = 0; n < 18; n++) await writeFile(join(pkg, "pages", "Team-" + n + "-" + "x".repeat(79) + ".html"), original);
  const args = ["--request-id", "bulk-edit"];
  const first = check(args);
  const { originalResult } = check(args);
  assert.equal(originalResult.changedFileCount, 18);
  assert.ok(originalResult.omittedChangedFileCount > 0);
  assert.equal(originalResult.changedFiles.length + originalResult.omittedChangedFileCount, 18);
  assert.ok(Buffer.byteLength(JSON.stringify(originalResult.changedFiles)) <= 1024);
  assert.deepEqual(originalResult.changedFiles, first.changedFiles.slice(0, originalResult.changedFiles.length));
});

test("interior dots and repeated separators select the same file and preserve the legacy signature", async t => {
  const { dir, file, check, call } = await fixture(t);
  await writeFile(file, bad("Same target"));
  const argv = check([], 1).gate.revert.argv;
  const selector = "./pages//./Home.html";
  const first = call([...argv, "--file", selector]);
  assert.equal(first.gate.revertStatus, "reverted");
  assert.deepEqual(first.gate.reverted, [{ path: "pages/Home.html", action: "restored" }]);
  const fields = [["--if-revision", argv[argv.indexOf("--if-revision") + 1]],
    ["--if-content", argv[argv.indexOf("--if-content") + 1]], ["--file", selector], ["--revert", true]];
  const legacy = createHash("sha256").update(JSON.stringify(fields.sort())).digest("hex");
  assert.equal(JSON.parse(await readFile(await receiptPath(dir))).receipts[0].signature, legacy);
  const before = await stat(file, { bigint: true });
  const retry = call([...argv, "--file", "pages/Home.html", "--file", "././pages/./Home.html"]);
  assert.equal(retry.replayed, true);
  assert.equal(retry.writeState, "unchanged");
  assert.deepEqual(retry.originalResult.revertedFiles, ["pages/Home.html"]);
  assert.equal((await stat(file, { bigint: true })).mtimeNs, before.mtimeNs);
});

test("invalid rollback paths refuse the whole selection without spending the request ID", async t => {
  const { dir, file, check, call } = await fixture(t);
  const edit = bad("Pending");
  await writeFile(file, edit);
  const argv = check([], 1).gate.revert.argv;
  const receipt = await receiptPath(dir);
  const before = await readFile(receipt);
  for (const invalid of [".", "./", "././", "pages/.", "pages/Home.html/", "/pages/Home.html",
    "../pages/Home.html", "pages/../pages/Home.html", "C:/pages/Home.html", "C:\\pages\\Home.html", "pages\\Home.html"]) {
    const { error } = call([...argv, "--file", "pages/Home.html", "--file", invalid], 1);
    assert.equal(error.code, "invalid_revert_file");
    assert.equal(error.writeState, "not-applied");
    assert.equal(error.details.received, invalid);
    assert.match(error.message, /--file.*pages\/Home\.html/);
    assert.deepEqual(await readFile(receipt), before);
    assert.equal(await readFile(file, "utf8"), edit);
  }
  assert.equal(check(["--revert", "--file", "./"], 1).error.code, "invalid_revert_file");
  assert.deepEqual(await readFile(receipt), before);
  const corrected = [...argv, "--file", "pages/Home.html"];
  assert.equal(call(corrected).gate.revertStatus, "reverted");
  assert.equal(call(corrected).replayed, true);
  assert.equal(await readFile(file, "utf8"), original);
});

test("directory selectors refuse the whole rollback before spending an ID", async t => {
  const { dir, file, pkg, check, call } = await fixture(t);
  const module = join(pkg, "pages/Help");
  await mkdir(module);
  await writeFile(join(module, "Guide.html"), pageHtml("<body></body>", { depth: 2 }));
  check();
  await rm(module, { recursive: true });
  const edit = bad("Pending");
  await writeFile(file, edit);
  await mkdir(join(pkg, "pages/Empty"));
  const invalid = check(["--revert", "--file", "pages/Help", "--file", "pages/Home.html"], 1);
  assert.equal(invalid.error.code, "invalid_revert_file");
  assert.equal(invalid.error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), edit);
  const argv = check([], 1).gate.revert.argv;
  const path = await receiptPath(dir);
  const before = await readFile(path);
  for (const folder of ["pages", "pages/Empty", "./pages//Empty"]) {
    for (const valid of [[], ["--file", "pages/Home.html"]]) {
      const { error } = call([...argv, ...valid, "--file", folder], 1);
      assert.equal(error?.code, "invalid_revert_file");
      assert.equal(error.writeState, "not-applied");
      assert.equal(error.details.received, folder);
      assert.equal(await readFile(file, "utf8"), edit);
      assert.deepEqual(await readFile(path), before);
    }
  }
  assert.equal(call([...argv, "--file", "pages/Home.html"]).gate.revertStatus, "reverted");
});

test("a scoped replay identifies the files previously restored and those never matched", async t => {
  const { dir, file, pkg, check, call } = await fixture(t);
  await writeFile(file, bad("Mine"));
  await writeFile(join(pkg, "pages/Peer.html"), bad("Peer"));
  const argv = check([], 1).gate.revert.argv;
  const first = call([...argv, "--file", "pages/Home.html", "--file", "./pages/Absent.html", "--file", "pages/Absent.html"], 1);
  assert.equal(first.gate.revertStatus, "partial");
  assert.deepEqual(first.gate.unmatchedFiles, ["pages/Absent.html"]);
  assert.equal(first.gate.unmatchedFileCount, 1);
  const retry = [...argv, "--file", "pages/Absent.html", "--file", "./pages/Home.html"];
  const again = call(retry, 1);
  assert.equal(again.replayed, true);
  assert.equal(again.writeState, "unchanged");
  assert.equal(again.gate.revertStatus, "unchanged");
  assert.equal(again.gate.reverted, undefined);
  assert.deepEqual(again.gate.revert.argv, first.gate.revert.argv);
  assert.deepEqual(again.changedFiles, []);
  assert.deepEqual(again.originalResult.revertedFiles, ["pages/Home.html"]);
  assert.equal(again.originalResult.revertedFileCount, 1);
  assert.deepEqual(again.originalResult.unmatchedFiles, first.gate.unmatchedFiles);
  assert.equal(again.originalResult.unmatchedFileCount, 1);
  assert.match(again.gate.note, /Home\.html.*Absent\.html/);
  assert.equal(await readFile(file, "utf8"), original);
  assert.equal(await readFile(join(pkg, "pages/Peer.html"), "utf8"), bad("Peer"));

  // A pre-upgrade receipt knows how many files changed but cannot name them.
  const path = await receiptPath(dir);
  const record = JSON.parse(await readFile(path, "utf8"));
  record.receipts[0].originalResult = { writeState: "committed", changedFileCount: 1, revertedFileCount: 1 };
  await writeFile(path, JSON.stringify(record));
  const legacy = call(retry, 1);
  assert.deepEqual(legacy.originalResult, record.receipts[0].originalResult);
  assert.doesNotMatch(legacy.gate.note, /Home\.html|Absent\.html/);
});

test("a scoped rollback with no match remembers the normalized selection on retry", async t => {
  const { file, check, call } = await fixture(t);
  await writeFile(file, bad("Keep"));
  const argv = [...check([], 1).gate.revert.argv, "--file", "./pages/Other.html", "--file", "pages/Other.html"];
  const first = call(argv, 1);
  const retry = call(argv, 1);
  assert.deepEqual(first.gate.unmatchedFiles, ["pages/Other.html"]);
  assert.deepEqual(retry.originalResult.unmatchedFiles, first.gate.unmatchedFiles);
  assert.equal(retry.originalResult.unmatchedFileCount, 1);
  assert.equal(retry.originalResult.revertedFileCount, 0);
  assert.deepEqual(retry.originalResult.revertedFiles, []);
  assert.deepEqual(retry.gate.revert.argv, first.gate.revert.argv);
  assert.equal(retry.gate.note, first.gate.note);
  assert.match(retry.gate.note, /Nothing to revert.*pages\/Other\.html/);
  assert.equal(await readFile(file, "utf8"), bad("Keep"));
});

test("scoped receipt paths have a shared byte budget and explicit omission counts", async t => {
  const { dir, file, check, call } = await fixture(t);
  await writeFile(file, bad("Never store the page body"));
  const misses = Array.from({ length: 60 }, (_, n) => `pages/miss-${n}-${'é"'.repeat(45)}.html`);
  const argv = [...check([], 1).gate.revert.argv, "--file", "pages/Home.html", ...misses.flatMap(path => ["--file", path])];
  const first = call(argv);
  const reply = call(argv);
  assert.ok(reply.outputBytes <= 8192);
  const result = reply.originalResult;
  assert.deepEqual(result.revertedFiles, ["pages/Home.html"]);
  assert.equal(result.unmatchedFileCount, misses.length);
  assert.deepEqual(result.unmatchedFiles, first.gate.unmatchedFiles);
  assert.equal(first.gate.unmatchedFileCount, misses.length);
  assert.ok(result.omittedFileCount > 0);
  assert.equal(result.omittedFileCount + result.unmatchedFiles.length, misses.length);
  assert.ok(Buffer.byteLength(JSON.stringify([result.revertedFiles, result.unmatchedFiles])) <= 1024);
  assert.match(reply.gate.note, /omitted/i);
  assert.doesNotMatch(await readFile(await receiptPath(dir), "utf8"), /Never store the page body/);
});

test("a render failure preserves scoped rollback results before and after retry", async t => {
  const { file, check, call } = await fixture(t);
  await writeFile(file, bad("Mine"));
  const argv = [...check([], 1).gate.revert.argv, "--file", "pages/Home.html", "--file", "pages/Other.html", "--render", "--page", "Missing"];
  const first = call(argv, 1).error;
  assert.equal(first.code, "unknown_page");
  assert.equal(first.writeState, "committed");
  assert.deepEqual(first.details.unmatchedFiles, ["pages/Other.html"]);
  const retry = call(argv, 1).error;
  assert.equal(retry.details.replayed, true);
  assert.deepEqual(retry.details.originalResult.unmatchedFiles, first.details.unmatchedFiles);
  assert.deepEqual(retry.details.originalResult.revertedFiles, ["pages/Home.html"]);
  assert.equal(await readFile(file, "utf8"), original);
});

test("a delayed bare rollback cannot target another agent's newly inspected error", async t => {
  const { file, check, call } = await fixture(t);
  const bare = ["--revert", "--file", "pages/Home.html"];
  await writeFile(file, bad("Mine"));
  check(bare);
  await writeFile(file, bad("Peer"));
  const current = check([], 1).gate.revert.argv;
  assert.equal(check(bare, 1).error.code, "stale_content");
  assert.equal(await readFile(file, "utf8"), bad("Peer"));
  assert.equal(call(current).gate.revertStatus, "reverted");
});

test("an observed edit blocks unsafe acceptance but keeps the actual file diagnostics", async t => {
  const { pkg, file, check, call, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Preview"));
  call(["view", pkg]);
  await writeFile(file, "<script>invalid</script>");
  const result = check([], 1);
  assert.equal(result.error.code, "stale_baseline");
  assert.equal(result.error.writeState, "not-applied");
  assert.equal(result.error.details.acceptedRevision, base.revision);
  assert.ok(result.error.details.issues.some(issue => issue.file === "pages/Home.html" && issue.code === "missing_body"));
  assert.equal(await readFile(file, "utf8"), "<script>invalid</script>");
});

test("a dark-only cycle never becomes the version restored by rollback", async t => {
  const { pkg, file, check, call } = await fixture(t);
  const tokens = join(pkg, "tokens.css");
  const good = `:root { --color-safe: #123456; --color-primary: var(--color-safe); --color-alt: var(--color-primary); }
:root[data-mode="light"] {}
:root[data-mode="dark"] { --color-primary: #aaaaff; }`;
  await writeFile(tokens, good);
  await writeFile(file, original.replace("bg-[#ffffff]", "bg-primary"));
  const base = check();
  await writeFile(tokens, good.replace("#aaaaff", "var(--color-alt)"));
  const args = ["--if-revision", base.revision, "--request-id", "bad-theme", "--render", "--all-themes"];
  const rejected = check(args, 1);
  assert.equal(rejected.acceptedRevision, base.revision);
  assert.equal(rejected.renderOk, false);
  assert.ok(rejected.issues.some(issue => issue.file === "tokens.css" && issue.line === 3 && issue.code === "token_alias_cycle"));
  const retry = check(args, 1);
  assert.equal(retry.replayed, true);
  assert.deepEqual(retry.gate.revert.argv, rejected.gate.revert.argv);
  assert.equal(call(retry.gate.revert.argv).revision, base.revision);
  assert.equal(await readFile(tokens, "utf8"), good);
  const dark = call(["view", pkg, "--page", "Home", "--theme", "mode/dark", "--as", "spec"]);
  assert.match(dark.text, /#aaaaff/);
});

test("generated revert instructions cannot discard a later rejected edit or another file", async t => {
  const { file, pkg, check, call, base } = await fixture(t);
  await writeFile(file, bad("Agent A"));
  const rejected = check([], 1);
  assert.equal(rejected.acceptedRevision, base.revision);
  assert.notEqual(rejected.contentRevision, base.revision);
  const next = rejected.gate.revert.argv;
  assert.ok(next.includes("--json"));
  assert.ok(next.includes("--if-revision") && next.includes("--if-content"));
  await writeFile(file, bad("Agent B"));
  const peer = join(pkg, "pages/Peer.html");
  await writeFile(peer, bad("Peer"));
  const { error } = call(next, 1);
  assert.equal(error.code, "stale_content");
  assert.equal(error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), bad("Agent B"));
  assert.equal(await readFile(peer, "utf8"), bad("Peer"));
});

test("a completed revert can be retried without reapplying it to a later edit", async t => {
  const { file, check, call, base } = await fixture(t);
  await writeFile(file, bad("Invalid"));
  const next = check([], 1).gate.revert.argv;
  const result = call(next);
  assert.equal(result.revision, base.revision);
  assert.equal(result.gate.revertStatus, "reverted");
  const repeat = call(next);
  assert.equal(repeat.replayed, true);
  assert.equal(repeat.writeState, "unchanged");
  assert.equal(repeat.revision, result.revision);
  assert.deepEqual(repeat.originalResult, { writeState: "committed", changedFiles: ["pages/Home.html"], changedFileCount: 1, revertedFileCount: 1 });
  await writeFile(file, bad("Again"));
  assert.equal(call(next, 1).error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), bad("Again"));
});

test("a bare retry after a completed rollback cannot discard a new rejected edit", async t => {
  const { file, check } = await fixture(t);
  const args = ["--revert", "--file", "pages/Home.html"];
  await writeFile(file, bad("A"));
  check(args);
  assert.equal(check(args).gate.revertStatus, "unchanged");
  await writeFile(file, bad("B"));
  assert.equal(check(args, 1).error.code, "stale_content");
  assert.equal(await readFile(file, "utf8"), bad("B"));
});

test("a different history cache cannot roll back past a revision the agent read", async t => {
  const { file, pkg, call, check, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Resolved"));
  const b = check([], 0, "B");
  assert.notEqual(b.revision, base.revision);
  assert.equal(call(["view", pkg]).revision, b.revision);
  await writeFile(file, bad("Next"));
  const { error } = check(["--revert", "--file", "pages/Home.html"], 1);
  assert.equal(error.code, "stale_baseline");
  assert.equal(error.details.acceptedRevision, base.revision);
  assert.equal(error.details.observedRevision, b.revision);
  assert.equal(await readFile(file, "utf8"), bad("Next"));
});

test("a pending view revision pins disk content while the previous check pins acceptance", async t => {
  const { pkg, file, check, call, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Pending"));
  const seen = call(["view", pkg]);
  assert.notEqual(seen.revision, base.revision);
  const id = ["--request-id", "from-view"];
  const { error } = check([...id, "--if-revision", seen.revision], 1);
  assert.equal(error.code, "stale_revision");
  assert.equal(error.writeState, "not-applied");
  assert.equal(error.details.acceptedRevision, base.revision);
  assert.equal(error.details.contentRevision, seen.revision);
  assert.match(error.message, /--if-revision.*acceptedRevision/);
  assert.match(error.message, /--if-content.*contentRevision/);
  const args = [...id, "--if-revision", error.details.acceptedRevision, "--if-content", seen.revision];
  await writeFile(file, original.replace("First", "Newer"));
  assert.equal(check(args, 1).error.code, "stale_content");
  const current = call(["view", pkg]);
  const accepted = check(args.with(-1, current.revision));
  assert.equal(accepted.previousRevision, base.revision);
  assert.equal(accepted.revision, current.revision);
  assert.equal(check(args.with(-1, current.revision)).replayed, true);
});

test("a fresh cache explains how to guard a first check without an accepted baseline", async t => {
  const { pkg, call, check } = await fixture(t);
  const view = call(["view", pkg], 0, "B");
  const { error } = check(["--if-revision", view.revision], 1, "B");
  assert.equal(error.code, "stale_revision");
  assert.equal(error.details.acceptedRevision, null);
  assert.match(error.message, /no accepted revision/i);
  assert.match(error.message, /omit --if-revision.*--if-content/i);
  assert.equal(check(["--if-content", view.revision], 0, "B").revision, view.revision);
});

test("checks return version, changed paths and previous revision without another read", async t => {
  const { file, check, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Updated"));
  const changed = check(["--if-revision", base.revision]);
  assert.equal(changed.previousRevision, base.revision);
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.changedFiles, ["pages/Home.html"]);
  assert.match(changed.cliVersion, /^\d+\.\d+\.\d+/);
  assert.match(changed.contractRevision, /^[0-9a-f]{64}$/);
  assert.equal(check().changed, false);
  assert.equal(check(["--if-revision", base.revision], 1).error.code, "stale_revision");
});

test("a request ID replays a check only while its result still matches disk", async t => {
  const { file, check, base } = await fixture(t);
  const args = ["--request-id", "example-123", "--if-revision", base.revision];
  await writeFile(file, original.replace("First", "Updated"));
  const first = check(args);
  const repeat = check(args);
  assert.equal(repeat.requestId, "example-123");
  assert.equal(repeat.replayed, true);
  assert.equal(repeat.revision, first.revision);
  assert.equal(repeat.previousRevision, base.revision);
  assert.equal(repeat.writeState, "unchanged");
  assert.equal(check([...args, "--revert"], 1).error.code, "request_conflict");
  await writeFile(file, original.replace("First", "Later"));
  const stale = check(args, 1).error;
  assert.equal(stale.code, "stale_content");
  assert.match(stale.message, /new --request-id/);
  assert.doesNotMatch(stale.message, /--revert/);
  assert.equal(check().previousRevision, first.revision);
  const baseline = check(args, 1).error;
  assert.equal(baseline.code, "stale_revision");
  assert.match(baseline.message, /new --request-id/);
});

test("repeating a completed render reuses the matching report across CLI processes", async t => {
  const { check, file } = await fixture(t);
  const args = ["--request-id", "preview", "--render", "--all-themes"];
  const first = check(args);
  assert.equal(first.render.status, "valid");
  assert.equal(first.renderOk, true);
  const retry = check(args);
  assert.equal(retry.renderReplayed, true);
  assert.equal(retry.replayed, true);
  assert.equal(retry.writeState, "unchanged");
  assert.deepEqual(retry.render, first.render);
  // A detailed report is a different presentation of the same write.
  const detailed = check([...args, "--full"]);
  assert.ok(!detailed.renderReplayed);
  assert.equal(detailed.replayed, true);
  await writeFile(file, original.replace("First", "Next"));
  assert.equal(check(args, 1).error.code, "stale_content");
});

test("alternating report pages survive process restarts within one bounded package cache", async t => {
  const { dir, check } = await fixture(t);
  const page = ["--request-id", "page", "--render", "--page", "Home"];
  const all = ["--request-id", "whole", "--render", "--all-themes"];
  for (const args of [page, all]) {
    const count = check([...args, "--limit", "0"]);
    assert.equal(count.renderReplayed, false);
    assert.equal(count.render.issueCount, 1);
  }
  const path = join(await receiptPath(dir), "..", "last-render.json");
  const before = await readFile(path);
  assert.ok(before.byteLength <= 256 * 1024);
  for (const args of [page, all]) {
    const replay = check([...args, "--limit", "1"]);
    assert.equal(replay.renderReplayed, true);
    assert.equal(replay.render.issues.length, 1);
    assert.equal(replay.writeState, "unchanged");
  }
  assert.deepEqual(await readFile(path), before);
});

test("a cached report from another page cannot hide an issue on retry", async t => {
  const { dir, pkg, check } = await fixture(t);
  await writeFile(join(pkg, "pages/Clean.html"), original.replace("text-[#ffffff]", "text-[#111111]"));
  const request = ["--request-id", "low", "--render", "--page", "Home"];
  const clean = check(["--request-id", "clean", "--render", "--page", "Clean"]);
  const first = check(request);
  assert.equal(clean.render.issueCount, 0);
  assert.equal(first.render.issueCount, 1);
  assert.equal(check(request).renderReplayed, true);
  const receipts = await receiptPath(dir);
  const before = await readFile(receipts);
  const cache = join(dirname(receipts), "last-render.json");
  const entries = JSON.parse(await readFile(cache, "utf8"));
  entries[0].render = entries[1].render;
  await writeFile(cache, JSON.stringify(entries));
  const next = check(request);
  assert.deepEqual(next.render, first.render);
  assert.equal(next.renderReplayed, false);
  assert.equal(next.replayed, true);
  assert.equal(next.writeState, "unchanged");
  assert.equal(check(request).renderReplayed, true);
  assert.deepEqual(await readFile(receipts), before);
});

test("copying or swapping valid render keys between receipts cannot redirect a page retry", async t => {
  const { dir, pkg, check } = await fixture(t);
  await writeFile(join(pkg, "pages/Clean.html"), original.replace("text-[#ffffff]", "text-[#111111]"));
  const args = name => ["--render", "--page", name, "--request-id", name];
  const home = check(args("Home"));
  const clean = check(args("Clean"));
  assert.equal(home.render.issueCount, 1);
  assert.equal(clean.render.issueCount, 0);
  const path = await receiptPath(dir);
  const record = JSON.parse(await readFile(path, "utf8"));
  const [first, second] = record.receipts;
  const key = first.renderKey;
  first.renderKey = second.renderKey;
  await writeFile(path, JSON.stringify(record));
  const retry = check(args("Home"));
  assert.deepEqual(retry.render, home.render);
  assert.equal(retry.replayed, true);
  assert.equal(retry.renderReplayed, false);
  assert.equal(check([...args("Home"), "--limit", "0"]).renderReplayed, true);
  second.renderKey = key;
  await writeFile(path, JSON.stringify(record));
  assert.deepEqual(check(args("Clean")).render, clean.render);
  assert.deepEqual(check(args("Home")).render, home.render);
});

test("large issue lists reuse a bounded report across pages and recover from damaged cache entries", async t => {
  const { dir, file, check } = await fixture(t);
  const items = Array.from({ length: 54 }, (_, i) =>
    `<p data-name="Title ${i}" class="text-[#ffffff]">Item ${i}</p>`).join("\n");
  await writeFile(file, pageHtml(`<body class="w-[240px] h-[160px] bg-[#ffffff]">${items}</body>`));
  const args = ["--request-id", "many", "--render", "--all-themes"];
  const count = check([...args, "--limit", "0"]);
  assert.ok(count.render.issueCount > 1000);
  assert.equal(count.renderOk, true);
  const next = check([...args, "--limit", "3", "--offset", "3"]);
  assert.equal(next.renderReplayed, true);
  assert.equal(next.render.issues.length, 3);
  assert.equal(next.render.issueCount, count.render.issueCount);
  const path = join(await receiptPath(dir), "..", "last-render.json");
  const data = await readFile(path);
  assert.ok(data.length <= 256 * 1024);
  const [entry] = JSON.parse(data);
  await writeFile(path, JSON.stringify([{ ...entry, gzip: "broken" }]));
  const recovered = check([...args, "--limit", "0"]);
  assert.equal(recovered.renderReplayed, false);
  assert.equal(recovered.render.issueCount, count.render.issueCount);
  assert.equal(check([...args, "--limit", "0"]).renderReplayed, true);
  const full = check(["--request-id", "detailed", "--render", "--page", "Home", "--full"]);
  assert.ok(full.resultFile);
  assert.match(full.renderCacheNote, /reportPath/);
  assert.ok(full.render.reportPath);
  assert.equal(JSON.parse(await readFile(full.render.reportPath, "utf8")).issues.length, full.render.issueCount);
});

test("over-budget and external reports direct callers to complete results without evicting other entries", async t => {
  const { pkg } = await fixture(t);
  const render = { status: "valid", coverage: { complete: true }, issues: [] };
  const run = (key, extra) => renderWithReceipt(pkg, key, {}, async () => ({ ...render, ...extra }));
  assert.equal((await run("small")).renderReplayed, false);
  const large = await run("large", { issues: [{ description: "a".repeat(8 * 1024 * 1024) }] });
  assert.match(large.renderCacheNote, /cache limit.*--full/);
  const external = await run("external", { reportPath: "report.json" });
  assert.match(external.renderCacheNote, /reportPath/);
  assert.equal((await run("small")).renderReplayed, true);
});

test("complete renders explain when repeated calls will have to draw again", async t => {
  const { check, dir, pkg } = await fixture(t);
  check(["--request-id", "seed"]);
  await mkdir(join(await receiptPath(dir), "..", "last-render.json"));
  const args = ["--request-id", "busy", "--render", "--limit", "0"];
  const reply = check(args);
  assert.equal(reply.renderOk, true);
  assert.equal(reply.renderReplayed, false);
  assert.match(reply.renderCacheNote, /could not save.*render again/i);
  const text = spawnSync(process.execPath, [cli, "check", pkg, ...args], {
    encoding: "utf8", env: { ...process.env, HOME: dir, TMPDIR: dir, SMALLPEN_HISTORY_CACHE_DIR: join(dir, "A") },
  });
  assert.equal(text.status, 0);
  assert.ok(text.stdout.includes(reply.renderCacheNote));
});

test("an abbreviated partial rollback reports every missed path in its count on the first call", async t => {
  const { file, check, call } = await fixture(t);
  const items = Array.from({ length: 15 }, (_, i) => `<p data-name="Item ${i}" class="text-[#ffffff]">Text</p>`);
  await writeFile(file, pageHtml(`<body class="bg-[#ffffff]">${items.join("")}</body>`));
  check();
  await writeFile(file, bad("Keep"));
  const misses = Array.from({ length: 25 }, (_, i) => `pages/missing-preview-${i}.html`);
  const args = [...check([], 1).gate.revert.argv, "--file", "pages/Home.html", "--render", "--limit", "50",
    ...misses.flatMap(path => ["--file", path])];
  const first = call(args);
  assert.ok(first.resultFile);
  assert.equal(first.gate.revertedFileCount, 1);
  assert.equal(first.gate.unmatchedFileCount, misses.length);
  assert.equal(call(args).originalResult.unmatchedFileCount, misses.length);
});

test("render paging explains empty output for count-only and out-of-range requests", async t => {
  const { dir, pkg, check } = await fixture(t);
  const args = ["--request-id", "paging", "--render"];
  for (const [page, message] of [[["--limit", "0"], /count only/i], [["--offset", "99", "--limit", "2"], /offset 99.*past/i]]) {
    const result = check([...args, ...page]);
    assert.match(result.render.paginationNote, message);
    assert.equal(result.render.page.total, 1);
    const text = spawnSync(process.execPath, [cli, "check", pkg, ...args, ...page], {
      encoding: "utf8", env: { ...process.env, HOME: dir, TMPDIR: dir, SMALLPEN_HISTORY_CACHE_DIR: join(dir, "A") },
    });
    assert.equal(text.status, 0);
    assert.match(text.stdout, message);
  }
  const next = check([...args, "--limit", "1"]);
  assert.equal(next.renderReplayed, true);
  assert.equal(next.render.paginationNote, undefined);
});

test("an incomplete render is visible at the top level and is never reused", async t => {
  const { check } = await fixture(t);
  const args = ["--request-id", "short", "--render", "--target-timeout", "1"];
  const first = check(args);
  assert.equal(first.render.coverage.complete, false);
  assert.equal(first.renderOk, false);
  const retry = check(args);
  assert.equal(retry.replayed, true);
  assert.ok(!retry.renderReplayed);
  const recovered = check([...args.slice(0, -1), "30000"]);
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.writeState, "unchanged");
  assert.equal(recovered.renderOk, true);
  assert.equal(recovered.renderReplayed, false);
});

test("a zero limit never tells a caller to repeat the same offset", async t => {
  const { check, call, pkg } = await fixture(t);
  const report = check(["--render", "--limit", "0"]);
  assert.ok(report.render.page.total > 0);
  assert.equal(report.render.page.hasMore, false);
  const view = call(["view", pkg, "--page", "Home", "--as", "spec", "--limit", "0"]);
  assert.ok(view.page.total > 0);
  assert.equal(view.page.hasMore, false);
  assert.doesNotMatch(view.text, /--offset 0/);
});

test("the final revert step checks each target against the files that were inspected", async t => {
  const { readPackageFiles, revertFiles } = await import("@smallpen/local-package");
  const { file, pkg } = await fixture(t);
  await writeFile(file, bad("A"));
  const inspected = await readPackageFiles(pkg);
  await writeFile(file, bad("B"));
  const accepted = { text: new Map([["pages/Home.html", original]]), assets: new Map() };
  await assert.rejects(revertFiles(pkg, accepted, ["pages/Home.html"], inspected),
    { code: "stale_content" });
  assert.equal(await readFile(file, "utf8"), bad("B"));
});

test("a retry reports the original write even when its first response was lost", async t => {
  const { file, check, call } = await fixture(t);
  await writeFile(file, bad("A"));
  const args = check([], 1).gate.revert.argv;
  call(args);
  const retry = call(args);
  assert.equal(retry.changedFileCount, 0);
  assert.deepEqual(retry.originalResult, { writeState: "committed", changedFiles: ["pages/Home.html"], changedFileCount: 1, revertedFileCount: 1 });
});

test("a peer accepting another revision protects that revision before the next read", async t => {
  const { file, check, base } = await fixture(t);
  const peer = original.replace("First", "Peer save");
  await writeFile(file, peer);
  const b = check([], 0, "B");
  assert.notEqual(b.revision, base.revision);
  await writeFile(file, bad("Next"));
  const failed = check(["--revert"], 1);
  assert.equal(failed.error.code, "stale_baseline");
  assert.equal(failed.error.details.observedRevision, b.revision);
  assert.equal(failed.error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), bad("Next"));
  assert.equal(check(["--revert"], 0, "B").revision, b.revision);
  assert.equal(await readFile(file, "utf8"), peer);
});

test("the first passing check identifies baseline creation without claiming a file edit", async t => {
  const { base, check } = await fixture(t);
  assert.equal(base.baselineCreated, true);
  assert.equal(base.changedFileCount, 0);
  assert.equal(check().baselineCreated, undefined);
});

test("a passing check clears an earlier observation when the files are restored by hand", async t => {
  const { file, pkg, check, call, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Preview"));
  assert.notEqual(call(["view", pkg]).revision, base.revision);
  await writeFile(file, original);
  assert.equal(check().revision, base.revision);
  await writeFile(file, bad("Next"));
  assert.equal(check(["--revert"]).revision, base.revision);
});

test("reading the accepted files again warns without erasing the previous observation", async t => {
  const { dir, file, pkg, check, call, base } = await fixture(t);
  const diff = ["changes", pkg, "--since", base.revision];
  await writeFile(file, original.replace("First", "Preview"));
  const observed = call(diff);
  assert.notEqual(observed.revision, base.revision);
  const cache = join(dir, "A");
  const path = join(cache, (await readdir(cache, { recursive: true })).find(name => name.endsWith("observed.json")));
  const stamp = async () => {
    const { ino, mtimeNs } = await stat(path, { bigint: true });
    return { ino, mtimeNs, bytes: await readFile(path) };
  };
  const before = await stamp();
  await writeFile(file, original);
  const warningFor = args => call(args).warnings?.find(item => item.code === "baseline_confirmation_required");
  const warning = warningFor(diff);
  assert.ok(warning);
  assert.equal(warning.acceptedRevision, base.revision);
  assert.equal(warning.observedRevision, observed.revision);
  assert.match(warning.message, /check.*before.*edit/i);
  assert.deepEqual(warning.argv, ["check", pkg, "--if-content", base.revision, "--json"]);
  assert.deepEqual(warningFor(diff), warning);
  assert.deepEqual(warningFor(["view", pkg]), warning);
  assert.deepEqual(await stamp(), before);

  // A read can finish late. It cannot authorize a rollback or a later edit.
  await writeFile(file, bad("New edit"));
  assert.equal(check(["--revert"], 1).error.code, "stale_baseline");
  assert.equal(call(warning.argv, 1).error.code, "stale_content");
  assert.equal(await readFile(file, "utf8"), bad("New edit"));
  assert.deepEqual(await stamp(), before);
  await writeFile(file, original);
  assert.equal(call(warning.argv).revision, base.revision);
  assert.equal(warningFor(diff), undefined);
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("large change summaries keep the warning and guarded recovery command", async t => {
  const { pkg, call, file } = await fixture(t);
  const items = Array.from({ length: 130 }, (_, i) => `<p data-name="Line ${i}">Value ${i}</p>`).join("");
  await writeFile(file, pageHtml(`<body>${items}</body>`));
  const other = call(["view", pkg]).revision;
  await writeFile(file, original);
  const diff = call(["changes", pkg, "--since", other, "--full"]);
  assert.ok(diff.resultFile);
  assert.equal(diff.warningCount, 1);
  assert.equal(diff.warnings?.[0].code, "baseline_confirmation_required");
  assert.equal(call(diff.warnings[0].argv).writeState, "unchanged");
});

test("reading an older local baseline never clears protection for a peer's accepted version", async t => {
  const { file, pkg, call, check, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Peer"));
  const peer = check([], 0, "B");
  assert.equal(call(["view", pkg]).revision, peer.revision);
  await writeFile(file, original);
  const read = call(["changes", pkg, "--since", base.revision]);
  assert.equal(read.warnings?.[0].code, "baseline_confirmation_required");
  await writeFile(file, bad("New edit"));
  const { error } = check(["--revert"], 1);
  assert.equal(error.code, "stale_baseline");
  assert.equal(error.details.observedRevision, peer.revision);
  assert.equal(await readFile(file, "utf8"), bad("New edit"));
});

test("a large rejected check keeps a usable guarded retry and counts inline", async t => {
  const { file, check, call, base } = await fixture(t);
  await writeFile(file, pageHtml('<body>' + '<p style="color:red">Bad</p>'.repeat(150) + '</body>'));
  const brief = check(["--request-id", "long-check"], 1);
  assert.ok(brief.resultFile.path);
  assert.ok(brief.outputBytes <= 8192);
  assert.equal(brief.requestId, "long-check");
  assert.equal(brief.gate?.rejectedFileCount, 1);
  const full = JSON.parse(await readFile(brief.resultFile.path, "utf8"));
  assert.deepEqual(brief.gate.revert.argv, full.gate.revert.argv);
  assert.equal(call(brief.gate.revert.argv).revision, base.revision);
});

test("a stale revision error distinguishes the local baseline and a newer peer save", async t => {
  const { file, check, base } = await fixture(t);
  await writeFile(file, original.replace("First", "Other cache"));
  const peer = check([], 0, "B");
  await writeFile(file, bad("Next"));
  const { error } = check(["--revert", "--if-revision", peer.revision], 1);
  assert.equal(error.code, "stale_revision");
  assert.equal(error.details.acceptedRevision, base.revision);
  assert.equal(error.details.observedRevision, peer.revision);
  assert.equal(await readFile(file, "utf8"), bad("Next"));
});

test("JSON wrappers can append --json to a guarded rollback without duplicating a write", async t => {
  const { file, check, call } = await fixture(t);
  await writeFile(file, bad("Use a wrapper"));
  const argv = check([], 1).gate.revert.argv;
  assert.equal(call([...argv, "--json"]).gate.revertStatus, "reverted");
  assert.equal(call([...argv, "--json"]).replayed, true);
  assert.equal(call([...argv, "--request-id", "other"], 1).error.code, "duplicate_option");
});

test("an explicit count-only page wins over --full for render checks and issue views", async t => {
  const { check, call, pkg } = await fixture(t);
  for (const report of [
    check(["--render", "--full", "--limit", "0"]).render,
    check(["--render", "--all-themes", "--full", "--limit", "0"]).render,
    call(["view", pkg, "--page", "Home", "--as", "issues", "--full", "--limit", "0"]),
  ]) {
    assert.ok(report.issueCount > 0);
    assert.equal(report.page?.total, report.issueCount);
    assert.equal(report.page.hasMore, false);
    assert.deepEqual(report.issues, []);
  }
});

for (const revert of [false, true]) {
  test("a render failure preserves the original " + (revert ? "rollback" : "acceptance") + " on retry", async t => {
    const { check, file } = await fixture(t);
    const edit = original.replace("First", "Changed");
    await writeFile(file, revert ? bad("Invalid") : edit);
    const args = ["--request-id", "retry-render", "--render", "--page", "Missing", ...(revert ? ["--revert"] : [])];
    const first = check(args, 1).error;
    assert.equal(first.writeState, "committed");
    const retry = check(args, 1).error;
    assert.equal(retry.code, "unknown_page");
    assert.equal(retry.writeState, "unchanged");
    assert.equal(retry.details.acceptedRevision, first.details.acceptedRevision);
    assert.equal(retry.details.requestId, "retry-render");
    assert.equal(retry.details.replayed, true);
    assert.equal(retry.details.originalResult.writeState, "committed");
    assert.equal(retry.details.originalResult.revertedFileCount, Number(revert));
    assert.equal(await readFile(file, "utf8"), revert ? original : edit);
    const next = check(args.map(arg => arg === "retry-render" ? "another" : arg), 1).error;
    assert.equal(next.details.replayed, false);
    assert.equal(next.details.acceptedRevision, first.details.acceptedRevision);
  });
}

test("a full render explains that it retains all issues when a positive limit is supplied", async t => {
  const { check } = await fixture(t);
  const result = check(["--render", "--all-themes", "--full", "--limit", "1"]);
  assert.match(result.render.paginationNote, /--full.*--limit/);
});

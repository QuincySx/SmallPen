import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { applyOperationBatch, openPackage, readAccepted } from "@smallpen/local-package";
import { nodeOf, pageHtml, screenOf, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
function run(args, expected = 0) {
  const argv = args.includes("--json") ? args : [...args, "--json"];
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...argv], { encoding: "utf8" });
  assert.equal(status, expected, stdout || stderr);
  return JSON.parse(stdout);
}

async function directory(t) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-pagination-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

const tokens = ":root { --color-ink: #101010; --color-paper: #ffffff; }";

test("a completed view stops suggesting earlier formats and issue pages only move forward", async t => {
  const path = await writePackage(join(await directory(t), "View.smallpen"), {
    "tokens.css": tokens,
    "pages/Home.html": pageHtml('<body class="bg-[#ffffff]"><p class="text-[#ffffff] w-[40px] h-[10px]">Hidden word</p></body>'),
  });
  const args = ["view", path, "--page", "Home", "--as", "issues"];
  for (const options of [[], ["--full", "--stdout"]]) {
    const all = run([...args, ...options]);
    assert.ok(all.issueCount >= 2);
    assert.deepEqual(all.nextOperations ?? [], []);
  }
  const first = run([...args, "--limit", "1"]);
  const second = run(first.nextOperations[0].argv);
  assert.equal(second.as, "issues");
  assert.equal(second.page.offset, 1);
  assert.equal(second.page.limit, 1);
  assert.notEqual(second.issues[0].code, first.issues[0].code);
  const last = run([...args, "--limit", "1", "--offset", String(first.issueCount - 1)]);
  assert.deepEqual(last.nextOperations ?? [], []);
});

test("a Token picture leads to values and usage counts without suggesting the same picture", async t => {
  const path = await writePackage(join(await directory(t), "View.smallpen"), {
    "tokens.css": tokens,
  });
  const image = run(["view", path, "--token", "color-ink", "--as", "png"]);
  const values = run(image.nextOperations[0].argv);
  assert.equal(values.tokenCount, 1);
  const uses = run(values.nextOperations[0].argv);
  assert.equal(uses.items.length, 1);
  assert.equal(uses.items[0].token.path, "color-ink");
  assert.equal(uses.items[0].uses, 0);
  assert.deepEqual(uses.nextOperations ?? [], []);
});

test("a count-only schema page never points back to its own offset", () => {
  const result = run(["schema", "commands", "--offset", "1", "--limit", "0"]);
  assert.ok(result.page.total > 1);
  assert.deepEqual(result.commands, []);
  assert.equal(result.page.hasMore, false);
  assert.ok(!result.nextOperations.some(({ argv }) => argv[1] === "commands"));
});

test("token list reports the total without promising another count-only page", async (t) => {
  const path = await writePackage(join(await directory(t), "Design.smallpen"), { "tokens.css": tokens });
  const result = run(["token", "list", path, "--limit", "0"]);
  assert.deepEqual(result.items, []);
  assert.deepEqual(result.page, { total: 2, limit: 0, offset: 0, hasMore: false });
});

test("an unknown comparison revision reports the current revision in the error", async (t) => {
  const path = await writePackage(join(await directory(t), "Design.smallpen"), {});
  const { error } = run(["changes", path, "--since", "missing"], 1);
  assert.equal(error.code, "unknown_revision");
  assert.equal(error.details.currentRevision, (await openPackage(path)).revision);
});

async function editLabel(path, text) {
  const before = await openPackage(path);
  const screen = screenOf(before, "Home");
  const presentation = screen.presentations[0];
  await applyOperationBatch(path, {
    baseRevision: before.revision,
    batchId: `edit-${text}`,
    operations: [{
      type: "update-presentation-node",
      screenId: screen.id,
      presentationId: presentation.id,
      nodeId: nodeOf(presentation, "Label").id,
      changes: { text },
    }],
  });
}

test("history counts retained writes without returning a batch for a zero limit", async (t) => {
  const path = await writePackage(join(await directory(t), "Design.smallpen"), {
    "pages/Home.html": pageHtml('<body><p data-name="Label">Original</p></body>'),
  });
  await editLabel(path, "Saved");
  const result = run(["changes", path, "--limit", "0"]);
  assert.equal(result.historyWindow[0].retainedBatches, 1);
  assert.deepEqual(result.recent, []);
  assert.equal(result.mode, "history");
  assert.match(result.note, /direct file edits/i);
  assert.deepEqual(result.page, { total: 1, limit: 0, offset: 0, hasMore: false });
  assert.ok(!result.nextOperations?.length);
});

test("recent history can fetch the next batch without replaying the first", async (t) => {
  const path = await writePackage(join(await directory(t), "Design.smallpen"), {
    "pages/Home.html": pageHtml('<body><p data-name="Label">Original</p></body>'),
  });
  await editLabel(path, "First");
  await editLabel(path, "Second");
  const first = run(["changes", path, "--limit", "1"]);
  assert.deepEqual(first.page, { total: 2, limit: 1, offset: 0, hasMore: true });
  assert.match(first.note, /latest/i);
  const second = run(first.nextOperations[0].argv);
  assert.deepEqual(second.page, { total: 2, limit: 1, offset: 1, hasMore: false });
  assert.equal(second.recent.length, 1);
  assert.notEqual(second.recent[0].before, first.recent[0].before);
  assert.ok(!second.nextOperations?.length);
});

test("a direct file edit contributes to the net diff even without a history entry", async (t) => {
  const path = await writePackage(join(await directory(t), "Design.smallpen"), {});
  const before = await openPackage(path);
  await writeFile(join(path, "tokens.css"), tokens);
  const args = ["changes", path, "--since", before.revision, "--full"];
  const complete = run(args);
  assert.equal(complete.historyWindow[0].retainedBatches, 0);
  assert.equal(complete.changeCount, 2);
  assert.equal(complete.changes.length, 2);
  assert.equal(complete.mode, "diff");
  const count = run([...args, "--limit", "0"]);
  assert.equal(count.changeCount, 2);
  assert.deepEqual(count.changes, []);
  assert.deepEqual(count.page, { total: 2, limit: 0, offset: 0, hasMore: false });
  assert.ok(!count.nextOperations?.length);
  assert.doesNotMatch(count.text, /color-ink|color-paper|No design changes/);
  const limited = run([...args, "--limit", "1"]);
  assert.equal(limited.changeCount, 2);
  assert.deepEqual(limited.changes, complete.changes.slice(0, 1));
  assert.match(limited.note, /1 of 2/);
  assert.match(limited.note, /latest/i);
  const next = run(limited.nextOperations[0].argv);
  assert.equal(next.since, before.revision);
  assert.equal(next.changeCount, 2);
  assert.deepEqual(next.page, { total: 2, limit: 1, offset: 1, hasMore: false });
  assert.deepEqual(next.changes, complete.changes.slice(1));
  assert.ok(!next.nextOperations?.length);
  const current = run(["changes", path, "--since", complete.revision]);
  assert.equal(current.mode, "diff");
  assert.equal(current.changeCount, 0);
});

test("diff offsets beyond the last change keep the count and stop pagination", async (t) => {
  const path = await writePackage(join(await directory(t), "Design.smallpen"), {});
  const before = await openPackage(path);
  await writeFile(join(path, "tokens.css"), tokens);
  const result = run(["changes", path, "--since", before.revision, "--offset", "2", "--limit", "1", "--full"]);
  assert.deepEqual(result.page, { total: 2, limit: 1, offset: 2, hasMore: false });
  assert.equal(result.changeCount, 2);
  assert.deepEqual(result.changes, []);
  assert.doesNotMatch(result.text, /No design changes/);
  assert.ok(!result.nextOperations?.length);
});

test("retrying init reports the latest package revision without accepting edits", async (t) => {
  const path = join(await directory(t), "Design.smallpen");
  const created = run(["init", path]);
  await writeFile(join(path, "tokens.css"), tokens);
  const { error } = run(["init", path], 1);
  assert.equal(error.code, "package_already_exists");
  assert.equal(error.writeState, "not-applied");
  assert.equal(error.details.currentRevision, (await openPackage(path)).revision);
  assert.notEqual(error.details.currentRevision, created.packages.package.revision);
  assert.equal((await readAccepted(path)).revision, created.packages.package.revision);
  assert.equal(await readFile(join(path, "tokens.css"), "utf8"), tokens);
});

test("a workspace retry looks up only the package selected by its name", async (t) => {
  const root = join(await directory(t), "Project");
  const args = ["init", root, "--name", "Design Team"];
  const created = run(args);
  await writePackage(join(root, "another.smallpen"), {});
  const { error } = run(args, 1);
  assert.equal(error.code, "workspace_already_exists");
  assert.equal(error.details.currentRevision, created.packages.package.revision);
  const missing = run(["init", root, "--name", "Other"], 1);
  assert.equal(missing.error.code, "workspace_already_exists");
  assert.deepEqual(missing.error.details, { workspacePath: root });
});

test("retrying init on a package alias cannot expose the linked revision", async (t) => {
  const root = await directory(t);
  const path = await writePackage(join(root, "Existing.smallpen"), {});
  const alias = join(root, "Alias.smallpen");
  await symlink(path, alias, "junction");
  const { error } = run(["init", alias], 1);
  assert.equal(error.code, "package_already_exists");
  assert.deepEqual(error.details, { packagePath: alias });
});

test("a workspace alias cannot expose a package in the linked directory", async (t) => {
  const root = await directory(t);
  const workspace = join(root, "Existing");
  await writePackage(join(workspace, "team.smallpen"), {});
  const alias = join(root, "Alias");
  await symlink(workspace, alias, "junction");
  const { error } = run(["init", alias, "--name", "Team"], 1);
  assert.equal(error.code, "workspace_already_exists");
  assert.deepEqual(error.details, { workspacePath: alias });
});

test("a refused init leaves interrupted writes for the package owner to recover", async (t) => {
  const root = await directory(t);
  const path = await writePackage(join(root, "Design.smallpen"), {});
  const journal = join(root, ".Design.smallpen.commit.json");
  await writeFile(journal, "incomplete");
  const { error } = run(["init", path], 1);
  assert.equal(error.code, "package_already_exists");
  assert.deepEqual(error.details, { packagePath: path });
  assert.equal(await readFile(journal, "utf8"), "incomplete");
});

test("a malformed existing package keeps the init error without file diagnostics", async (t) => {
  const path = await writePackage(join(await directory(t), "Broken.smallpen"), {
    "pages/Private.html": "<script>invalid</script>",
  });
  const { error } = run(["init", path], 1);
  assert.equal(error.code, "package_already_exists");
  assert.deepEqual(error.details, { packagePath: path });
  assert.doesNotMatch(error.message, /Private|script/);
});

test("a warm process remembers a viewed revision in each caller's history cache", async t => {
  const { openRevisionSnapshot } = await import("@smallpen/local-package");
  const dir = await directory(t);
  const pkg = await writePackage(join(dir, "Test.smallpen"), { "tokens.css": tokens });
  const previous = process.env.SMALLPEN_HISTORY_CACHE_DIR;
  try {
    process.env.SMALLPEN_HISTORY_CACHE_DIR = join(dir, "A");
    const first = await openPackage(pkg);
    process.env.SMALLPEN_HISTORY_CACHE_DIR = join(dir, "B");
    const second = await openPackage(pkg);
    assert.equal(first.revision, second.revision);
    await writeFile(join(pkg, "tokens.css"), tokens.replace("#101010", "#212121"));
    const current = await openPackage(pkg);
    const baseline = await openRevisionSnapshot(current, second.revision);
    assert.equal(baseline?.revision, first.revision);
  } finally {
    if (previous === undefined) delete process.env.SMALLPEN_HISTORY_CACHE_DIR;
    else process.env.SMALLPEN_HISTORY_CACHE_DIR = previous;
  }
});

test("full Token definitions do not advertise another page after returning every row", async t => {
  const css = ":root {" + Array.from({ length: 25 }, (_, i) => "--spacing-s" + i + ": " + i + "px;").join("\n") + "}";
  const path = await writePackage(join(await directory(t), "Test.smallpen"), { "tokens.css": css });
  const args = ["token", "list", path, "--definitions", "--full"];
  const full = run(args);
  assert.equal(full.items.length, 25);
  assert.equal(full.page.hasMore, false);
  assert.equal(full.page.limit, 25);
  const part = run([...args, "--limit", "5"]);
  assert.equal(part.items.length, 5);
  assert.equal(part.page.hasMore, true);
});

test("a warm process does not reuse another history cache's identity map", async t => {
  const { copyLegacyFixture, onlyScreen } = await import("./helpers/named.mjs");
  const dir = await directory(t);
  const previous = process.env.SMALLPEN_HISTORY_CACHE_DIR;
  try {
    process.env.SMALLPEN_HISTORY_CACHE_DIR = join(dir, "A");
    const pkg = await copyLegacyFixture("roundtrip", join(dir, "Test.smallpen"));
    const first = await openPackage(pkg);
    process.env.SMALLPEN_HISTORY_CACHE_DIR = join(dir, "B");
    const second = await openPackage(pkg);
    assert.equal(first.revision, second.revision);
    assert.notEqual(onlyScreen(first).id, onlyScreen(second).id);
    process.env.SMALLPEN_HISTORY_CACHE_DIR = join(dir, "A");
    assert.equal(onlyScreen(await openPackage(pkg)).id, onlyScreen(first).id);
  } finally {
    if (previous === undefined) delete process.env.SMALLPEN_HISTORY_CACHE_DIR;
    else process.env.SMALLPEN_HISTORY_CACHE_DIR = previous;
  }
});

test("rereading an expired snapshot makes that revision usable for the next diff", async t => {
  const { utimes } = await import("node:fs/promises");
  const { packageCacheDirectory } = await import("../packages/local-package/src/html-store.mjs");
  const path = await writePackage(join(await directory(t), "Test.smallpen"), { "tokens.css": tokens });
  const first = await openPackage(path);
  const snapshot = join(await packageCacheDirectory(path, first.manifest.packageId), "revisions", first.revision + ".gz");
  await utimes(snapshot, 1, 1);
  assert.equal(run(["view", path]).revision, first.revision);
  await writeFile(join(path, "tokens.css"), tokens.replace("#101010", "#212121"));
  assert.equal(run(["changes", path, "--since", first.revision]).changeCount, 1);
});

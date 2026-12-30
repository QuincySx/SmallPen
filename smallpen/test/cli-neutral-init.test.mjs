import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { openPackage, openWorkspace } from "@smallpen/local-package";

const cli = new URL("../apps/cli/bin/smallpen.mjs", import.meta.url).pathname;
async function run(args, code = 0, env = process.env) {
  let result;
  try {
    result = {
      code: 0,
      ...(await promisify(execFile)(process.execPath, [
        cli,
        ...args,
        "--json",
      ], { env })),
    };
  } catch (error) {
    result = error;
  }
  if (code !== null) assert.equal(result.code, code, result.stdout || result.stderr);
  return JSON.parse(result.stdout);
}

test("an AI can discover and create a blank package without a business brief or Skill", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "smallpen-neutral-init-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = await run(["help"]);
  assert.ok(root.commands.some(({ command }) => command === "init"));
  const help = await run(["help", "init"]);
  const schema = await run(
    help.nextOperations[0].argv.filter((arg) => arg !== "--json"),
  );
  assert.ok(schema.parameters.name);
  assert.equal(schema.command, "init");
  // No interactive brief: question-by-question answers and state files are gone.
  for (const key of ["answer", "state"])
    assert.equal(schema.parameters[key], undefined);
  // A complete legacy brief may still be imported, but nothing requires one.
  assert.equal(schema.parameters.answers?.required ?? false, false);
  if (schema.parameters.answers)
    assert.match(schema.parameters.answers.description, /compatibility/i);
  assert.equal(schema.parameters.confirm?.required ?? false, false);
  assert.ok(
    Object.values(schema.parameters).every(({ required }) => !required),
  );
  const path = join(parent, "素材.smallpen");
  const result = await run(["init", path, "--name", "素材画板"]);
  const snapshot = await openPackage(result.packagePath);
  assert.equal(snapshot.manifest.name, "素材画板");
  assert.equal(snapshot.domain.tokens.size, 0);
  assert.equal(snapshot.domain.componentSets.size, 0);
  assert.equal(snapshot.manifest.entries.screens.length, 0, "the first page is a file the agent writes");
  assert.equal(result.nextQuestion, undefined);
  assert.equal(result.statePath, undefined);
  // Nothing is left beside the package: the write lock goes when released.
  assert.deepEqual((await readdir(parent)).sort(), ["素材.smallpen"]);
  // A blank tokens.css declares no theme groups.
  const themes = await run(["token", "list", path]);
  assert.deepEqual(themes.themes, []);
  const before = await readFile(join(path, "index.html"), "utf8");
  const duplicate = await run(["init", path], 1);
  assert.equal(duplicate.error.code, "package_already_exists");
  assert.equal(await readFile(join(path, "index.html"), "utf8"), before);
});

test("a mixed-case package extension works for creation, reads, locks and retries", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sp-init-case-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "Design.SmallPen");
  const created = await run(["init", path]);
  assert.equal(created.packagePath, path);
  assert.equal((await run(["view", path])).revision, created.revision);
  const args = ["check", path, "--request-id", "first"];
  assert.equal((await run(args)).writeState, "unchanged");
  assert.equal((await run(args)).replayed, true);
  assert.equal((await run(["init", path], 1)).error.code, "package_already_exists");
  assert.equal((await run(["changes", path, "--since", created.revision])).changeCount, 0);
});

test("a blank workspace has no starter business content and rejects legacy --layout", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "smallpen-neutral-workspace-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const result = await run(["init", join(parent, "single")]);
  const workspace = await openWorkspace(result.packagePath);
  assert.equal(workspace.product.domain.tokens.size, 0);
  assert.equal(workspace.product.domain.componentSets.size, 0);
  assert.equal(workspace.product.manifest.entries.screens.length, 0);
  const refused = await run(["init", join(parent, "pair"), "--layout", "foundation-product"], 1);
  assert.equal(refused.error.code, "unknown_option");
});

test("init names the created package in a check to run after editing", async t => {
  const parent = await mkdtemp(join(tmpdir(), "smallpen-init-follow-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const workspace = join(parent, "Team's $workspace");
  const result = await run(["init", workspace, "--name", "Design Team"]);
  const pkg = join(workspace, "design-team.smallpen");
  assert.match(result.next, /Write Tokens in tokens\.css.*then run smallpen check/);
  assert.match(result.next, /smallpen help rules format/);
  const next = result.nextOperations?.[0];
  assert.equal(next?.operation, "smallpen.check");
  assert.match(next.note, /after edit/i);
  assert.deepEqual(next.argv, ["check", pkg, "--json"]);
  const quoted = process.platform === "win32" ? "Team''s $workspace" : "Team'\\''s $workspace";
  assert.ok(result.next.endsWith("smallpen check '" + join(parent, quoted, "design-team.smallpen") + "' --json"));

  await writeFile(join(pkg, "tokens.css"), ":root { --color-ink: #202020; }\n");
  const check = async () => JSON.parse((await promisify(execFile)(process.execPath, [cli, ...next.argv])).stdout);
  const first = await check();
  assert.equal(first.writeState, "committed");
  assert.notEqual(first.revision, result.revision);
  const retry = await check();
  assert.equal(retry.writeState, "unchanged");
  assert.equal(retry.revision, first.revision);
});

test("invalid creation inputs leave no workspace or question state", async (t) => {
  const parent = await mkdtemp(join(tmpdir(), "smallpen-neutral-invalid-"));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const path = join(parent, "invalid.smallpen");
  const invalid = await run(["init", path, "--name", "x".repeat(256)], 1);
  assert.equal(invalid.error.writeState, "not-applied");
  await run(
    ["init", path, "--state", join(parent, "state.json")],
    1,
  );
  assert.deepEqual(await readdir(parent), []);
});

test("init reports the published path and a recovery command if recording the baseline fails", async t => {
  const root = await mkdtemp(join(tmpdir(), "smallpen-init-cache-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cache = join(root, "blocked");
  await writeFile(cache, "busy");
  const path = join(root, "My Project");
  const args = ["init", path, "--name", "Design Team"];
  const { error } = await run(args, 1, { ...process.env, SMALLPEN_HISTORY_CACHE_DIR: cache });
  assert.equal(error.code, "check_cache_unavailable");
  assert.equal(error.writeState, "committed");
  const pkg = join(path, "design-team.smallpen");
  assert.equal(error.details.packagePath, pkg);
  assert.match(error.message, /already created/i);
  const next = error.details.nextOperations[0].argv;
  assert.deepEqual(next, ["check", pkg, "--json"]);
  const checked = await run(next.slice(0, -1));
  assert.equal(checked.baselineCreated, true);
  const retry = await run(args, 1);
  assert.equal(retry.error.details.currentRevision, checked.revision);
  assert.equal(retry.error.details.packagePath, pkg);
});

test("racing creators return the same refusal and revision as a later retry", async t => {
  const root = await mkdtemp(join(tmpdir(), "smallpen-init-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const target of ["Team", "Team.smallpen"]) {
    const args = ["init", join(root, target), "--name", "Brand"];
    const attempts = await Promise.all(Array.from({ length: 5 }, () => run(args, null)));
    const created = attempts.filter(reply => reply.writeState === "committed");
    assert.equal(created.length, 1);
    const retry = await run(args, 1);
    assert.equal(retry.error.details.currentRevision, created[0].revision);
    for (const rejected of attempts.filter(reply => reply.error)) assert.deepEqual(rejected, retry);
  }
});

test("init rejects nested packages before creating parents, including through a linked folder", async t => {
  const root = await mkdtemp(join(tmpdir(), "smallpen-init-nested-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "Outer.smallpen");
  const outer = await run(["init", pkg]);
  const alias = join(root, "alias");
  await symlink(pkg, alias, "junction");
  for (const target of [join(pkg, "Inner.smallpen"), join(alias, "folder", "Workspace")]) {
    const { error } = await run(["init", target], 1);
    assert.equal(error.code, "init_inside_package");
    assert.equal(error.writeState, "not-applied");
  }
  assert.equal((await openPackage(pkg)).revision, outer.revision);
  assert.deepEqual((await readdir(pkg)).sort(), ["index.html", "tokens.css"]);
});

test("a package filename must leave room for save metadata, but a long display name is allowed", async t => {
  const root = await mkdtemp(join(tmpdir(), "smallpen-init-length-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const name = "a".repeat(246);
  const { error } = await run(["init", join(root, "Project"), "--name", name], 1);
  assert.equal(error.code, "invalid_package_path");
  assert.equal(error.writeState, "not-applied");
  assert.match(error.message, /shorter.*\.smallpen/i);
  assert.deepEqual(await readdir(root), []);
  const direct = await run(["init", join(root, "short.smallpen"), "--name", name]);
  assert.equal(direct.packages.package.name, name);
});

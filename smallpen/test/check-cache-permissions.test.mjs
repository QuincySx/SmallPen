import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const permissions = { skip: process.platform === "win32" || process.getuid?.() === 0 };
const page = text => pageHtml(`<body><p>${text}</p></body>`);
const invalid = pageHtml('<body><p style="color:red">Unaccepted</p></body>');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "sp-cache-permissions-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = await writePackage(join(dir, "design.smallpen"), { "pages/Home.html": page("Original") });
  const history = join(dir, "history");
  function run(args = [], status = 0) {
    const reply = spawnSync(process.execPath, [cli, "check", root, ...args, "--json"], {
      encoding: "utf8", timeout: 10000,
      env: { ...process.env, TMPDIR: dir, HOME: dir, SMALLPEN_HISTORY_CACHE_DIR: history },
    });
    assert.equal(reply.status, status, reply.stdout + reply.stderr);
    return JSON.parse(reply.stdout);
  }
  const base = run(["--request-id", "seed"]);
  const checks = join(history, (await readdir(history, { recursive: true })).find(path => path.endsWith("checks.json")));
  const accepted = join(dirname(checks), "accepted.gz");
  const file = join(root, "pages/Home.html");
  const snapshot = () => Promise.all([file, checks, accepted].map(async path => {
    const { ino, mtimeMs } = await stat(path);
    return { ino, mtimeMs, bytes: await readFile(path) };
  }));
  const marker = join(dir, `smallpen-accepted-${process.getuid?.()}`, basename(dirname(dirname(checks))));
  return { run, file, checks, accepted, base, root, snapshot, marker };
}

for (const name of ["accepted", "checks", "marker"]) {
  test(`a read-only ${name} record blocks a new request before acceptance but permits replay`, permissions, async t => {
    const state = await fixture(t);
    const { file, run, checks, accepted, base, snapshot } = state;
    const args = ["--if-revision", base.revision, "--request-id", "update"];
    await chmod(state[name], 0o444);
    try {
      assert.equal(run().revision, base.revision);
      assert.equal(run(["--request-id", "seed"]).replayed, true);
      await writeFile(file, page("New"));
      const before = await snapshot();
      const { error } = run(args, 1);
      assert.equal(error.code, "check_cache_unavailable");
      assert.equal(error.writeState, "not-applied");
      assert.deepEqual(await snapshot(), before);
    } finally {
      await chmod(state[name], 0o600);
    }
    for (const path of [checks, accepted]) await chmod(path, 0o660);
    assert.equal(run(args).writeState, "committed");
    for (const path of [checks, accepted]) assert.equal((await stat(path)).mode & 0o777, 0o660);
    assert.equal(run(args).replayed, true);
  });
}

for (const name of ["accepted", "checks"]) {
  test(`a read-only ${name} stops a mixed rollback before restoring any source files`, permissions, async t => {
    const state = await fixture(t);
    const { file, root, run, checks, snapshot } = state;
    const args = ["--revert", "--request-id", "mixed"];
    await writeFile(file, invalid);
    await writeFile(join(root, "pages/Another.html"), page("Keep"));
    await chmod(state[name], 0o444);
    try {
      const before = await snapshot();
      const { error } = run(args, 1);
      assert.equal(error.code, "check_cache_unavailable");
      assert.equal(error.writeState, "not-applied");
      assert.deepEqual(await snapshot(), before);
    } finally {
      await chmod(state[name], 0o660);
    }
    assert.equal(run(args).gate.revertStatus, "reverted");
    assert.equal(await readFile(file, "utf8"), page("Original"));
    assert.equal((await stat(state[name])).mode & 0o777, 0o660);
    await chmod(checks, 0o444);
    try {
      const after = await snapshot();
      assert.equal(run(args).replayed, true);
      assert.deepEqual(await snapshot(), after);
    } finally {
      await chmod(checks, 0o600);
    }
  });
}

for (const mode of ["guarded", "bare"]) {
  test(`a check after a ${mode} rollback leaves a settled read-only receipt alone`, permissions, async t => {
    const { file, checks, run, snapshot } = await fixture(t);
    await writeFile(file, invalid);
    const args = mode === "guarded" ? run([], 1).gate.revert.argv.slice(2) : ["--revert"];
    assert.equal(run(args).gate.revertStatus, "reverted");
    await chmod(checks, 0o444);
    try {
      const before = await snapshot();
      assert.equal(run().writeState, "unchanged");
      assert.equal(run(args).gate.revertStatus, "unchanged");
      assert.deepEqual(await snapshot(), before);
    } finally {
      await chmod(checks, 0o600);
    }
    await writeFile(file, invalid);
    assert.equal(run(["--revert"], 1).error.code, "stale_content");
    assert.equal(await readFile(file, "utf8"), invalid);
    assert.equal(run(run([], 1).gate.revert.argv.slice(2)).gate.revertStatus, "reverted");
  });
}

test("a read-only shared rollback marker stops before the receipt is reserved", permissions, async t => {
  const { file, run, marker, snapshot } = await fixture(t);
  await writeFile(file, invalid);
  const initial = run([], 1).gate.revert.argv.slice(2);
  assert.equal(run(initial).gate.revertStatus, "reverted");
  const generation = join(marker + ".reverts", "generation.json");
  const previous = await readFile(generation, "utf8");
  await writeFile(file, invalid);
  const next = run([], 1).gate.revert.argv.slice(2);
  const before = await snapshot();
  await chmod(generation, 0o444);
  try {
    const { error } = run(next, 1);
    assert.equal(error.code, "check_cache_unavailable");
    assert.equal(error.writeState, "not-applied");
    assert.deepEqual(await snapshot(), before);
    assert.equal(await readFile(generation, "utf8"), previous);
  } finally {
    await chmod(generation, 0o600);
  }
  assert.equal(run(next).gate.revertStatus, "reverted");
  const current = await stat(generation);
  assert.notEqual(await readFile(generation, "utf8"), previous);
  assert.equal(run(next).replayed, true);
  assert.equal((await stat(generation)).ino, current.ino);
});

test("an unchanged read-only baseline is enough for a pure rollback", permissions, async t => {
  const { file, run, accepted } = await fixture(t);
  await writeFile(file, invalid);
  await chmod(accepted, 0o444);
  try {
    const before = await stat(accepted);
    const args = run([], 1).gate.revert.argv.slice(2);
    assert.equal(run(args).gate.revertStatus, "reverted");
    assert.equal((await stat(accepted)).ino, before.ino);
  } finally {
    await chmod(accepted, 0o600);
  }
});

test("a blocked asset cache stops a mixed rollback before reserving its ID", async t => {
  const { file, root, run, checks, snapshot } = await fixture(t);
  const blocked = join(dirname(checks), "blobs");
  await mkdir(join(root, "assets"), { recursive: true });
  await writeFile(join(root, "assets/note.txt"), "accepted asset");
  await writeFile(file, invalid);
  await writeFile(blocked, "existing file");
  const before = await snapshot();
  const args = ["--revert", "--request-id", "with-asset"];
  const { error } = run(args, 1);
  assert.equal(error.code, "check_cache_unavailable");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(await snapshot(), before);
  assert.equal(await readFile(blocked, "utf8"), "existing file");
  await rm(blocked);
  assert.equal(run(args).gate.revertStatus, "reverted");
});

test("a legacy receipt can replay its original arguments without a writable metadata upgrade", permissions, async t => {
  const { run, checks, snapshot } = await fixture(t);
  const record = JSON.parse(await readFile(checks, "utf8"));
  delete record.receipts[0].operationSignature;
  await writeFile(checks, JSON.stringify(record));
  await chmod(checks, 0o444);
  try {
    const before = await snapshot();
    assert.equal(run(["--request-id", "seed"]).replayed, true);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await chmod(checks, 0o600);
  }
});

test("non-regular cache records cannot block a check or be replaced by a write", {
  skip: process.platform === "win32",
}, async t => {
  const { run, checks, accepted } = await fixture(t);
  for (const path of [checks, accepted, join(dirname(checks), "observed.json")]) {
    const saved = path + ".saved";
    if (path === checks || path === accepted) await rename(path, saved);
    await mkdir(path);
    assert.equal(run([], 1).error.code, "check_cache_unavailable");
    await rm(path, { recursive: true });
    assert.equal(spawnSync("mkfifo", [path]).status, 0);
    assert.equal(run([], 1).error.code, "check_cache_unavailable");
    assert.equal((await stat(path)).isFIFO(), true);
    await rm(path);
    if (path === checks || path === accepted) await rename(saved, path);
  }
});

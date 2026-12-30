// check as the gate for an agent's direct file edits: what passes is
// accepted, files with errors are rejected, --revert puts them back.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import test from "node:test";

import { applyOperationBatch, openPackage, readAccepted, readPackageFiles, revertFiles, withPackageWriteLock } from "@smallpen/local-package";
import { applyOperationBatchLocked } from "../packages/local-package/src/local-package/batch-apply.mjs";
import { pageHtml, seedLegacyIds } from "./helpers/named.mjs";

const cli = new URL("../apps/cli/bin/smallpen.mjs", import.meta.url).pathname;
const fixture = new URL("fixtures/roundtrip.smallpen", import.meta.url).pathname;

async function check(path, ...extra) {
  try {
    const { stdout } = await promisify(execFile)(process.execPath, [cli, "check", path, ...extra, "--json"]);
    return { code: 0, ...JSON.parse(stdout) };
  } catch (error) {
    return { code: error.code, ...JSON.parse(error.stdout) };
  }
}

async function copy(context) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-gate-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, "gate.smallpen");
  await cp(fixture, path, { recursive: true });
  await seedLegacyIds(path, "roundtrip");
  await writeFile(join(path, "tokens.css"), ":root {\n  --color-brand: #7c3aed;\n}\n");
  const page = join(path, "pages", "Round Trip.html");
  await writeFile(page, (await readFile(page, "utf8")).replace("bg-[#7c3aed]", "bg-brand"));
  await writeFile(
    join(path, "pages", "Second.html"),
    pageHtml('<body class="bg-brand">\n  <p data-name="Title" class="left-[0px] top-[0px]">Second</p>\n</body>', { title: "Second" }),
  );
  return { root, path, page };
}

const read = (path, file) => readFile(join(path, file), "utf8");

async function rollbackFixture(context) {
  const { path, page } = await copy(context);
  const files = ["tokens.css", "pages/Round Trip.html"];
  const accepted = { text: new Map(), assets: new Map() };
  for (const file of files) {
    accepted.text.set(file, await read(path, file));
    await writeFile(join(path, file), "edited");
  }
  return { path, page, files, accepted };
}

test("rollback checks all files and directories before reserving a write", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async context => {
  const { path, page, files, accepted } = await rollbackFixture(context);
  const directory = join(path, "pages");
  let reservations = 0;
  for (const [target, deleted] of [[page, false], [directory, false], [directory, true]]) {
    if (deleted) await rm(page);
    const inspected = await readPackageFiles(path);
    const mode = (await stat(target)).mode & 0o777;
    try {
      await chmod(target, target === page ? 0o444 : 0o555);
      await assert.rejects(revertFiles(path, accepted, files, inspected, async () => { reservations++; }),
        { code: "package_not_writable", details: { path: files[1], reverted: [] } });
      assert.equal(reservations, 0);
      assert.equal(await read(path, files[0]), "edited");
    } finally {
      await chmod(target, mode);
    }
  }
});

test("rollback checks the nearest existing directory before recreating a deleted folder", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async context => {
  const { path, accepted } = await rollbackFixture(context);
  const file = "pages/Deleted/Page.html";
  accepted.text.set(file, "original");
  const inspected = await readPackageFiles(path);
  const pages = join(path, "pages");
  const mode = (await stat(pages)).mode & 0o777;
  try {
    await chmod(pages, 0o555);
    await assert.rejects(revertFiles(path, accepted, [file], inspected),
      { code: "package_not_writable", details: { path: file, reverted: [] } });
  } finally {
    await chmod(pages, mode);
  }
  await revertFiles(path, accepted, [file], inspected);
  assert.equal(await read(path, file), "original");
});

test("rollback waits for the reservation and preserves writable file permissions", {
  skip: process.platform === "win32",
}, async context => {
  const { path, page, files, accepted } = await rollbackFixture(context);
  const inspected = await readPackageFiles(path);
  await chmod(page, 0o660);
  const error = new Error("Cannot record the request");
  await assert.rejects(revertFiles(path, accepted, files, inspected, async () => { throw error; }), caught => caught === error);
  for (const file of files) assert.equal(await read(path, file), "edited");
  let count = 0;
  await revertFiles(path, accepted, files, inspected, async () => {
    for (const file of files) assert.equal(await read(path, file), "edited");
    count++;
  });
  assert.equal(count, 1);
  assert.equal((await stat(page)).mode & 0o777, 0o660);
  for (const file of files) assert.equal(await read(path, file), accepted.text.get(file));
});

test("rollback rejects a non-regular target without replacing earlier files", {
  skip: process.platform === "win32",
}, async context => {
  const { path, page, files, accepted } = await rollbackFixture(context);
  await rm(page);
  await symlink(join(path, files[0]), page);
  await assert.rejects(revertFiles(path, accepted, files),
    { code: "package_not_writable", details: { path: files[1], reverted: [] } });
  assert.equal(await read(path, files[0]), "edited");
});

test("rollback reports the already restored paths when another edit arrives during the write", async context => {
  const { path, page, files, accepted } = await rollbackFixture(context);
  const inspected = await readPackageFiles(path);
  await assert.rejects(revertFiles(path, accepted, files, inspected, () => writeFile(page, "another edit")),
    { code: "stale_content", details: { path: files[1], reverted: [{ path: files[0], action: "restored" }] } });
  assert.equal(await read(path, files[0]), accepted.text.get(files[0]));
  assert.equal(await readFile(page, "utf8"), "another edit");
});

test("a rollback preserves an identical replacement created during reservation", async context => {
  const { path, page, files, accepted } = await rollbackFixture(context);
  const inspected = await readPackageFiles(path);
  const replacement = join(path, "replacement");
  await writeFile(replacement, "edited");
  const identity = await stat(replacement, { bigint: true });
  await assert.rejects(revertFiles(path, accepted, files, inspected, () => rename(replacement, page)),
    { code: "stale_content", details: { path: files[1], reverted: [{ path: files[0], action: "restored" }] } });
  assert.equal(await read(path, files[0]), accepted.text.get(files[0]));
  assert.equal(await readFile(page, "utf8"), "edited");
  assert.equal((await stat(page, { bigint: true })).ino, identity.ino);
});

test("restoring deleted siblings does not invalidate the next file in their directory", async context => {
  const { path, accepted } = await rollbackFixture(context);
  const files = ["pages/Deleted/A.html", "pages/Deleted/B.html"];
  for (const file of files) accepted.text.set(file, file);
  const restored = await revertFiles(path, accepted, files, await readPackageFiles(path));
  assert.deepEqual(restored, files.map(path => ({ path, action: "restored" })));
  for (const file of files) assert.equal(await read(path, file), file);
});

test("a passing check accepts the files; a later check accepts good edits and rejects broken ones", async (context) => {
  const { path } = await copy(context);
  const first = await check(path);
  assert.equal(first.ok, true);

  // An agent edits three files at once: one good, one broken, one new and broken.
  const second = await read(path, "pages/Second.html");
  await writeFile(join(path, "pages", "Second.html"), second.replace(">Second<", ">Second, edited<"));
  const roundTrip = await read(path, "pages/Round Trip.html");
  await writeFile(join(path, "pages", "Round Trip.html"), roundTrip.replace("bg-brand", "bg-missing"));
  await writeFile(join(path, "pages", "Broken.html"), "<!doctype html>\n<html>\n<body><div\n</html>\n");

  const gated = await check(path);
  assert.equal(gated.code, 1);
  assert.deepEqual(gated.gate.accepted, ["pages/Second.html"]);
  assert.deepEqual(
    gated.gate.rejected.map(({ path: file, change }) => [file, change]).sort(),
    [["pages/Broken.html", "added"], ["pages/Round Trip.html", "modified"]],
  );
  assert.deepEqual(gated.gate.revert.argv.slice(-1), ["--revert"]);
  // Nothing is reverted until asked.
  assert.match(await read(path, "pages/Round Trip.html"), /bg-missing/);

  const reverted = await check(path, "--revert");
  assert.equal(reverted.ok, true);
  assert.deepEqual(
    reverted.gate.reverted.map(({ path: file, action }) => [file, action]).sort(),
    [["pages/Broken.html", "removed"], ["pages/Round Trip.html", "restored"]],
  );
  assert.equal(await read(path, "pages/Round Trip.html"), roundTrip);
  assert.match(await read(path, "pages/Second.html"), /Second, edited/, "the good edit stays");
  assert.ok(!(await readdir(join(path, "pages"))).includes("Broken.html"));
});

test("an error in an unchanged file is pinned on the shared file whose edit caused it", async (context) => {
  const { path } = await copy(context);
  assert.equal((await check(path)).ok, true);
  // The agent removes a Token two pages use, and fixes a page title.
  await writeFile(join(path, "tokens.css"), ":root {\n}\n");
  const second = await read(path, "pages/Second.html");
  await writeFile(join(path, "pages", "Second.html"), second.replace(">Second<", ">Second page<"));

  const gated = await check(path);
  assert.deepEqual(gated.gate.rejected.map(({ path: file }) => file), ["tokens.css"]);
  assert.deepEqual(gated.gate.rejected[0].breaks.sort(), ["pages/Round Trip.html", "pages/Second.html"]);
  assert.deepEqual(gated.gate.accepted, ["pages/Second.html"]);

  const reverted = await check(path, "--revert");
  assert.equal(reverted.ok, true);
  assert.match(await read(path, "tokens.css"), /--color-brand: #7c3aed;/);
  assert.match(await read(path, "pages/Second.html"), /Second page/);
});

test("revert preserves all valid pages when the error sorts after a large batch of edits", async (context) => {
  const { path } = await copy(context);
  await check(path);
  const good = await read(path, "pages/Second.html");
  const pages = Array.from({ length: 24 }, (_, i) => `pages/A${String(i).padStart(2, "0")}.html`);
  for (const page of pages) await writeFile(join(path, page), good);
  await writeFile(join(path, "pages/Z.html"), "<html><body><div");

  const result = await check(path, "--revert");
  assert.equal(result.ok, true);
  assert.deepEqual(result.gate.reverted, [{ path: "pages/Z.html", action: "removed" }]);
  for (const page of pages) assert.equal(await read(path, page), good);
});

test("revert leaves competing component definitions on disk for the author to resolve", async (context) => {
  const { path } = await copy(context);
  await check(path);
  const definition = '<sp-component name="Tag"><div class="w-[40px] h-[20px]"></div></sp-component>';
  await mkdir(join(path, "components"), { recursive: true });
  const paths = ["components/First.html", "components/Second.html"];
  for (const file of paths) await writeFile(join(path, file), definition);

  const result = await check(path, "--revert");
  assert.equal(result.code, 1);
  assert.deepEqual(result.gate.unresolved, paths);
  assert.equal(result.acceptedRevision, undefined);
  for (const file of paths) assert.equal(await read(path, file), definition);
});

test("--file reverts only the named files, so agents working in parallel keep theirs", async (context) => {
  const { path } = await copy(context);
  assert.equal((await check(path)).ok, true);
  const roundTrip = await read(path, "pages/Round Trip.html");
  await writeFile(join(path, "pages", "Round Trip.html"), roundTrip.replace("bg-brand", "bg-missing"));
  const second = await read(path, "pages/Second.html");
  await writeFile(join(path, "pages", "Second.html"), second.replace("bg-brand", "bg-other"));

  const mine = await check(path, "--revert", "--file", "pages/Second.html");
  assert.equal(mine.ok, false);
  assert.deepEqual(mine.gate.reverted.map(({ path: file }) => file), ["pages/Second.html"]);
  assert.equal(await read(path, "pages/Second.html"), second);
  assert.match(await read(path, "pages/Round Trip.html"), /bg-missing/, "another agent's file is left alone");
});

function opacityBatch(baseRevision) {
  return {
    baseRevision,
    batchId: "app-save",
    operations: [{
      changes: { opacity: 0.5 },
      nodeId: "node_rectangle",
      presentationId: "pres_desktop",
      screenId: "scr_roundtrip",
      type: "update-presentation-node",
    }],
  };
}

test("a concurrent check accepts the App save that holds the package lock", async (context) => {
  const { root, path } = await copy(context);
  assert.equal((await check(path)).ok, true);
  const before = await openPackage(path);
  let checking;
  const app = await withPackageWriteLock(path, async (lockedPath) => {
    // Wait for the CLI to queue behind the save (or return an unlocked result).
    const lock = join(root, ".gate.smallpen.write-lock");
    let finished = false;
    checking = check(path).finally(() => { finished = true; });
    while (!finished && (await readdir(lock)).filter(name => name.endsWith(".json")).length === 1) {
      await delay(10);
    }
    return applyOperationBatchLocked(lockedPath, opacityBatch(before.revision));
  });
  assert.equal((await checking).revision, app.revision);
  assert.equal((await readAccepted(path)).revision, app.revision);
  const saved = await read(path, "pages/Round Trip.html");
  await writeFile(join(path, "pages/Round Trip.html"), saved.replace("bg-brand", "bg-missing"));
  assert.equal((await check(path, "--revert")).ok, true);
  assert.equal(await read(path, "pages/Round Trip.html"), saved);
});

test("an App save is the accepted version a later revert goes back to", async (context) => {
  const { path } = await copy(context);
  assert.equal((await check(path)).ok, true);
  const before = await openPackage(path);
  await applyOperationBatch(path, opacityBatch(before.revision));
  const saved = await read(path, "pages/Round Trip.html");
  assert.match(saved, /opacity-\[0\.5\]/);
  await writeFile(join(path, "pages", "Round Trip.html"), saved.replace("bg-brand", "bg-missing"));
  const reverted = await check(path, "--revert");
  assert.equal(reverted.ok, true);
  assert.equal(await read(path, "pages/Round Trip.html"), saved);
});

test("a check in a read-only location reports edits without publishing an unlocked baseline", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async (context) => {
  const { root, path, page } = await copy(context);
  const first = await check(path);
  const original = await readFile(page, "utf8");
  await writeFile(page, original.replace("bg-brand", "bg-[#123456]"));
  await chmod(root, 0o555);
  try {
    const checked = await check(path);
    assert.equal(checked.ok, true);
    assert.notEqual(checked.revision, first.revision);
    assert.equal((await readAccepted(path)).revision, first.revision);
    assert.match(checked.gate.note, /read-only/i);
    assert.equal(checked.gate.accepted, undefined);
    assert.equal((await check(path, "--revert")).error.code, "package_not_writable");
  } finally {
    await chmod(root, 0o755);
  }
});

test("check reads the committed candidate when it starts during a package directory swap", async (context) => {
  const { path, root } = await copy(context);
  const previous = await check(path);
  const transactionPath = await mkdtemp(join(root, ".gate.smallpen.transaction-"));
  const candidatePath = join(transactionPath, "candidate.smallpen");
  const backupPath = join(root, ".gate.smallpen.backup-interrupted");
  await cp(path, candidatePath, { recursive: true });
  const page = "pages/Second.html";
  const saved = (await read(path, page)).replace(">Second<", ">Saved in App<");
  await writeFile(join(candidatePath, page), saved);
  await writeFile(join(root, ".gate.smallpen.commit.json"), JSON.stringify({ backupPath, candidatePath, transactionPath }));
  await rename(path, backupPath);

  const checked = await check(path);
  assert.equal(checked.ok, true);
  assert.notEqual(checked.revision, previous.revision);
  assert.equal((await readAccepted(path)).text.get(page), saved);
});

test("a replaced image is restored from the accepted bytes", async (context) => {
  const { path, page } = await copy(context);
  const png = await readFile(new URL("fixtures/quadrant-lossy.webp", import.meta.url));
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(path, "assets"), { recursive: true });
  await writeFile(join(path, "assets", "photo.webp"), png);
  await writeFile(page, (await readFile(page, "utf8")).replace("</body>", '  <img data-name="Photo" src="../assets/photo.webp" class="w-[64px] h-[64px]">\n</body>'));
  assert.equal((await check(path)).ok, true);
  await writeFile(join(path, "assets", "photo.webp"), Buffer.from("not an image"));
  const gated = await check(path);
  assert.deepEqual(gated.gate.rejected.map(({ path: file }) => file), ["assets/photo.webp"]);
  assert.equal((await check(path, "--revert")).ok, true);
  assert.deepEqual(await readFile(join(path, "assets", "photo.webp")), png);
});

test("without an accepted version there is nothing to revert to, and it says so", async (context) => {
  const { path } = await copy(context);
  await writeFile(join(path, "pages", "Broken.html"), "<!doctype html>\n<html>\n<body><div\n</html>\n");
  const gated = await check(path, "--revert");
  assert.equal(gated.code, 1);
  assert.equal(gated.gate.rejected, undefined);
  assert.match(gated.gate.note, /No accepted version yet/);
  assert.ok((await readdir(join(path, "pages"))).includes("Broken.html"));
});

test("a package from init is accepted, so a first broken edit can be reverted", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "smallpen-gate-init-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const { stdout } = await promisify(execFile)(process.execPath, [cli, "init", join(root, "demo"), "--json"]);
  const path = JSON.parse(stdout).packagePath;
  await writeFile(join(path, "tokens.css"), ":root {\n  --color-brand: oops;\n}\n");
  const gated = await check(path);
  assert.deepEqual(gated.gate.rejected.map(({ path: file }) => file), ["tokens.css"]);
  assert.equal((await check(path, "--revert")).ok, true);
  assert.equal(await read(path, "tokens.css"), ":root {\n}\n");
});


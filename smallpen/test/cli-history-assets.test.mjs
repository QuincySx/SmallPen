import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { openPackage, openRevisionSnapshot } from "@smallpen/local-package";
import { packageCacheDirectory } from "../packages/local-package/src/html-store.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const logo = color => `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="${color}"/></svg>`;
const page = pageHtml('<body><img data-name="Logo" src="../assets/logo.svg" alt="" class="w-[32px] h-[32px]"></body>');

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-history-asset-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = await writePackage(join(root, "Demo.smallpen"), {
    "pages/Home.html": page,
    "assets/logo.svg": logo("#111111"),
  });
  const run = (args, code = 0) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args, "--json", "--stdout"], { encoding: "utf8" });
    assert.equal(status, code, stdout || stderr);
    return JSON.parse(stdout);
  };
  const diff = (since, code) => run(["changes", pkg, "--since", since, "--full"], code);
  return { pkg, image: join(pkg, "assets/logo.svg"), run, diff };
}

test("history compares replaced and removed assets without loading current bytes for an old image", async t => {
  const { pkg, image, diff, run } = await fixture(t);
  const first = run(["check", pkg]).revision;
  await writeFile(image, logo("#ff0000"));
  const changed = diff(first);
  assert.ok(changed.changes.some(item => item.kind === "asset" && item.change === "changed"));
  const snapshot = await openRevisionSnapshot(await openPackage(pkg), first);
  const oldHash = createHash("sha256").update(logo("#111111")).digest("hex");
  assert.equal(snapshot.assets.get("assets/logo.svg").sha256, oldHash);
  assert.equal(snapshot.blobs.get("blobs/" + oldHash), undefined);
  await writeFile(join(pkg, "pages/Home.html"), pageHtml("<body></body>"));
  await rm(image);
  const removed = diff(changed.revision);
  assert.ok(removed.changes.some(item => item.kind === "asset" && item.change === "removed"));
});

test("a same-length asset edit with a restored timestamp agrees with a fresh check", async t => {
  const { pkg, image, run } = await fixture(t);
  const stamp = new Date("2023-01-01T00:00:00Z");
  await utimes(image, stamp, stamp);
  const first = run(["view", pkg]);
  await writeFile(image, logo("#eeeeee"));
  await utimes(image, stamp, stamp);
  const edited = run(["view", pkg]);
  assert.notEqual(edited.revision, first.revision);
  assert.equal(edited.revision, run(["check", pkg]).revision);
});

test("changes describes a relinked image by the asset names, even after removing the old file", async t => {
  const { pkg, image, diff } = await fixture(t);
  const first = await openPackage(pkg);
  await writeFile(join(pkg, "assets/Badge.svg"), await readFile(image));
  await writeFile(join(pkg, "pages/Home.html"), page.replace("logo.svg", "Badge.svg"));
  await rm(image);
  const result = diff(first.revision);
  assert.match(result.text, /image logo → Badge/);
  assert.doesNotMatch(result.text, /mediaRef|media_logo/);
});

test("changes names the actual layer and value for image fills, alpha, strokes and shadows", async t => {
  const { pkg, image, diff } = await fixture(t);
  await writeFile(join(pkg, "assets/Badge.svg"), await readFile(image));
  const card = (name, alpha, color, width, y, glow) => pageHtml(`<body>
    <div data-name="Card" class="w-[160px] h-[80px] bg-[url(../assets/${name}.svg)_${alpha},${color}]
    border-[1px_#aaaaaa,${width}px_#bbbbbb_outside] shadow-[1px_0_2px_0_#aaaaaa,0_${y}px_2px_0_${glow}]"></div></body>`);
  const path = join(pkg, "pages/Home.html");
  await writeFile(path, card("logo", "0.5", "#cc111180", 4, 5, "#0000ff"));
  const first = await openPackage(pkg);
  await writeFile(path, card("Badge", "0.25", "#cc111140", 6, 9, "#ff00ff"));
  const result = diff(first.revision);
  assert.match(result.text, /fill 1 image logo → Badge/);
  assert.match(result.text, /fill 1 opacity 0.5 → 0.25/);
  assert.match(result.text, /fill 2 opacity 0.5 → 0.25/);
  assert.match(result.text, /stroke 2 width 4 → 6/);
  assert.match(result.text, /shadow 2 offset y 5 → 9/);
  assert.match(result.text, /shadow 2 color #0000ff → #ff00ff/);
  assert.doesNotMatch(result.text, /media_|image → image/);
  await writeFile(path, card("Badge", "0.25", "#cc111140", 6, 12, "#ff00ff"));
  assert.match(diff(result.revision).text, /shadow 2 offset y 9 → 12/);
});

test("a bound paint does not hide edits to other layers or count the Token change twice", async t => {
  const { pkg, diff } = await fixture(t);
  const card = (color, stop) => pageHtml(`<body><div data-name="Card" class="w-[100px] h-[100px]
    bg-[var(--color-brand),${color},linear-gradient(from_0.5_0_to_0.5_1,#2563eb_0%,${stop}_100%)]"></div></body>`);
  const path = join(pkg, "pages/Home.html");
  const tokens = join(pkg, "tokens.css");
  await writeFile(tokens, ":root { --color-brand:#cc1111; }");
  await writeFile(path, card("#111111", "#93c5fd"));
  const first = await openPackage(pkg);
  await writeFile(tokens, ":root { --color-brand:#223344; }");
  await writeFile(path, card("#222222", "#99ffaa"));
  const result = diff(first.revision);
  assert.match(result.text, /fill 2 #111111 → #222222/);
  assert.match(result.text, /fill 3 stop 2 color #93c5fd → #99ffaa/);
  assert.doesNotMatch(result.text, /fill 1 #cc1111/);
});

test("changes follows the whole transition between zero, one and multiple shadows", async t => {
  const { pkg, diff } = await fixture(t);
  const path = join(pkg, "pages/Home.html");
  const edit = async shadow => {
    const style = shadow ? "shadow-[" + shadow + "]" : "";
    await writeFile(path, pageHtml(`<body><div data-name="Tile" class="w-[30px] h-[30px] bg-[#111111] ${style}"></div></body>`));
  };
  const blue = "0_5px_0_0_#0000ff";
  const green = "0_5px_0_0_#00ff00";
  const two = green + ",5px_0_0_0_#ff0000";
  await edit();
  let { revision } = await openPackage(pkg);
  for (const [shadow, detail] of [
    [blue, /shadow none → #0000ff/],
    [green, /shadow color #0000ff → #00ff00/],
    [two, /shadow 2 none → #ff0000/],
    [green, /shadow 2 #ff0000 → none/],
    [undefined, /shadow #00ff00 → none/],
  ]) {
    await edit(shadow);
    const result = diff(revision);
    assert.equal(result.changeCount, 1);
    assert.match(result.text, detail);
    revision = result.revision;
  }
});

test("changes never trusts an invalid or swapped historical snapshot", async t => {
  const { pkg, diff } = await fixture(t);
  const first = await openPackage(pkg);
  const cache = await packageCacheDirectory(pkg, first.manifest.packageId);
  const file = revision => join(cache, "revisions", revision + ".gz");
  const original = await readFile(file(first.revision));
  const rows = JSON.parse(gunzipSync(original));
  await writeFile(join(pkg, "pages/Home.html"), page.replace("Logo", "Changed"));
  const second = await openPackage(pkg);
  for (const malformed of [{}, [], [null], [...rows, rows[0]], [["assets/logo.svg", null]]]) {
    await writeFile(file(first.revision), gzipSync(JSON.stringify(malformed)));
    assert.equal(await openRevisionSnapshot(second, first.revision), undefined);
  }
  await writeFile(file(first.revision), await readFile(file(second.revision)));
  const { error } = diff(first.revision, 1);
  assert.equal(error.code, "unknown_revision");
  assert.equal(error.details.currentRevision, second.revision);
  assert.equal(error.writeState, "not-applied");
  // Only another read of the real files can restore the missing baseline.
  assert.deepEqual(await readFile(file(first.revision)), await readFile(file(second.revision)));
  await writeFile(join(pkg, "pages/Home.html"), page);
  assert.equal((await openPackage(pkg)).revision, first.revision);
  const repaired = await stat(file(first.revision));
  assert.ok(await openRevisionSnapshot(second, first.revision));
  assert.equal((await openPackage(pkg)).revision, first.revision);
  assert.equal((await stat(file(first.revision))).ino, repaired.ino);
  await writeFile(join(pkg, "pages/Home.html"), page.replace("Logo", "Changed"));
  assert.ok(diff(first.revision).changeCount > 0);
});

test("malformed identity and asset caches fall back to live package files", async t => {
  const { pkg, run } = await fixture(t);
  const first = await openPackage(pkg);
  const cache = await packageCacheDirectory(pkg, first.manifest.packageId);
  for (const name of ["identity.gz", "assets.gz"]) {
    for (const bad of [{}, [null], [["assets/logo.svg", 1]]]) {
      await writeFile(join(cache, name), gzipSync(JSON.stringify(bad)));
      assert.equal(run(["view", pkg]).revision, first.revision);
    }
  }
});

test("stale asset facts with plausible hashes cannot replace the current revision", async t => {
  const { pkg, run } = await fixture(t);
  const first = await openPackage(pkg);
  const path = join(await packageCacheDirectory(pkg, first.manifest.packageId), "assets.gz");
  const rows = JSON.parse(gunzipSync(await readFile(path)));
  rows[0][1].sha256 = "f".repeat(64);
  for (const bad of [rows, rows.map(([key, value]) => [key, value])]) {
    await writeFile(path, gzipSync(JSON.stringify(bad)));
    assert.equal(run(["view", pkg]).revision, first.revision);
    assert.equal(JSON.parse(gunzipSync(await readFile(path)))[0][1].sha256, first.assets.get("assets/logo.svg").sha256);
  }
  const repaired = await stat(path);
  assert.equal(run(["view", pkg]).revision, first.revision);
  assert.equal((await stat(path)).ino, repaired.ino);
});

test("an optional read-only asset cache is never replaced by a read", { skip: process.platform === "win32" }, async t => {
  const { pkg, run } = await fixture(t);
  const first = await openPackage(pkg);
  const path = join(await packageCacheDirectory(pkg, first.manifest.packageId), "assets.gz");
  await writeFile(path, "broken");
  for (const mode of [0o400, 0]) {
    await chmod(path, mode);
    const before = await stat(path);
    assert.equal(run(["view", pkg]).revision, first.revision);
    const after = await stat(path);
    assert.equal(after.ino, before.ino);
    assert.equal(after.mode, before.mode);
  }
});

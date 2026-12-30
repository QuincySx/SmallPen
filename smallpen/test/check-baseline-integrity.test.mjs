import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import { filesRevision, gateDirectory, readAccepted, revertFiles, writeAccepted } from "@smallpen/local-package";

const page = "pages/Home.html";
const asset = "assets/theme files/demo.css";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-baseline-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = join(root, "test.smallpen");
  await mkdir(join(pkg, "pages"), { recursive: true });
  await mkdir(join(pkg, "assets/theme files"), { recursive: true });
  const files = new Map([
    ["index.html", Buffer.from("index")], ["README.md", Buffer.from("notes")],
    [page, Buffer.from("original")], [asset, Buffer.from("asset")],
  ]);
  assert.equal(await readAccepted(pkg), undefined);
  await writeAccepted(pkg, files);
  const directory = await gateDirectory(pkg);
  const path = join(directory, "accepted.gz");
  const record = JSON.parse(gunzipSync(await readFile(path)));
  return { pkg, files, path, record, blob: join(directory, "blobs", record.assets[0][1].sha256) };
}

function cacheError(error) {
  assert.equal(error.code, "check_cache_unavailable");
  assert.match(error.message, /SMALLPEN_HISTORY_CACHE_DIR.*without --revert/);
  return true;
}

test("the existing baseline format ignores notes and treats CSS inside assets as binary", async t => {
  const { pkg, path, files, record } = await fixture(t);
  record.text.reverse();
  await writeFile(path, gzipSync(JSON.stringify(record)));
  const accepted = await readAccepted(pkg);
  assert.equal(accepted.revision, filesRevision(files));
  assert.equal(accepted.text.has("README.md"), false);
  assert.equal(accepted.assets.get(asset).byteLength, 5);
  assert.equal(accepted.text.get(page), "original");
});

test("truncated baseline data cannot be mistaken for a missing baseline or silently replaced", async t => {
  const { pkg, path, files } = await fixture(t);
  for (const bytes of [Buffer.from("truncated"), gzipSync("{")]) {
    await writeFile(path, bytes);
    await assert.rejects(readAccepted(pkg), cacheError);
    await assert.rejects(writeAccepted(pkg, files), cacheError);
    assert.deepEqual(await readFile(path), bytes);
  }
});

test("a readable baseline must have consistent entries and match the stored revision", async t => {
  const { pkg, path, record } = await fixture(t);
  const { text, assets } = record;
  const facts = assets[0][1];
  for (const broken of [
    null, {}, { ...record, acceptedAt: false }, { ...record, text: "unexpected" },
    { ...record, text: text.slice(0, 1) }, { ...record, text: [...text, text[0]] },
    { ...record, text: [text[0], [page, "wrong bytes"]] },
    { ...record, text: [text[0], [page, {}]] },
    { ...record, assets: [[asset, { ...facts, byteLength: -1 }]] },
    { ...record, assets: [[asset, { ...facts, sha256: "invalid" }]] },
  ]) {
    const bytes = gzipSync(JSON.stringify(broken));
    await writeFile(path, bytes);
    await assert.rejects(readAccepted(pkg), cacheError);
    assert.deepEqual(await readFile(path), bytes);
  }
});

test("rollback verifies the requested asset bytes before changing any package files", async t => {
  const { pkg, blob, files } = await fixture(t);
  const edits = new Map([[page, Buffer.from("edited")], [asset, Buffer.from("edited asset")]]);
  for (const [path, bytes] of edits) await writeFile(join(pkg, path), bytes);
  for (const damaged of [Buffer.from("wrong"), Buffer.from("cut"), Buffer.from("longer"), undefined]) {
    if (damaged) await writeFile(blob, damaged);
    else await rm(blob);
    // Reading the baseline alone must not load every asset.
    const accepted = await readAccepted(pkg);
    await assert.rejects(revertFiles(pkg, accepted, [page, asset], edits), cacheError);
    for (const [path, bytes] of edits) assert.deepEqual(await readFile(join(pkg, path)), bytes);
    if (damaged) assert.deepEqual(await readFile(blob), damaged);
  }
  await writeFile(blob, files.get(asset));
  await revertFiles(pkg, await readAccepted(pkg), [page, asset], edits);
  for (const path of edits.keys()) assert.deepEqual(await readFile(join(pkg, path)), files.get(path));
});

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readPackageFiles } from "@smallpen/local-package";
import { publishOutputs } from "../apps/cli/bin/lib/output.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const page = color => pageHtml(`<body class="w-[44px] h-[42px] bg-[${color}]"></body>`);
function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "smallpen-delivery-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Store.smallpen"), {
    "pages/Checkout.html": page("#ffffff"),
    "pages/Receipt.html": page("#111111"),
    "tokens.css": `:root { --spacing-cta: 8px; }
      :root[data-mode="day"] { --color-brand: #0011aa; }
      :root[data-mode="review"] { --color-brand: #bb0000; }`,
  });
  const dir = join(root, "handoff");
  await mkdir(dir);
  return {
    root, path, dir,
    evidence: ["export", path, "--page", "Receipt", "--format", "png", "--evidence", "--output"],
    tokens: ["token", "export", path, "--output", dir],
  };
}

async function blocked(args, dir, target, code = "output_artifact_conflict") {
  const before = await readPackageFiles(dir);
  const { error } = run(args, 1);
  assert.equal(error.code, code);
  assert.equal(error.writeState, "not-applied");
  assert.match(error.message, /--output/);
  assert.equal(error.details.path, target);
  assert.deepEqual(await readPackageFiles(dir), before);
}

test("a review manifest cannot be replaced by a PNG companion", async t => {
  const { path, dir, evidence } = await fixture(t);
  const review = run(["export", path, "--format", "html", "--output", dir]);
  await blocked([...evidence, join(dir, "manifest.png")], dir, review.manifestPath);
  await blocked([...evidence, join(dir, "manifest.png")], dir, review.manifestPath);
});

test("a directory alias cannot replace a listed review image, but other filenames remain available", async t => {
  const { root, path, dir } = await fixture(t);
  const review = run(["export", path, "--format", "html", "--output", dir]);
  const manifest = JSON.parse(await readFile(review.manifestPath, "utf8"));
  const image = join(dir, manifest.pages[0].artifacts.image);
  const alias = join(root, "preview link");
  await symlink(join(dir, "pages"), alias, "junction");
  const args = ["view", path, "--page", "Receipt", "--as", "png", "--output"];
  await blocked([...args, join(alias, "0001.png")], dir, image);
  assert.equal(run([...args, join(alias, "0042.png")]).writeState, "committed");
  assert.equal(run([...args, join(alias, "0042.png")]).writeState, "unchanged");
});

test("a grouped CSS export cannot replace the review style or publish earlier options", async t => {
  const { path, dir, tokens } = await fixture(t);
  run(["export", path, "--format", "html", "--output", dir]);
  await blocked([...tokens, "--format", "css", "--by", "mode"], dir, join(dir, "review.css"));
});

test("a single PNG or specification cannot overwrite an exported stylesheet", async t => {
  const { path, dir, tokens } = await fixture(t);
  const css = [...tokens, "--format", "css"];
  const file = run(css).files[0].file;
  const before = await readPackageFiles(dir);
  for (const command of [
    ["view", path, "--page", "Receipt", "--as", "png"],
    ["export", path, "--page", "Receipt", "--format", "spec"],
  ]) {
    for (const target of [file, join(dir, "other.CSS")]) {
      const { error } = run([...command, "--output", target], 1);
      assert.equal(error.code, "output_format_mismatch");
      assert.equal(error.writeState, "not-applied");
      assert.match(error.message, /--output/);
      assert.deepEqual(await readPackageFiles(dir), before);
    }
  }
  assert.equal(run(css).writeState, "unchanged");
});

for (const format of ["flat", "json"]) {
  test(`a PNG bundle preserves a ${format} Token document before writing any sibling`, async t => {
    const { dir, evidence, tokens } = await fixture(t);
    const command = [...tokens, "--format", format];
    const original = run(command);
    await blocked([...evidence, join(dir, "tokens.png")], dir, original.files[0].file);
    assert.equal(run(command).writeState, "unchanged");
  });
}

test("a grouped Token export preserves a later evidence file before writing any other option", async t => {
  const { dir, evidence, tokens } = await fixture(t);
  const command = [...evidence, join(dir, "review.png")];
  const original = run(command);
  await blocked([...tokens, "--by", "mode"], dir, original.evidencePath);
  assert.equal(run(command).writeState, "unchanged");
});

test("a Token export cannot discard a large evidence document", async t => {
  const { dir, tokens, evidence } = await fixture(t);
  const command = [...evidence, join(dir, "tokens.png")];
  const { evidencePath } = run(command);
  const artifact = JSON.parse(await readFile(evidencePath, "utf8"));
  artifact.semanticTree.description = "x".repeat(9 * 1024 * 1024);
  await writeFile(evidencePath, JSON.stringify(artifact, null, 2));
  await blocked(tokens, dir, evidencePath);
  assert.equal(run(command).writeState, "committed");
  assert.equal(run(command).writeState, "unchanged");
});

test("an implicit JSON destination cannot replace a project file or unrelated data", async t => {
  const { dir, evidence, tokens } = await fixture(t);
  const project = join(dir, "package.json");
  const unrelated = join(dir, "review.json");
  await writeFile(project, '{"name":"example","scripts":{"test":"node --test"}}');
  await writeFile(unrelated, '[{"name":"Customer notes"}]');
  for (let attempt = 0; attempt < 2; attempt++) {
    await blocked([...evidence, join(dir, "package.png")], dir, project);
    await blocked([...tokens, "--by", "mode"], dir, unrelated);
  }
  assert.equal(run([...evidence, join(dir, "different.png")]).writeState, "committed");
  assert.equal(run(tokens.with(-1, join(dir, "elsewhere"))).writeState, "committed");
});

test("null properties in user JSON cannot bypass collision checks", async t => {
  const { dir, evidence, tokens } = await fixture(t);
  const pkg = join(dir, "package.json");
  const manual = join(dir, "tokens.json");
  await writeFile(pkg, '{"license":null,"name":"example"}');
  await writeFile(manual, '{"notes":null}');
  for (let attempt = 0; attempt < 2; attempt++) {
    await blocked(tokens, dir, manual);
    await blocked([...evidence, join(dir, "package.png")], dir, pkg);
  }
});

test("a Token-shaped key cannot authorize replacement of unrelated JSON values", async t => {
  const { dir, tokens } = await fixture(t);
  const target = join(dir, "tokens.json");
  for (const data of [
    { "color-price": null }, { color: { label: "Brand name", description: "Keep this text" } },
    { "color-brand": { complex: null } }, { "color-brand": { colorSpace: { toString: null } } },
    { size: { label: "Custom" } }, { "shadow-card": { notes: "User data" } },
    { "flag-custom": "No" }, { "opacity-panel": 90 }, { spacing: { pad: null } },
    { border: { stroke: [1, 2, 3] } }, { type: { text: { fontFamily: "Custom" } } },
  ]) {
    await writeFile(target, JSON.stringify(data));
    await blocked(tokens, dir, target);
  }
});

test("repeated exports recognize all fourteen Token value types in both JSON formats", async t => {
  const { path, tokens } = await fixture(t);
  await writeFile(join(path, "tokens.css"), `:root {
    --color-ink: #11223380; --flag-enabled: false; --spacing-gap: 0;
    --size-card: 33px; --radius-card: 12px; --border-edge: 2px;
    --shadow-card: -12px 0 0 2px #123456, inset 1px 2px 0 0 #111111;
    --opacity-muted: 0; --type-label: italic 600 17px/1.3 "Source Sans Pro";
    --font-name: "Source Sans Pro"; --font-weight-level: 600; --text-label: 17px;
    --tracking-wide: -0.2px; --string-empty: "";
  }`);
  for (const format of ["json", "flat", "json"]) {
    const args = [...tokens, "--format", format];
    const result = run(args);
    assert.equal(result.files[0].tokens, 14);
    assert.equal(result.writeState, "committed");
    assert.equal(run(args).writeState, "unchanged");
  }
});

test("large JSON must have Token keys throughout before replacing any group", async t => {
  const { dir, tokens } = await fixture(t);
  const file = join(dir, "review.json");
  const command = [...tokens, "--format", "flat", "--by", "mode"];
  for (const size of [20, 9 * 1024 * 1024]) {
    await writeFile(file, JSON.stringify({ "color-brand": "#ffffff", notes: "x".repeat(size) }));
    await blocked(command, dir, file);
  }
  await writeFile(file, JSON.stringify({ "color-brand": "#ffffff", "string-body": "x".repeat(9 * 1024 * 1024) }));
  assert.equal(run(command).writeState, "committed");
  assert.equal(run(command).writeState, "unchanged");
});

test("a review page directory keeps its identity through a case-only rename", async t => {
  const { root, path, dir } = await fixture(t);
  run(["export", path, "--format", "html", "--output", dir]);
  const original = join(dir, "pages");
  const upper = join(dir, "PAGES");
  const args = ["view", path, "--page", "Receipt", "--as", "png", "--output"];
  if (await stat(upper).catch(() => undefined)) {
    await rename(original, upper);
    const alias = join(root, "images");
    await symlink(upper, alias, "junction");
    const file = await realpath(join(original, "0001.png"));
    for (const folder of [original, alias])
      await blocked([...args, join(folder, "0001.png")], dir, file);
  } else {
    const prior = await readFile(join(original, "0001.png"));
    assert.equal(run([...args, join(upper, "0001.png")]).writeState, "committed");
    assert.deepEqual(await readFile(join(original, "0001.png")), prior);
  }
});

test("an incomplete or missing manifest cannot expose the files used by the offline review", async t => {
  const { path, dir, tokens } = await fixture(t);
  const { manifestPath } = run(["export", path, "--format", "html", "--output", dir]);
  const original = await readFile(manifestPath, "utf8");
  const manifest = JSON.parse(original);
  manifest.files = [];
  const image = join(dir, "pages", "0001.png");
  const png = ["view", path, "--page", "Receipt", "--as", "png", "--output", image];
  const css = [...tokens, "--format", "css", "--by", "mode"];
  for (const text of [JSON.stringify(manifest), original.slice(0, 50), undefined]) {
    if (text) await writeFile(manifestPath, text);
    else await rm(manifestPath);
    await blocked(png, dir, image);
    await blocked(css, dir, join(dir, "review.css"));
  }
  // An unrelated HTML document with a stylesheet of the same name is insufficient.
  await writeFile(join(dir, "index.html"), '<!doctype html><link rel="stylesheet" href="review.css">');
  assert.equal(run(png).writeState, "committed");
  assert.equal(run(css).writeState, "committed");
});

test("an unreadable review manifest cannot authorize writes to managed pages or styles", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const { path, dir, tokens } = await fixture(t);
  const review = run(["export", path, "--format", "html", "--output", dir]);
  const image = join(dir, "pages", "0001.png");
  const before = await readPackageFiles(dir);
  const commands = [
    ["view", path, "--page", "Receipt", "--as", "png", "--output", image],
    [...tokens, "--format", "css", "--by", "mode"],
  ];
  await chmod(review.manifestPath, 0o000);
  try {
    for (const args of commands) {
      const { error } = run(args, 1);
      assert.equal(error.code, "output_not_accessible");
      assert.equal(error.writeState, "not-applied");
      assert.equal(error.details.path, review.manifestPath);
    }
  } finally {
    await chmod(review.manifestPath, 0o600);
  }
  assert.deepEqual(await readPackageFiles(dir), before);
  for (const args of commands) assert.equal(run(args, 1).error.code, "output_artifact_conflict");
});

test("oversized evidence still identifies single images and discloses stale retries", async t => {
  const { dir, path, evidence } = await fixture(t);
  const png = join(dir, "Review.png");
  const { evidencePath } = run([...evidence, png]);
  const text = await readFile(evidencePath, "utf8");
  const at = text.indexOf('"semanticTree"');
  assert.ok(at > 0);
  const handle = await open(evidencePath, "w");
  try {
    await handle.writeFile(text.slice(0, at));
    const padding = Buffer.alloc(1024 * 1024, " ");
    for (let i = 0; i < 65; i++) await handle.writeFile(padding);
    await handle.writeFile(text.slice(at));
  } finally {
    await handle.close();
  }
  const prior = await stat(evidencePath);
  const show = page => run(["view", path, "--as", "png", "--page", page, "--output", png]);
  assert.equal(show("Receipt").warnings, undefined);
  const first = show("Checkout");
  assert.equal(first.warnings?.[0].code, "stale_evidence");
  const second = show("Checkout");
  assert.equal(second.writeState, "unchanged");
  assert.deepEqual(second.warnings, first.warnings);
  assert.equal((await stat(evidencePath)).mtimeMs, prior.mtimeMs);
});

test("unverifiable evidence warns on each single image write without reading an unbounded sibling", async t => {
  const { dir, path } = await fixture(t);
  const file = join(dir, "Image.json");
  await writeFile(file, '{"coverage":{}}');
  await truncate(file, 128 * 1024 * 1024);
  const args = ["view", path, "--page", "Receipt", "--as", "png", "--output", join(dir, "Image.png")];
  for (const state of ["committed", "unchanged"]) {
    const report = run(args);
    assert.equal(report.writeState, state);
    assert.equal(report.warnings?.[0].code, "evidence_unverified");
    assert.equal(report.warnings[0].evidencePath, file);
  }
});

test("oversized Token exports allow a byte-identical retry and protect unverified changes", async t => {
  const { dir } = await fixture(t);
  const file = join(dir, "tokens.json");
  const text = '{"string-body":"' + "x".repeat(64 * 1024 * 1024) + '\ufffd"}\n';
  await writeFile(file, text);
  const retry = () => publishOutputs({}, [file], () => "allowed", "token", [{ file, text }]);
  assert.equal(await retry(), "allowed");
  const handle = await open(file, "r+");
  try {
    // An invalid byte sequence decodes as the same replacement character.
    await handle.write(Buffer.from([0xf0, 0x90, 0x80]), 0, 3, Buffer.byteLength(text) - 6);
  } finally {
    await handle.close();
  }
  await assert.rejects(retry, { code: "output_artifact_conflict" });
});

test("partially saved project JSON cannot be replaced by an implicit export", async t => {
  const { dir, tokens, evidence } = await fixture(t);
  for (const [name, text, command] of [
    ["tokens.json", '  [{"price":', tokens],
    ["package.json", '\uFEFF { "name":"demo",', [...evidence, join(dir, "package.png")]],
  ]) {
    const file = join(dir, name);
    await writeFile(file, text);
    await blocked(command, dir, file);
  }
});

test("a linked review manifest does not authorize replacing review files", async t => {
  const { root, path, dir, tokens } = await fixture(t);
  const review = run(["export", path, "--format", "html", "--output", dir]);
  const copy = join(root, "backup.json");
  await rename(review.manifestPath, copy);
  await symlink(copy, review.manifestPath);
  const before = await readFile(join(dir, "review.css"));
  const { error } = run([...tokens, "--format", "css", "--by", "mode"], 1);
  assert.equal(error.code, "output_not_accessible");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(await readFile(join(dir, "review.css")), before);
  assert.deepEqual((await readdir(dir)).filter(name => name === "day.css"), []);
});

test("on case-insensitive volumes the retained name may have a different JSON extension", async t => {
  const { dir, evidence, tokens } = await fixture(t);
  const path = join(dir, "tokens.json");
  const upper = join(dir, "TOKENS.JSON");
  run([...evidence, join(dir, "tokens.png")]);
  await rename(path, upper);
  if (await stat(path).catch(() => undefined)) {
    await blocked(tokens, dir, await realpath(upper));
  } else {
    assert.equal(run(tokens).writeState, "committed");
    assert.ok(JSON.parse(await readFile(upper, "utf8")).renderHash);
  }
});

test("ordinary names and unrelated manifests do not reserve a delivery directory", async t => {
  const { dir, evidence, tokens } = await fixture(t);
  const manifest = join(dir, "manifest.json");
  await writeFile(manifest, '{"format":"smallpen-html-review","formatVersion":1}');
  await writeFile(join(dir, "tokens.json"), '{"note":"old"}');
  await blocked([...evidence, join(dir, "tokens.png")], dir, join(dir, "tokens.json"));
  await writeFile(join(dir, "tokens.json"), '{"snapshotId":"old","revision":"manual","renderHash":"partial"}');
  await blocked(tokens, dir, join(dir, "tokens.json"));
  assert.equal(run([...evidence, join(dir, "Home.png")]).writeState, "committed");
  await truncate(manifest, 128 * 1024 * 1024);
  assert.equal(run([...evidence, join(dir, "pages", "0001.png")]).writeState, "committed");
  assert.deepEqual((await readdir(dir)).filter(file => file.startsWith(".smallpen-output")), []);
});

test("draft aliases protect generated extensions and every implicit companion", {
  skip: process.platform === "win32",
}, async t => {
  const { root, path, dir } = await fixture(t);
  for (const [suffix, command] of [
    [".txt", ["export", path, "--format", "spec"]],
    [".png", ["view", path, "--as", "png"]],
    ...[".spec.txt", ".wireframe.txt", ".json"].map(suffix => [suffix, ["export", path, "--format", "png", "--evidence"]]),
  ]) {
    const target = join(dir, "Draft" + suffix);
    const alias = join(root, "Copy.html");
    await writeFile(target, page("#ffaa00"));
    await symlink(target, alias);
    await blocked([...command, "--draft", alias, "--output", join(dir, "Draft")], dir, target, "output_overwrites_draft");
    await rm(alias);
  }
});

test("a linked pages directory still belongs to its HTML review", async t => {
  const { path, dir } = await fixture(t);
  run(["export", path, "--format", "html", "--output", dir]);
  const pages = join(dir, "pages");
  const archive = join(dir, "archive");
  await rename(pages, archive);
  await symlink(archive, pages, "junction");
  const image = join(archive, "0001.png");
  const before = await readFile(image);
  for (const folder of [pages, archive]) {
    const args = ["view", path, "--page", "Receipt", "--as", "png", "--output", join(folder, "0001.png")];
    for (let i = 0; i < 2; i++) {
      const { error } = run(args, 1);
      assert.equal(error.code, "output_artifact_conflict");
      assert.equal(error.writeState, "not-applied");
      assert.deepEqual(await readFile(image), before);
    }
  }
});

test("sampled evidence fields cannot authorize replacement of oversized JSON", async t => {
  const { dir, evidence } = await fixture(t);
  const file = join(dir, "data.json");
  const text = '{"coverage":{},"notes":"' + "x".repeat(65 * 1024 * 1024) +
    '","snapshotId":"' + "a".repeat(64) + '","viewport":{}}';
  await writeFile(file, text);
  for (let i = 0; i < 2; i++) {
    const { error } = run([...evidence, join(dir, "data.png")], 1);
    assert.equal(error.code, "output_artifact_conflict");
    assert.equal(error.writeState, "not-applied");
    assert.deepEqual(await readdir(dir), ["data.json"]);
    assert.ok((await readFile(file, "utf8")) === text);
  }
  assert.equal(await publishOutputs({}, [file], () => "same", "evidence", [{ file, text }]), "same");
});

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { guardOutputs } from "../apps/cli/bin/lib/output.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const page = pageHtml('<body class="w-[240px] h-[120px]"><p data-name="Title">First</p></body>');
const light = ':root[data-mode="light"] { --color-page: #ffffff; }\n';
const dark = ':root[data-mode="dark"] { --color-page: #000000; }\n';

function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-repeat-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Test.smallpen"), {
    "pages/Home.html": page, "tokens.css": light + dark, ...extra,
  });
  const output = join(dir, "Home.png");
  return {
    dir, path, output,
    png: ["export", path, "--page", "Home", "--format", "png", "--output", output],
    tokens: ["token", "export", path, "--by", "mode", "--format", "css", "--output", dir],
    change: () => writeFile(join(path, "pages/Home.html"), page.replace("First", "Second")),
  };
}

test("ordinary previews and exports report substituted font weights and overflow", async t => {
  const { path, png } = await fixture(t, {
    "tokens.css": ':root { --type-body: 550 22px/1.2 "Source Sans Pro"; }',
    "pages/Home.html": pageHtml('<body class="w-[220px] h-[100px]"><p class="type-body w-[60px] h-[10px]">Weight 550</p></body>'),
  });
  const exports = run(png);
  for (const image of [exports, run(["view", path, "--page", "Home", "--as", "png"]),
    run(["view", path, "--page", "Home", "--as", "text"])]) {
    assert.ok(image.issueCount >= 2);
    const weight = image.issueSummary.find(({ code }) => code === "font_weight_substituted");
    assert.match(weight.message, /550.*600/);
    assert.equal(weight.count, 1);
    assert.ok(image.issueSummary.some(({ code }) => code === "text_overflow"));
    const follow = image.nextOperations.find(({ operation }) => operation === "smallpen.view");
    assert.ok(follow.argv.includes("issues"));
    assert.equal(run(follow.argv.filter(arg => arg !== "--json")).issueCount, image.issueCount);
  }
  const again = run(png);
  assert.equal(again.writeState, "unchanged");
  assert.deepEqual(again.issueSummary, exports.issueSummary);
});

test("a batch reports missing fonts per exported page and only counts selected versions", async t => {
  const { path } = await fixture(t, {
    "tokens.css": ':root { --type-body: 600 14px/1.2 "Absent QA Sans"; }',
    "pages/Home.html": pageHtml('<body><p class="type-body">Title</p></body>'),
    "pages/Other.html": pageHtml('<body><p class="type-body">Other</p></body>'),
  });
  for (const format of ["png", "wireframe"]) {
    const batch = run(["view", path, "--pages", "--as", format, "--limit", "1"]);
    assert.equal(batch.issueCount, 1);
    assert.equal(batch.issueSummary[0].code, "font_render_fallback");
    assert.match(batch.issueSummary[0].message, /Absent QA Sans/);
    if (format === "png") assert.equal(batch.items[0].issueCount, 1);
  }
});

test("inline evidence exposes the same findings and PNG bytes without advertising nonexistent files", async t => {
  const { path, output, png } = await fixture(t, {
    "pages/Home.html": pageHtml('<body class="bg-[#ffffff]"><p class="text-[#ffffff]">Invisible</p></body>'),
  });
  const inline = ["export", path, "--page", "Home", "--format", "png", "--evidence", "--base64"];
  const first = run(inline);
  await assert.rejects(stat(output), { code: "ENOENT" });
  assert.equal(first.evidencePath, undefined);
  assert.match(first.outputNote, /inline.*no files/i);
  const saved = run([...png, "--evidence", "--base64"]);
  const metadata = JSON.parse(await readFile(saved.evidencePath));
  assert.ok(metadata.issues.length > 0);
  for (const result of [first, run([...inline, "--full"]), run(inline)]) {
    assert.equal(result.issueCount, metadata.issues.length);
    assert.deepEqual(result.issues.map(issue => issue.code), metadata.issues.map(issue => issue.code));
    assert.equal(result.renderHash, saved.renderHash);
    assert.equal(result.image.imageBase64, saved.imageBase64);
    assert.deepEqual(Buffer.from(result.image.imageBase64, "base64"), await readFile(output));
  }
  assert.equal(saved.issueCount, metadata.issues.length);
  assert.equal(run([...png, "--evidence"]).writeState, "unchanged");
});

test("an overlong output path fails before publishing and gives a short correction", async t => {
  const { path, dir } = await fixture(t);
  const output = join(dir, "x".repeat(4200));
  for (const command of [
    ["token", "export", path, "--format", "css"],
    ["export", path, "--page", "Home", "--format", "png"],
  ]) {
    const reply = run([...command, "--output", output], 1);
    assert.equal(reply.error.code, "invalid_output_path");
    assert.equal(reply.error.writeState, "not-applied");
    assert.match(reply.error.message, /shorter.*--output/);
    assert.equal(reply.resultFile, undefined);
  }
  assert.deepEqual(await readdir(dir), ["Test.smallpen"]);
});

test("a generated theme filename that is too long refuses the whole batch", async t => {
  const { tokens, dir } = await fixture(t, { "tokens.css": light + dark.replace("dark", "z".repeat(260)) });
  const previous = join(dir, "light.json");
  await writeFile(previous, "manual");
  const { error } = run([...tokens.slice(0, -4), "--format", "flat", "--output", dir], 1);
  assert.equal(error.code, "invalid_output_path");
  assert.equal(error.writeState, "not-applied");
  assert.match(error.message, /shorten/i);
  assert.equal(await readFile(previous, "utf8"), "manual");
});

async function mark(file) {
  // A fixed timestamp makes replacement visible even on coarse file systems.
  await utimes(file, 1_600_000_000, 1_600_000_000);
  return (await stat(file)).mtimeMs;
}

// Start B at the exact publication boundary of A. Let A finish when B
// queues for the destination, or after B exits if it wrote without waiting.
async function overlap(t, dir, first, second, stage) {
  const hooks = join(dir, "schedule.mjs");
  await writeFile(hooks, `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const { mkdir, rename } = fs;
    const signal = async () => new Promise(resolve => {
      process.once("message", resolve);
      process.send("publishing");
    });
    fs.rename = async (from, to) => {
      const first = process.env.WRITER === "A" && to.endsWith("Home.png");
      if (first && process.env.STAGE === "before") await signal();
      const result = await rename(from, to);
      if (first && process.env.STAGE === "after") await signal();
      return result;
    };
    fs.mkdir = async (path, ...args) => {
      const result = await mkdir(path, ...args);
      if (process.env.WRITER === "B" && String(path).endsWith(".smallpen-output.lock"))
        process.send("queued");
      return result;
    };
    syncBuiltinESMExports();
  `);
  function launch(writer, argv) {
    const child = spawn(process.execPath, ["--import", hooks, cli, ...argv, "--json"], {
      env: { ...process.env, WRITER: writer, STAGE: stage },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let output = "";
    child.stdout.on("data", bytes => output += bytes);
    child.stderr.on("data", bytes => output += bytes);
    const closed = new Promise(resolve => child.once("close", code => resolve({ code, output })));
    const ready = Promise.race([new Promise(resolve => child.once("message", resolve)), closed]);
    return { child, closed, ready };
  }
  const a = launch("A", first);
  assert.equal(await a.ready, "publishing");
  const b = launch("B", second);
  await b.ready;
  a.child.send("continue");
  return (await Promise.all([a.closed, b.closed])).map(({ code, output }) => {
    assert.equal(code, 0, output);
    return JSON.parse(output);
  });
}

test("overlapping evidence exports publish one theme across the entire bundle", async t => {
  const { dir, png } = await fixture(t, { "pages/Home.html": page.replace("w-[240px]", "bg-page w-[240px]") });
  const args = [...png, "--evidence", "--theme"];
  const [a, b] = await overlap(t, dir, [...args, "mode/light"], [...args, "mode/dark"], "after");
  assert.notEqual(a.renderHash, b.renderHash);
  assert.equal(JSON.parse(await readFile(b.evidencePath)).renderHash, b.renderHash);
  assert.equal(run([...args, "mode/dark"]).changedFileCount, 0);
});

test("concurrent identical exports publish each destination only once", async t => {
  const { dir, png } = await fixture(t);
  const args = [...png, "--evidence"];
  const [a, b] = await overlap(t, dir, args, args, "before");
  assert.deepEqual([a.changedFileCount, b.changedFileCount], [4, 0]);
  assert.equal(b.writeState, "unchanged");
});

for (const name of ["owner.json", "active", "0000000000000001-notes.json"]) {
  test("an unrelated " + name + " in a colliding output lock is preserved", async t => {
    const { dir, tokens } = await fixture(t);
    const lock = join(dir, ".smallpen-output.lock");
    await mkdir(lock);
    const path = join(lock, name);
    await writeFile(path, "unrelated");
    await mark(path);
    const { error } = run(tokens, 1);
    assert.equal(error.code, "invalid_output_directory");
    assert.equal(error.writeState, "not-applied");
    assert.equal(await readFile(path, "utf8"), "unrelated");
    assert.deepEqual(await readdir(lock), [name]);
    assert.deepEqual((await readdir(dir)).sort(), [".smallpen-output.lock", "Test.smallpen"]);
  });
}

test("switching from grouped to single Token output identifies retained option files", async t => {
  const { tokens, path, dir } = await fixture(t);
  const first = run(tokens);
  const result = run(["token", "export", path, "--theme", "mode/dark", "--format", "css", "--output", dir]);
  const extra = result.warnings.find(w => w.code === "unselected_token_files");
  assert.deepEqual(extra.files, first.files.map(f => f.file).sort());
});

test("a filtered CSS alias explains which variable the caller must also include", async t => {
  const { path, dir } = await fixture(t, { "tokens.css": ":root { --color-brand: #112233; --color-button: var(--color-brand); }" });
  const args = ["token", "export", path, "--format", "css", "--output", dir];
  const filtered = run([...args, "--token", "color-button"]);
  assert.equal(filtered.files[0].tokens, 1);
  assert.match(await readFile(filtered.files[0].file, "utf8"), /var\(--color-brand\)/);
  assert.deepEqual(filtered.warnings[0].variables, ["--color-brand"]);
  assert.equal(filtered.warnings[0].code, "external_token_dependencies");
  assert.equal(run(args).warnings, undefined);
});

test("repeating a PNG bundle leaves all four files untouched until the design changes", async t => {
  const { png, change } = await fixture(t);
  const args = [...png, "--evidence"];
  const first = run(args);
  const files = [first.imagePath, first.specPath, first.wireframePath, first.evidencePath];
  const stamps = await Promise.all(files.map(mark));
  const again = run(args);
  assert.equal(again.revision, first.revision);
  assert.equal(again.layout.hash, first.layout.hash);
  assert.deepEqual(await Promise.all(files.map(async file => (await stat(file)).mtimeMs)), stamps);
  await change();
  const fresh = run(args);
  assert.notEqual(fresh.renderHash, first.renderHash);
  assert.notEqual(fresh.layout.hash, first.layout.hash);
  assert.equal(JSON.parse(await readFile(first.evidencePath)).revision, fresh.revision);
  assert.match(await readFile(first.specPath, "utf8"), /Second/);
});

test("repeating a retained view preserves its PNG and does not warn about matching evidence", async t => {
  const { path, png, output } = await fixture(t);
  const original = run([...png, "--evidence"]);
  const stamp = await mark(output);
  const result = run(["view", path, "--page", "Home", "--as", "png", "--output", output]);
  assert.equal(result.renderHash, original.renderHash);
  assert.equal(result.warnings, undefined);
  assert.equal((await stat(output)).mtimeMs, stamp);
});

test("a new PNG warns about stale evidence without changing the old report", async t => {
  const { png, change } = await fixture(t);
  const first = run([...png, "--evidence"]);
  const original = await readFile(first.evidencePath);
  await change();
  const result = run(png);
  assert.equal(result.warnings?.[0].code, "stale_evidence");
  assert.equal(result.warnings[0].evidencePath, first.evidencePath);
  assert.match(result.warnings[0].message, /--evidence/);
  assert.deepEqual(await readFile(first.evidencePath), original);
});

test("single text exports disclose stale evidence for spec and wireframe companions", async t => {
  const { path, png, change } = await fixture(t);
  const bundle = run([...png, "--evidence"]);
  const metadata = await readFile(bundle.evidencePath);
  const targets = ["spec", "wireframe"].map(format =>
    ["export", path, "--page", "Home", "--format", format, "--output", bundle[format + "Path"]]);
  for (const args of targets) assert.equal(run(args).warnings, undefined);
  await change();
  for (const args of targets) {
    const reply = run(args);
    assert.equal(reply.warnings?.[0].code, "stale_evidence");
    assert.equal(reply.warnings[0].evidencePath, bundle.evidencePath);
    const retry = run(args);
    assert.equal(retry.writeState, "unchanged");
    assert.deepEqual(retry.warnings, reply.warnings);
  }
  assert.deepEqual(await readFile(bundle.evidencePath), metadata);
});

test("a PNG without evidence ignores unrelated JSON", async t => {
  const { dir, png } = await fixture(t);
  const file = join(dir, "Home.json");
  await writeFile(file, '{"revision":"manual"}');
  assert.equal(run(png).warnings, undefined);
  assert.equal(await readFile(file, "utf8"), '{"revision":"manual"}');
});

test("batch previews surface stale evidence for the affected image", async t => {
  const { path, dir, png, change } = await fixture(t);
  const image = join(dir, "page-0001.png");
  const original = run([...png.slice(0, -1), image, "--evidence"]);
  await change();
  const batch = run(["view", path, "--pages", "--as", "png", "--output", dir]);
  assert.equal(batch.warnings?.[0].code, "stale_evidence");
  assert.equal(batch.warnings[0].evidencePath, original.evidencePath);
});

test("a conflicting artifact extension cannot invalidate an existing PNG or evidence receipt", async t => {
  const { path, png, output, dir } = await fixture(t);
  const bundle = run([...png, "--evidence"]);
  const stamp = await mark(output);
  const before = await readFile(output);
  const metadata = await readFile(bundle.evidencePath);
  const jpeg = join(dir, "photo.JPG");
  for (const args of [
    ["export", path, "--page", "Home", "--format", "spec", "--output", output],
    ["export", path, "--page", "Home", "--format", "wireframe", "--output", output],
    ["export", path, "--page", "Home", "--format", "text", "--output", bundle.evidencePath],
    ["view", path, "--page", "Home", "--as", "png", "--output", jpeg],
    [...png.slice(0, -1), jpeg],
    [...png.slice(0, -1), bundle.specPath],
  ]) {
    const { error } = run(args, 1);
    assert.equal(error.code, "output_format_mismatch");
    assert.match(error.message, /--output/);
    assert.equal(error.writeState, "not-applied");
  }
  assert.equal((await stat(output)).mtimeMs, stamp);
  assert.deepEqual(await readFile(output), before);
  assert.deepEqual(await readFile(bundle.evidencePath), metadata);
  await assert.rejects(readFile(jpeg), { code: "ENOENT" });
  const custom = join(dir, "notes.md");
  assert.equal(run(["export", path, "--format", "spec", "--output", custom]).output, custom);
});

test("a valid long output name leaves room for all evidence files", async t => {
  const { dir, png } = await fixture(t);
  const name = "x".repeat(194);
  const output = join(dir, name + ".png");
  const bundle = run([...png.slice(0, -1), output, "--evidence"]);
  assert.equal(bundle.imagePath, output);
  assert.equal(bundle.wireframePath, join(dir, name + ".wireframe.txt"));
  assert.equal(JSON.parse(await readFile(bundle.evidencePath)).revision, bundle.revision);
});

test("Token export preserves an unchanged option when another option changes", async t => {
  const { tokens, dir, path } = await fixture(t);
  run(tokens);
  const unchanged = join(dir, "dark.css");
  const stamp = await mark(unchanged);
  await writeFile(join(path, "tokens.css"), light.replace("#ffffff", "#aaaaaa") + dark);
  run(tokens);
  assert.equal((await stat(unchanged)).mtimeMs, stamp);
  assert.match(await readFile(join(dir, "light.css"), "utf8"), /#aaaaaa/);
});

test("Token export identifies remaining CSS outside the new selection and keeps it", async t => {
  const { tokens, dir, path } = await fixture(t);
  run(tokens);
  const kept = join(dir, "dark.css");
  const stamp = await mark(kept);
  await writeFile(join(dir, "notes.txt"), "keep");
  await writeFile(join(path, "tokens.css"), light);
  const result = run(tokens);
  assert.deepEqual(result.files.map(item => item.option), ["mode/light"]);
  assert.equal(result.warnings?.[0].code, "unselected_token_files");
  assert.deepEqual(result.warnings[0].files, [kept]);
  assert.equal((await stat(kept)).mtimeMs, stamp);
  assert.equal(await readFile(join(dir, "notes.txt"), "utf8"), "keep");
});

test("retained images and evidence keep their permissions across a real change", { skip: process.platform === "win32" }, async t => {
  const { png, change } = await fixture(t);
  const args = [...png, "--evidence"];
  const first = run(args);
  for (const file of first.changedFiles) await chmod(file, 0o640);
  await change();
  const updated = run(args);
  assert.ok(updated.changedFileCount > 0);
  for (const file of updated.changedFiles) assert.equal((await stat(file)).mode & 0o777, 0o640);
  assert.equal(run(args).writeState, "unchanged");
});

for (const mode of [0o444, 0o000, 0o200]) {
  test("file mode " + mode.toString(8) + " on a later Token output blocks the entire batch", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async t => {
    const { tokens, dir } = await fixture(t);
    const first = join(dir, "light.css");
    const last = join(dir, "dark.css");
    await writeFile(first, "first");
    await writeFile(last, "last");
    await chmod(last, mode);
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const { error } = run(tokens, 1);
        assert.equal(error.code, "output_not_accessible");
        assert.equal(error.writeState, "not-applied");
        assert.equal(error.details.written, undefined);
        assert.equal(await readFile(first, "utf8"), "first");
      }
    } finally {
      await chmod(last, 0o600);
    }
    assert.equal(await readFile(last, "utf8"), "last");
    assert.equal(run(tokens).changedFileCount, 2);
  });
}

test("a looping package path fails with guidance before checking or reverting", { skip: process.platform === "win32" }, async t => {
  const { dir } = await fixture(t);
  const loop = join(dir, "Loop.smallpen");
  await symlink(loop, loop);
  for (const args of [["check", loop, "--revert", "--request-id", "retry"], ["view", loop]]) {
    const { error } = run(args, 1);
    assert.equal(error.code, "invalid_path");
    assert.equal(error.details.reason, "ELOOP");
    assert.equal(error.writeState, "not-applied");
  }
});

test("an inaccessible output directory refuses the batch before any writes", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const { dir, tokens } = await fixture(t);
  const folder = join(dir, "private");
  await mkdir(folder, { mode: 0o000 });
  try {
    const { error } = run([...tokens.slice(0, -1), folder], 1);
    assert.equal(error.code, "output_not_accessible");
    assert.equal(error.writeState, "not-applied");
  } finally {
    await chmod(folder, 0o700);
  }
  assert.deepEqual(await readdir(folder), []);
});

test("a symlink loop in an output name never becomes an internal error", { skip: process.platform === "win32" }, async t => {
  const { png, output, tokens, dir } = await fixture(t);
  await symlink(output, output);
  const last = join(dir, "dark.css");
  await symlink(last, last);
  for (const args of [png, tokens]) {
    const { error } = run(args, 1);
    assert.equal(error.code, "invalid_output_file");
    assert.equal(error.writeState, "not-applied");
  }
  await assert.rejects(stat(join(dir, "light.css")), { code: "ENOENT" });
});

for (const conflict of ["directory", "hard link", "symbolic link"]) {
  test("Token export refuses a later " + conflict + " before touching the first option", async t => {
    const { tokens, dir } = await fixture(t);
    const first = join(dir, "light.css");
    const last = join(dir, "dark.css");
    await writeFile(first, "keep");
    if (conflict === "directory") await mkdir(last);
    if (conflict === "hard link") await link(first, last);
    if (conflict === "symbolic link") await symlink(dir, last, "junction");
    const { error } = run(tokens, 1);
    assert.equal(error.code, "invalid_output_file");
    assert.equal(error.writeState, "not-applied");
    assert.equal(error.details.written, undefined);
    assert.equal(await readFile(first, "utf8"), "keep");
  });
}

test("a later directory conflict prevents all batch preview writes", async t => {
  const { dir, path } = await fixture(t, { "pages/Other.html": page });
  await mkdir(join(dir, "page-0002.png"));
  const { error } = run(["view", path, "--pages", "--as", "png", "--output", dir], 1);
  assert.equal(error.code, "invalid_output_file");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual((await readdir(dir)).sort(), ["Test.smallpen", "page-0002.png"]);
});

test("different directory aliases cannot name the same new output twice", async t => {
  const { dir, path } = await fixture(t);
  const alias = join(dir, "alias");
  await symlink(dir, alias, "junction");
  const outputs = [join(dir, "new", "Home.png"), join(alias, "new", "Home.png")];
  assert.throws(() => guardOutputs({ product: { locator: path } }, outputs), { code: "duplicate_output" });
});

test("Token export refuses a file in place of its output directory", async t => {
  const { path, dir } = await fixture(t);
  const file = join(dir, "existing.json");
  await writeFile(file, "keep");
  const { error } = run(["token", "export", path, "--output", file], 1);
  assert.equal(error.code, "invalid_output_directory");
  assert.equal(error.writeState, "not-applied");
  assert.equal(await readFile(file, "utf8"), "keep");
});

test("an existing HTML review reports both revisions without replacing the review", async t => {
  const { dir, path, change } = await fixture(t);
  const args = ["export", path, "--page", "Home", "--format", "html", "--output", join(dir, "review")];
  const original = run(args);
  assert.equal(original.writeState, "committed");
  assert.equal(original.changedFileCount, original.changedFiles.length);
  assert.ok(original.changedFiles.includes(original.indexPath));
  const stamp = await mark(original.manifestPath);
  const repeated = run(args, 1);
  assert.equal(repeated.error.writeState, "not-applied");
  assert.equal(repeated.error.details.existingRevision, original.revision);
  assert.equal(repeated.error.details.currentRevision, original.revision);
  await change();
  const current = run(["view", path]);
  const { error } = run(args, 1);
  assert.equal(error.code, "review_output_exists");
  assert.equal(error.details.existingRevision, original.revision);
  assert.equal(error.details.currentRevision, current.revision);
  assert.notEqual(original.revision, current.revision);
  assert.equal((await stat(original.manifestPath)).mtimeMs, stamp);
});

test("HTML receipts distinguish requested and recorded themes even when revisions match", async t => {
  const { dir, path } = await fixture(t, { "pages/Home.mobile.html": page });
  const args = ["export", path, "--format", "html", "--page", "Home", "--output", join(dir, "review")];
  const original = run([...args, "--theme", "mode/light"]);
  assert.deepEqual(original.selection.themes, ["mode/light"]);
  const manifest = JSON.parse(await readFile(original.manifestPath, "utf8"));
  assert.equal(manifest.pages.length, 2);
  assert.ok(manifest.pages.every(version => version.selection.themes[0] === "mode/light"));
  const { error } = run([...args, "--theme", "mode/dark"], 1);
  assert.equal(error.code, "review_output_exists");
  assert.equal(error.details.currentRevision, original.revision);
  assert.equal(error.details.existingRevision, original.revision);
  assert.equal(error.details.artifactsVerified, false);
  assert.deepEqual(error.details.requestedThemes, ["mode/dark"]);
  assert.deepEqual(error.details.existingThemes, ["mode/light"]);
  assert.deepEqual(JSON.parse(await readFile(original.manifestPath, "utf8")), manifest);
  const dark = run([...args.slice(0, -1), join(dir, "other"), "--theme", "mode/dark"]);
  assert.deepEqual(dark.selection.themes, ["mode/dark"]);
  // A hand-edited manifest with conflicting evidence cannot identify one combination.
  manifest.pages[1].selection.themes = ["mode/dark"];
  await writeFile(original.manifestPath, JSON.stringify(manifest));
  assert.equal(run(args, 1).error.details.existingThemes, undefined);
});

test("an unrelated manifest cannot supply a previous review revision", async t => {
  const { dir, path } = await fixture(t);
  await writeFile(join(dir, "manifest.json"), '{"revision":"unrelated"}');
  const { error } = run(["export", path, "--page", "Home", "--format", "html", "--output", dir], 1);
  assert.equal(error.code, "review_output_exists");
  assert.equal(error.details.existingRevision, undefined);
  assert.ok(error.details.currentRevision);
});

test("an existing review reports the requested and recorded platform and scale without trusting edited files", async t => {
  const { dir, path } = await fixture(t, { "pages/Home.mobile.html": page });
  const args = ["export", path, "--page", "Home", "--format", "html", "--output", join(dir, "review")];
  const original = run([...args, "--platform", "MOBILE", "--scale", "2"]);
  const manifest = JSON.parse(await readFile(original.manifestPath, "utf8"));
  assert.deepEqual(original.scope, { page: "Home", platform: "mobile" });
  assert.deepEqual(manifest.scope, original.scope);
  assert.equal(original.scale, 2);
  assert.equal(manifest.scale, 2);
  await writeFile(original.indexPath, "manually edited");
  const { error } = run([...args, "--platform", "desktop"], 1);
  assert.equal(error.code, "review_output_exists");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(error.details.requestedScope, { page: "Home", platform: "desktop" });
  assert.deepEqual(error.details.existingScope, original.scope);
  assert.equal(error.details.requestedScale, 1);
  assert.equal(error.details.existingScale, 2);
  assert.equal(error.details.existingRevision, error.details.currentRevision);
  assert.equal(error.details.artifactsVerified, false);
  assert.match(error.message, /new or empty directory/);
  assert.equal(await readFile(original.indexPath, "utf8"), "manually edited");
});

test("a review with a malformed revision cannot supply an existing revision", async t => {
  const { dir, path } = await fixture(t);
  const args = ["export", path, "--page", "Home", "--format", "html", "--output", join(dir, "review")];
  const original = run(args);
  const manifest = JSON.parse(await readFile(original.manifestPath, "utf8"));
  manifest.revision = "z".repeat(64);
  await writeFile(original.manifestPath, JSON.stringify(manifest));
  const { error } = run(args, 1);
  assert.equal(error.details.existingRevision, undefined);
  assert.equal(error.details.currentRevision, original.revision);
});

test("a format string and a revision alone do not identify an HTML review", async t => {
  const { dir, path } = await fixture(t);
  await writeFile(join(dir, "manifest.json"), JSON.stringify({ format: "smallpen-html-review", revision: "f".repeat(64) }));
  const { error } = run(["export", path, "--page", "Home", "--format", "html", "--output", dir], 1);
  assert.equal(error.details.existingRevision, undefined);
  assert.equal(error.details.existingScope, undefined);
});

test("a previous review without scale remains identifiable without guessing its scale", async t => {
  const { dir, path } = await fixture(t);
  const args = ["export", path, "--format", "html", "--output", join(dir, "review")];
  const original = run(args);
  const manifest = JSON.parse(await readFile(original.manifestPath, "utf8"));
  delete manifest.scale;
  await writeFile(original.manifestPath, JSON.stringify(manifest));
  const { error } = run(args, 1);
  assert.equal(error.details.existingRevision, original.revision);
  assert.deepEqual(error.details.existingScope, { canvas: original.scope.canvas });
  assert.equal(error.details.existingScale, undefined);
  assert.equal(error.details.requestedScale, 1);
});

test("an unmatched Token filter cannot overwrite the last useful export with an empty file", async t => {
  const { dir, path } = await fixture(t);
  const args = ["token", "export", path, "--output", dir];
  const first = run(args);
  const file = first.files[0].file;
  const before = await readFile(file);
  const { error } = run([...args, "--token", "missing"], 1);
  assert.equal(error.code, "empty_token_selection");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(await readFile(file), before);
  assert.deepEqual(run([...args, "--token", "var(--color-page)"]).files, first.files);
});

test("an export explains when --by takes precedence over a theme from the same group", async t => {
  const { tokens } = await fixture(t);
  const result = run([...tokens, "--theme", "mode/dark"]);
  assert.equal(result.files.length, 2);
  assert.equal(result.warnings?.[0].code, "theme_overridden_by_group");
});

test("a page image export with no matching platform does not create an empty output", async t => {
  const { dir, path } = await fixture(t);
  const output = join(dir, "no-pages");
  const { error } = run(["view", path, "--pages", "--platform", "tablet", "--as", "png", "--output", output], 1);
  assert.equal(error.code, "unknown_platform");
  assert.equal(error.writeState, "not-applied");
  await assert.rejects(stat(output), { code: "ENOENT" });
});

test("retained exports reserve case variants of the asset directory before it exists", async t => {
  const { path } = await fixture(t);
  const target = join(path, "Assets", "NEW.png");
  const { error } = run(["export", path, "--page", "Home", "--format", "png", "--output", target], 1);
  assert.equal(error.code, "output_inside_package");
  assert.equal(error.writeState, "not-applied");
  await assert.rejects(stat(join(path, "Assets")), { code: "ENOENT" });
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, ...(args.includes("--json") ? [] : ["--json"])], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

const page = color => pageHtml(`<body class="w-[96px] h-[48px] bg-surface"><p class="${color}">Title</p></body>`, { depth: 2 });
const themes = ["--theme", "mode/dark", "--theme", "tone/paper"];
async function fixture(t, pages) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "smallpen-preview-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Preview.smallpen"), {
    "tokens.css": `:root { --color-surface: #111111; --color-ink: #111111; }
      :root[data-mode="light"] { --color-ink: #111111; }
      :root[data-mode="dark"] { --color-ink: #ffffff; }
      :root[data-tone="shade"] { --color-surface: #111111; }
      :root[data-tone="paper"] { --color-surface: #ffffff; }`,
    ...pages,
  });
  return { dir, path };
}

test("batch previews confirm effective themes and the bytes of each retained PNG", async t => {
  const { dir, path } = await fixture(t, {
    "pages/App/A.html": page("text-ink"),
    "pages/App/B.html": page("text-ink"),
  });
  const preview = ["view", path, "--pages", "--as", "png", "--output", join(dir, "out")];
  const light = run(preview);
  assert.deepEqual(light.selection.themes, ["mode/light", "tone/shade"]);
  const checkBytes = async result => {
    assert.equal(result.items.length, 2);
    for (const item of result.items) {
      const bytes = await readFile(item.output);
      assert.equal(item.renderHash, createHash("sha256").update(bytes).digest("hex"));
    }
  };
  await checkBytes(light);
  const dark = run([...preview, ...themes, "--full"]);
  assert.equal(dark.revision, light.revision);
  assert.deepEqual(dark.selection.themes, ["mode/dark", "tone/paper"]);
  await checkBytes(dark);
  for (const [i, item] of dark.items.entries())
    assert.notEqual(item.renderHash, light.items[i].renderHash);
  const retry = run([...preview, ...themes]);
  assert.equal(retry.writeState, "unchanged");
  assert.deepEqual(retry.items, dark.items);
  assert.deepEqual(retry.selection, dark.selection);
  const partial = run([...preview, "--theme", "mode/dark", "--limit", "0"]);
  assert.deepEqual(partial.selection.themes, ["mode/dark", "tone/shade"]);
  assert.deepEqual(partial.items, []);
  assert.equal(partial.changedFileCount, 0);
});

for (const format of ["png", "wireframe"]) {
  test(`${format} follows only the previewed page versions with issues, retaining all themes`, async t => {
    const { dir, path } = await fixture(t, {
      "pages/App/A.html": page("text-ink"),
      "pages/App/B.html": page("text-ink"),
      "pages/App/B.mobile.html": page("text-ink"),
      "pages/App/C (desktop).tablet.html": page("text-ink"),
      "pages/App/D.mobile.html": page("text-[#111111]"),
      "pages/App/E.html": page("text-ink"),
    });
    const args = ["view", path, "--pages", "--as", format, ...themes];
    if (format === "png") args.push("--scale", "2", "--output", join(dir, "images"));
    const result = run([...args, "--offset", "1", "--limit", "3"]);
    assert.deepEqual(result.selection.themes, ["mode/dark", "tone/paper"]);
    assert.equal(result.issueCount, 2);
    assert.equal(result.nextOperations.length, 2);
    const checked = result.nextOperations.map(({ argv }) => {
      for (const option of ["--pages", "--offset", "--limit", "--scale", "--output"]) assert.ok(!argv.includes(option));
      assert.deepEqual(argv.flatMap((arg, i) => arg === "--theme" ? [argv[i + 1]] : []), ["mode/dark", "tone/paper"]);
      const issues = run(argv);
      assert.equal(issues.as, "issues");
      assert.equal(issues.issueCount, 1);
      assert.equal(issues.checked, 1);
      return issues.target;
    });
    assert.deepEqual(checked, [
      { page: "App / B", platform: "desktop" },
      { page: "App / C (desktop)", platform: "tablet" },
    ]);
    assert.deepEqual(run([...args, "--limit", "0"]).nextOperations, []);
  });
}

test("a compact batch keeps one actionable check and links to all checks in the result file", async t => {
  const names = Array.from({ length: 14 }, (_, i) => `${String(i).padStart(2, "0")} ${"\u5e94\u7528\ud83e\uddf0".repeat(18)}`);
  const { path } = await fixture(t, Object.fromEntries(names.map(name => [`pages/App/${name}.mobile.html`, page("text-ink")])));
  const reply = run(["view", path, "--pages", "--as", "wireframe", ...themes]);
  assert.ok(reply.outputBytes <= 8192);
  assert.equal(reply.issueCount, names.length);
  assert.equal(reply.nextOperations.length, 1);
  assert.match(reply.outputDetail.nextOperations, /resultFile/);
  const full = JSON.parse(await readFile(reply.resultFile.path, "utf8"));
  assert.deepEqual(reply.nextOperations[0], full.nextOperations[0]);
  assert.deepEqual(full.nextOperations.map(({ argv }) => argv[argv.indexOf("--page") + 1]), names.map(name => `App / ${name}`));
  assert.equal(run(full.nextOperations.at(-1).argv).target.platform, "mobile");
});

test("a paged list keeps its page range when switching to a collection wireframe", async t => {
  const { path } = await fixture(t, {
    "pages/App/A.html": page("text-ink"),
    "pages/App/B.html": page("text-ink"),
    "pages/App/C.html": page("text-ink"),
  });
  const result = run(["view", path, "--pages", "--offset", "1", "--limit", "2", ...themes]);
  const wireframe = run(result.nextOperations[0].argv);
  assert.equal(wireframe.as, "wireframe");
  assert.deepEqual(wireframe.page, result.page);
  assert.equal(wireframe.issueCount, 2);
});

test("a user file in place of an output lock remains a directory error", async t => {
  const { dir, path } = await fixture(t, { "pages/App/Home.html": page("text-ink") });
  const lock = join(dir, ".smallpen-output.lock");
  await writeFile(lock, "mine");
  const { error } = run(["token", "export", path, "--output", dir], 1);
  assert.equal(error.code, "invalid_output_directory");
  assert.equal(error.writeState, "not-applied");
  assert.equal(await readFile(lock, "utf8"), "mine");
});

test("a directory too long for an export lock fails before any batch, evidence or Token files", {
  skip: process.platform === "win32",
}, async t => {
  const { dir, path } = await fixture(t, { "pages/App/Home.html": page("text-ink") });
  // Keep the actual filenames legal, leaving too little room for the lock.
  const length = (process.platform === "darwin" ? 1024 : 4096) - 48;
  let output = dir;
  while (Buffer.byteLength(output) + 128 < length) output = join(output, "\u753b".repeat(40));
  output = join(output, "x".repeat(length - Buffer.byteLength(output) - 1));
  await assert.rejects(lstat(join(output, "page-0001.png")), { code: "ENOENT" });
  await assert.rejects(lstat(join(output, ".smallpen-output.lock", "x".repeat(58))), { code: "ENAMETOOLONG" });
  for (const args of [
    ["view", path, "--pages", "--as", "png", "--output", output],
    ["export", path, "--page", "App / Home", "--format", "png", "--evidence", "--output", join(output, "a.png")],
    ["token", "export", path, "--output", output],
    ["token", "export", path, "--output", output],
  ]) {
    const { error } = run(args, 1);
    assert.equal(error.code, "invalid_output_path");
    assert.equal(error.writeState, "not-applied");
    assert.match(error.message, /shorter.*--output/i);
    assert.deepEqual(await readdir(dir), ["Preview.smallpen"]);
  }
});

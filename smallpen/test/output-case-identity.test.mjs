import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-case-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "output");
  await mkdir(dir);
  const page = pageHtml('<body class="w-[48px] h-[48px] bg-[#112233]"></body>');
  const path = await writePackage(join(root, "Test.smallpen"), {
    "pages/Home.html": page, "pages/Other.html": page,
    "tokens.css": ':root[data-mode="day"] { --color-ink: #ff0000; }',
  });
  const aliases = await stat(join(root, "OUTPUT")).then(() => true, () => false);
  return { dir, path, aliases, tokens: ["token", "export", path, "--format", "flat", "--by", "mode", "--output", dir] };
}

test("retained Token files exclude case aliases of an output but include distinct files", async t => {
  const { dir, tokens, aliases } = await fixture(t);
  const variant = join(dir, "DAY.json");
  const extra = join(dir, "notes.json");
  const old = join(dir, "night.JSON");
  await writeFile(variant, "manual");
  await writeFile(extra, "notes");
  await writeFile(old, "earlier");
  const first = run(tokens);
  const retry = run(tokens);
  assert.equal(first.writeState, "committed");
  assert.equal(retry.writeState, "unchanged");
  assert.deepEqual(first.warnings[0].files, aliases ? [old, extra] : [variant, extra]);
  assert.deepEqual(retry.warnings, first.warnings);
  assert.equal(await readFile(extra, "utf8"), "notes");
  assert.equal(await readFile(variant, "utf8"), aliases ? await readFile(first.files[0].file, "utf8") : "manual");
});

test("an earlier page output keeps its physical filename in the retained image warning", async t => {
  const { dir, path, aliases } = await fixture(t);
  const variant = join(dir, "PAGE-0002.PNG");
  await writeFile(variant, "manual");
  const args = ["view", path, "--pages", "--as", "png", "--output", dir];
  const initial = run(args);
  assert.equal(initial.warnings, undefined);
  const previous = await readFile(variant);
  await rename(join(path, "pages/Other.html"), join(dir, "Other.html"));
  const subset = run(args);
  assert.deepEqual(subset.warnings?.[0]?.files, [aliases ? variant : initial.items[1].output]);
  assert.deepEqual(run(args).warnings, subset.warnings);
  assert.deepEqual(await readFile(variant), previous);
});

for (const kind of ["symbolic", "hard"]) {
  test(`a case alias cannot bypass the ${kind} link output guard`, async t => {
    const { dir, tokens, aliases } = await fixture(t);
    const original = join(dir, "original.txt");
    const linked = join(dir, aliases ? "DAY.json" : "day.json");
    await writeFile(original, "manual");
    if (kind === "hard") await link(original, linked);
    else await symlink(original, linked);
    const { error } = run(tokens, 1);
    assert.equal(error.code, "invalid_output_file");
    assert.equal(error.writeState, "not-applied");
    assert.equal(await readFile(original, "utf8"), "manual");
  });
}

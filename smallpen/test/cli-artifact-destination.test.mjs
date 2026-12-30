import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "smallpen-destination-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Site.smallpen"), {
    "pages/Home.html": pageHtml('<body class="w-[240px] h-[160px]"></body>'),
    "tokens.css": ":root { --color-ink: #222222; }\n",
  });
  const run = (args, expected = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--json"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, expected, result.stdout || result.stderr);
    return JSON.parse(result.stdout);
  };
  return { path, root, run };
}

for (const [name, command, options, destination] of [
  ["PNG", "export", ["--format", "png"], "."],
  ["spec", "export", ["--format", "spec"], ".."],
  ["preview", "view", ["--as", "png"], "Home.png/"],
  ["evidence", "export", ["--format", "png", "--evidence"], ""],
]) {
  test(`${name} rejects a directory path before appending file extensions`, async t => {
    const { root, path, run } = await fixture(t);
    const out = join(root, "review");
    await mkdir(out);
    await writeFile(join(out, ".json"), "keep");
    const { error } = run([command, path, "--page", "Home", ...options, "--output", out + sep + destination], 1);
    assert.equal(error.code, "invalid_output_file");
    assert.equal(error.writeState, "not-applied");
    assert.match(error.message, /--output.*file/i);
    assert.deepEqual(await readdir(out), [".json"]);
    assert.equal(await readFile(join(out, ".json"), "utf8"), "keep");
  });
}

test("evidence prefixes and directory exports keep their own destination rules", async t => {
  const { root, path, run } = await fixture(t);
  const prefix = join(root, "review") + sep + "." + sep + "Home.v2";
  const evidence = run(["export", path, "--page", "Home", "--format", "png", "--evidence", "--output", prefix]);
  assert.equal(evidence.imagePath, join(root, "review", "Home.v2.png"));
  const batch = run(["view", path, "--pages", "--as", "png", "--output", "pages/"]);
  assert.equal(batch.items[0].output, join(root, "pages", "page-0001.png"));
  const html = run(["export", path, "--format", "html", "--output", "html/"]);
  assert.equal(html.output, join(root, "html"));
  const tokens = run(["token", "export", path, "--output", "tokens/"]);
  assert.equal(tokens.files.length, 1);
  assert.deepEqual(await readdir(join(root, "tokens")), ["tokens.json"]);
});

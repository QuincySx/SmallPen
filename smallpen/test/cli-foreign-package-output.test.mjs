import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readPackageFiles } from "@smallpen/local-package";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const commands = {
  preview: path => ["view", path, "--page", "Home", "--as", "png"],
  batch: path => ["view", path, "--pages", "--as", "png"],
  evidence: path => ["export", path, "--page", "Home", "--format", "png", "--evidence"],
  css: path => ["token", "export", path, "--format", "css"],
  json: path => ["token", "export", path, "--format", "json"],
  review: path => ["export", path, "--page", "Home", "--format", "html"],
};

async function fixture(t, name = "Receiver.smallpen") {
  const root = await mkdtemp(join(tmpdir(), "smallpen-foreign-output-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sender = await writePackage(join(root, "Sender.smallpen"), {
    "pages/Home.html": pageHtml('<body class="w-[40px] h-[32px] bg-[#ff0000]"></body>'),
    "tokens.css": ":root { --color-brand: #ff0000; }",
  });
  const receiver = await writePackage(join(root, name), {
    "tokens.css": ":root { --color-brand: #0000ff; }",
  }, { packageId: "pkg_receiver" });
  const run = (kind, output, status = 0) => {
    const argv = [cli, ...commands[kind](sender), "--output", output, "--json"];
    const result = spawnSync(process.execPath, argv, { encoding: "utf8" });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
  return { root, sender, receiver, run };
}

for (const [kind, destination, code = "output_inside_package"] of [
  ["preview", "assets/logo.png"],
  ["batch", "AsSeTs/Previews/"],
  ["evidence", "assets/New/Proof.png"],
  ["css", ".", "token_output_inside_package"],
  ["css", "out/tokens", "token_output_inside_package"],
  ["json", "assets/colors", "token_output_inside_package"],
  ["review", "out/Review", "review_output_inside_package"],
]) {
  test(`${kind} leaves another package untouched at ${destination}`, async t => {
    const { receiver, run } = await fixture(t);
    if (kind === "preview") {
      await mkdir(join(receiver, "assets"));
      await writeFile(join(receiver, destination), "original logo");
    }
    const paths = await readdir(receiver, { recursive: true });
    const before = await readPackageFiles(receiver);
    const { error } = run(kind, receiver + sep + destination, 1);
    assert.equal(error.code, code);
    assert.equal(error.writeState, "not-applied");
    assert.deepEqual(await readdir(receiver, { recursive: true }), paths);
    assert.deepEqual(await readPackageFiles(receiver), before);
  });
}

test("physical directory aliases cannot redirect evidence or reviews into a package", async t => {
  const { root, receiver, run } = await fixture(t, "Other.SMALLPEN");
  const assets = join(receiver, "assets");
  const alias = join(root, "shared images");
  await mkdir(assets);
  await symlink(assets, alias, "junction");
  assert.equal(run("evidence", join(alias, "Cover.png"), 1).error.code, "output_inside_package");
  assert.equal(run("review", join(alias, "Review"), 1).error.code, "review_output_inside_package");
  assert.deepEqual(await readdir(assets), []);
});

test("an incomplete package still protects its remaining source files", async t => {
  const { receiver, run } = await fixture(t);
  const tokens = join(receiver, "tokens.css");
  const index = join(receiver, "index.html");
  await rm(tokens);
  assert.equal(run("json", join(receiver, "assets"), 1).error.code, "token_output_inside_package");
  assert.equal(run("css", receiver, 1).error.code, "token_output_inside_package");
  await writeFile(tokens, ":root {}");
  for (const broken of ["<html>", undefined]) {
    if (broken) await writeFile(index, broken);
    else await rm(index);
    assert.equal(run("json", join(receiver, "assets"), 1).error.code, "token_output_inside_package");
    assert.equal(run("css", receiver, 1).error.code, "token_output_inside_package");
    assert.equal(await readFile(tokens, "utf8"), ":root {}");
  }
});

test("a CSS export cannot turn its own output folder into a package on retry", async t => {
  const { root, run } = await fixture(t);
  const output = join(root, "Archive.smallpen");
  await mkdir(output);
  for (let attempt = 0; attempt < 2; attempt++) {
    const { error } = run("css", output, 1);
    assert.equal(error.code, "token_output_inside_package");
    assert.match(error.message, /different output directory/i);
    assert.equal(error.writeState, "not-applied");
    assert.deepEqual(await readdir(output), []);
  }
  assert.equal(run("css", join(output, "out")).writeState, "committed");
  assert.equal(run("css", join(output, "out")).writeState, "unchanged");
});

test("non-source artifacts and ordinary output folders remain usable", async t => {
  const { root, sender, receiver, run } = await fixture(t);
  const ordinary = join(root, "Archive.smallpen");
  await mkdir(ordinary);
  await writeFile(join(ordinary, "index.html"), '<html><!-- <meta name="smallpen:package-id" content="pkg_old"> --></html>');
  for (const [kind, output] of [
    ["preview", join(receiver, "assets-old", "logo.png")],
    ["json", join(receiver, "out", "tokens")],
    ["evidence", join(sender, "out", "Proof.png")],
    ["review", join(ordinary, "pages", "Review")],
    ["preview", join(ordinary, "assets", "logo.png")],
  ]) {
    assert.equal(run(kind, output).writeState, "committed");
  }
});

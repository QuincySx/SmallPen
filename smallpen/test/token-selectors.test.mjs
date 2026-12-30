import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { checkPackageFiles } from "@smallpen/core";
import { writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-selectors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Test.smallpen"), {
    "tokens.css": ":root { --color-ink: #ff0000; --color-ink-bold: #000000; --color-inked: #ffffff; --color-ink2: #cccccc; }",
  });
  return { path, dir };
}

test("Token reads and exports agree on CSS names, references and prefix boundaries", async t => {
  const { path, dir } = await fixture(t);
  const expected = ["color-ink", "color-ink-bold"];
  const spellings = [
    ["--token", "color-ink"], ["--token", "--color-ink"], ["--token=--color-ink"],
    ["--token", "{color-ink}"], ["--token", "var(--color-ink)"],
  ];
  for (const selection of spellings) {
    const list = run(["token", "list", path, ...selection]);
    assert.deepEqual(list.items.map(item => item.token.path).sort(), expected);
    const definitions = run(["token", "list", path, "--definitions", ...selection]);
    assert.deepEqual(definitions.items.map(item => item.token.name).sort(), expected);
    const reply = run(["token", "export", path, "--output", dir, ...selection, "--format", "flat"]);
    const values = JSON.parse(await readFile(reply.files[0].file, "utf8"));
    assert.deepEqual(Object.keys(values), expected);
    if (selection !== spellings[0]) assert.equal(reply.writeState, "unchanged");
  }
  const dotted = run(["token", "list", path, "--token", "color.ink"]);
  assert.deepEqual(dotted.items, []);
  assert.equal(run(["token", "list", path, "--token", "color"]).items.length, 4);
});

test("malformed Token references cannot broaden a selection or replace a previous export", async t => {
  const { path, dir } = await fixture(t);
  const file = join(dir, "tokens.json");
  await writeFile(file, "previous export");
  for (const value of ["{color-ink", "color-ink}", "var(--color-ink", "color-ink)", "{}", "var(--)", "{--color-ink}", "{var(--color-ink)}"]) {
    const { error } = run(["token", "export", path, "--token", value, "--output", dir], 1);
    assert.equal(error.code, "invalid_token_selector");
    assert.equal(error.writeState, "not-applied");
    assert.equal(await readFile(file, "utf8"), "previous export");
  }
  for (const options of [[], ["--definitions"]]) {
    const { error } = run(["token", "list", path, ...options, "--token", "{}"], 1);
    assert.equal(error.code, "invalid_token_selector");
  }
});

test("only Token selectors can consume a CSS variable, never another flag", async t => {
  const { path } = await fixture(t);
  for (const args of [["--token"], ["--token", "--full"], ["--token", "--color-"], ["--token", "--other-name"], ["--theme", "--color-ink"]]) {
    assert.equal(run(["token", "list", path, ...args], 1).error.code, "missing_option_value");
  }
  assert.equal(run(["token", "list", path, "--token=--json"], 1).error.code, "unknown_option");
  assert.equal(run(["token", "list", path, "--token=--color-ink", "--token", "color"], 1).error.code, "duplicate_option");
  assert.equal(run(["export", path, "--token=--color-ink"], 1).error.code, "unknown_option");
});

test("malformed Token selectors report bounded input and the public command schema", async t => {
  const { path } = await fixture(t);
  const { error } = run(["token", "list", path, "--token", "{" + "a".repeat(5000)], 1);
  assert.equal(error.details.field, "token");
  assert.ok(error.details.received.length < 300);
  assert.deepEqual(error.details.nextOperations[0].argv, ["schema", "command", "token", "list", "--json"]);
});

test("an invalid CSS Token with a valid type prefix explains the allowed characters", async () => {
  const { issues } = await checkPackageFiles(new Map([
    ["index.html", '<!doctype html><html><head><title>Test</title><meta name="smallpen:package-id" content="pkg_test"></head><body></body></html>'],
    ["tokens.css", ":root { --color-ink.alpha: #ff0000; }"],
  ]));
  const issue = issues.find(item => item.code === "invalid_token_name");
  assert.match(issue.message, /lowercase.*digits.*hyphens/);
  assert.match(issue.message, /--color-ink/);
});

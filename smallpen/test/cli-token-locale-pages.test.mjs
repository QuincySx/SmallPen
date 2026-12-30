import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const path = fileURLToPath(new URL("../examples/common-components.smallpen", import.meta.url));

function run(argv) {
  const result = spawnSync(process.execPath, [cli, ...argv], {
    encoding: "utf8",
    env: { ...process.env, LC_ALL: "en_US.UTF-8" },
  });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  return JSON.parse(result.stdout);
}

function localized(locale) {
  return run(["token", "list", path, "--limit", "1", "--locale", locale, "--json"]);
}

test("token list trims explicit locales before choosing translated labels", () => {
  const translated = localized("  zh-TW  ");
  assert.deepEqual(translated.labels, localized("zh-TW").labels);
  assert.notDeepEqual(translated.labels, localized("en-US").labels);
  assert.equal(translated.localeNote, undefined);
});

test("token list discloses an unsupported locale and its fallback", () => {
  const english = localized("en_GB.UTF-8");
  const french = localized("fr-FR");
  assert.equal(english.localeNote, undefined);
  assert.deepEqual(french.labels, english.labels);
  assert.match(french.localeNote, /fr-FR.*English/);
});

for (const [mode, selection] of [
  ["effective", ["--theme", "color/dark", "--locale", "zh-TW"]],
  ["definitions", ["--definitions", "--group", "color"]],
]) {
  test(`token list resumes ${mode} pages with the same filters and detail`, () => {
    const filters = [...selection, "--type", "color", "--token", "color-demo"];
    const args = ["token", "list", path, ...filters, "--full", "--stdout", "--json"];
    const all = run(args);
    const offset = all.items.length - 2;
    assert.ok(offset > 0);
    const page = run([...args, "--offset", String(offset), "--limit", "1"]);
    assert.equal(page.page.hasMore, true);
    const next = page.nextOperations?.[0];
    assert.equal(next?.operation, "smallpen.token.list");
    assert.deepEqual(next.argv.slice(0, 3), ["token", "list", path]);
    for (const option of [...filters, "--full", "--json"]) assert.ok(next.argv.includes(option), option);
    const last = run(next.argv);
    assert.deepEqual(last.items, all.items.slice(-1));
    assert.equal(last.page.offset, offset + 1);
    assert.equal(last.page.hasMore, false);
    assert.equal(last.nextOperations?.some(op => op.operation === "smallpen.token.list") ?? false, false);
    const count = run([...args, "--limit", "0"]);
    assert.deepEqual(count.items, []);
    assert.equal(count.page.total, all.items.length);
    assert.equal(count.nextOperations?.some(op => op.operation === "smallpen.token.list") ?? false, false);
  });
}

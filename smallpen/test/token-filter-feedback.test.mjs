import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
function run(args, status = 0) {
  const argv = args.includes("--json") ? args : [...args, "--json"];
  const result = spawnSync(process.execPath, [cli, ...argv], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t, extra = "") {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-token-filters-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Test.smallpen"), {
    "tokens.css": `:root {
      --color-main: #112233;
      --color-link: var(--color-main);
      --string-idle: "Unused";
      ${extra}
    }
    :root[data-mode="day"] { --color-alt: var(--color-main); --spacing-box: 0; }
    :root[data-mode="night"] { --color-alt: var(--color-main); --spacing-box: 8px; --color-moon: #000000; }`,
    "pages/Home.html": pageHtml('<body class="bg-link"><div class="w-[24px] h-[24px] bg-link"></div></body>'),
  });
  return ["token", "list", path];
}

test("large Token results retain the requested labels even when rows are stored separately", async t => {
  const list = await fixture(t, Array.from({ length: 90 }, (_, i) => `--color-extra-${i}: #112233;`).join("\n"));
  const args = [...list, "--full", "--locale", "zh-TW"];
  const summary = run(args);
  assert.ok(summary.resultFile);
  assert.deepEqual(summary.labels, run([...args, "--stdout"]).labels);
});

test("full Token reads retain use counts and alternative values on every page", async t => {
  const list = await fixture(t, Array.from({ length: 21 }, (_, i) => `--color-extra-${i}: #112233;`).join("\n"));
  const args = [...list, "--theme", "mode/night"];
  const compact = run([...args, "--limit", "100", "--stdout"]).items;
  assert.equal(compact.find(item => item.token.path === "color-main").uses, 3);
  assert.equal(compact.find(item => item.token.path === "color-link").uses, 1);
  const offset = compact.findIndex(item => item.token.path === "spacing-box");
  assert.ok(offset > 20);
  assert.deepEqual(compact[offset].values, { "mode/day": 0 });
  for (const page of [[], ["--limit", "1", "--offset", String(offset)]]) {
    const full = run([...args, "--full", "--stdout", ...page]);
    assert.equal(full.items.length, page.length ? 1 : compact.length);
    for (const item of full.items) {
      const row = compact.find(entry => entry.token.path === item.token.path);
      assert.equal(item.uses, row.uses);
      assert.deepEqual(item.values, row.values);
      assert.ok(item.token.id);
    }
  }
});

test("unused counts include alias references across all theme options", async t => {
  const list = await fixture(t);
  const result = run([...list, "--unused", "--theme", "mode/day"]);
  assert.ok(!result.items.some(item => item.token.path === "color-main"));
  assert.ok(result.items.some(item => item.token.path === "string-idle"));
  const description = run(["schema", "command", "token", "list"]).parameters.unused.description;
  assert.match(description, /alias/i);
  assert.match(description, /all theme/i);
});

test("a misspelled definition group reports valid names, while group case is flexible", async t => {
  const args = [...await fixture(t), "--definitions", "--group"];
  const normal = run([...args, "mode"]);
  assert.deepEqual(run([...args, "MODE"]).items, normal.items);
  const { error } = run([...args, "modde"], 1);
  assert.equal(error.code, "unknown_token_theme_group");
  assert.deepEqual(error.details.groups, ["mode"]);
  assert.equal(error.writeState, "not-applied");
  assert.ok(run(error.details.nextOperations[0].argv).items.length);
});

test("unknown selectors, filtered selections and sparse values have distinct recovery paths", async t => {
  const list = await fixture(t);
  for (const mode of [["--theme", "mode/night"], ["--definitions", "--group", "mode"]]) {
    const miss = run([...list, ...mode, "--token", "color-mian"]);
    assert.equal(miss.page.total, 0);
    assert.equal(miss.warnings[0].code, "unknown_token");
    const retry = miss.nextOperations[0].argv;
    assert.ok(retry.includes(mode[0]));
    assert.ok(run(retry).items.length);
  }
  for (const filters of [["--unused"], ["--type", "spacing"], ["--definitions", "--group", "mode"]]) {
    const empty = run([...list, ...filters, "--token", "color-main"]);
    assert.equal(empty.page.total, 0);
    assert.equal(empty.warnings[0].code, "empty_token_selection");
    assert.equal(run(empty.nextOperations[0].argv).items.length, 1);
  }
  const sparse = run([...list, "--theme", "mode/day", "--token", "color-moon"]);
  assert.deepEqual(sparse.warnings.map(w => w.code), ["missing_theme_value"]);
  for (const page of [["--limit", "0"], ["--offset", "100"]]) {
    const emptyPage = run([...list, "--token", "color-main", ...page]);
    assert.equal(emptyPage.page.total, 1);
    assert.equal(emptyPage.warnings, undefined);
  }
});

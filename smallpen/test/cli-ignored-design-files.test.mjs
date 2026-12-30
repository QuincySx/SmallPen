import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const deep = "pages/Billing/Guest/Home.html";
const component = "components/Shared/Button.html";
const stylesheet = "pages/Billing/tokens.css";
const page = '<body class="w-[60px] h-[60px] bg-left"></body>';

function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout + result.stderr);
  return args[0] === "check" && !args.includes("--json") ? result.stdout : JSON.parse(result.stdout);
}

async function fixture(t, extra = {}) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ignored-files-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return writePackage(join(dir, "Test.smallpen"), {
    "tokens.css": `:root { --color-left: #123456; --color-right: #abcdef; }
      :root[data-mode="day"] { --spacing-box: 0; }
      :root[data-mode="night"] { --spacing-box: 8px; --color-moon: #111111; }`,
    "pages/Billing/Home.html": pageHtml('<body class="w-[60px] h-[60px] bg-right"></body>', { depth: 2 }),
    [deep]: pageHtml(page, { depth: 3 }),
    ...extra,
  });
}

function ignored(result) {
  const matches = result.warnings?.filter(w => w.code === "unknown_file") ?? [];
  assert.equal(matches.length, 1, JSON.stringify(result.warnings));
  assert.match(matches[0].message, /ignor/i);
  return matches[0];
}

test("check names ignored files and gives the right destination without suggesting unused Tokens", async t => {
  const path = await fixture(t, { [component]: "<sp-component></sp-component>", [stylesheet]: ":root {}" });
  const text = run(["check", path]);
  assert.match(text, /ignored/i);
  assert.doesNotMatch(text, /token list --unused/);
  const { issues } = run(["check", path, "--json"]);
  const hint = file => issues.find(issue => issue.file === file && issue.code === "unknown_file").message;
  assert.match(hint(deep), /move.*pages\/<Module>\/<Page>\.html/i);
  assert.match(hint(component), /move.*components\/<Name>\.html/i);
  assert.match(hint(stylesheet), /tokens\.css.*root|root.*tokens\.css/i);
});

test("check --render keeps the original lookup error and identifies the ignored page", async t => {
  const path = await fixture(t);
  const { error } = run(["check", path, "--render", "--page", "Billing/Guest/Home", "--json"], 1);
  assert.equal(error.code, "unknown_page");
  assert.ok(error.details.pages.includes("Billing / Home"));
  assert.match(error.message, /move.*pages\//i);
  assert.deepEqual(ignored(error.details).files, [deep]);
});

test("use counts exclude an ignored page until the page moves to a supported path", async t => {
  const path = await fixture(t, { "notes.html": "", "pages/Billing/notes.txt": "" });
  const list = ["token", "list", path, "--token", "color-left"];
  const result = run([...list, "--unused"]);
  assert.equal(result.items[0].uses, 0);
  const warning = ignored(result);
  assert.deepEqual(warning.files, [deep]);
  assert.match(warning.message, /Token use counts/i);
  const limit = run([...list, "--theme", "mode/night", "--full", "--limit", "0", "--json"]);
  assert.deepEqual(limit.items, []);
  assert.deepEqual(ignored(limit), warning);
  await rename(join(path, deep), join(path, "pages/Billing/Archive.html"));
  await writePackage(path, { "pages/Billing/Archive.html": pageHtml(page, { depth: 2 }) }, { keepIndex: true });
  const fixed = run(list);
  assert.equal(fixed.items[0].uses, 1);
  assert.equal(fixed.warnings, undefined);
  assert.deepEqual(run([...list, "--unused"]).warnings.map(w => w.code), ["empty_token_selection"]);
});

test("an ignored page does not replace a specific Token filter warning", async t => {
  const list = ["token", "list", await fixture(t), "--unused", "--json", "--token"];
  const codes = name => run([...list, name]).warnings.map(w => w.code);
  assert.deepEqual(codes("color-moon"), ["missing_theme_value", "unknown_file"]);
  assert.deepEqual(codes("color-right"), ["empty_token_selection", "unknown_file"]);
  assert.deepEqual(codes("color-missing"), ["unknown_token", "unknown_file"]);
});

test("views, comparisons and exports warn when a page was omitted", async t => {
  const path = await fixture(t);
  const view = run(["view", path, "--pages", "--as", "text"]);
  assert.match(view.text, /Billing \/ Home/);
  assert.deepEqual(ignored(view).files, [deep]);
  const diff = run(["changes", path, "--since", view.revision, "--json"]);
  assert.deepEqual(ignored(diff).files, [deep]);
  const saved = run(["export", path, "--format", "html", "--output", join(path, "../site"), "--json"]);
  assert.deepEqual(ignored(saved).files, [deep]);
});

test("missing component and page errors retain the selection and explain ignored files", async t => {
  const path = await fixture(t, { [component]: "<sp-component></sp-component>" });
  const view = run(["view", path, "--component", "Button", "--json"], 1);
  assert.equal(view.error.code, "unknown_component");
  assert.match(view.error.message, /components\/<Name>\.html/i);
  assert.equal(ignored(view.error.details).count, 2);
  const saved = run(["export", path, "--page", "Billing/Guest/Home", "--format", "png", "--json"], 1);
  assert.equal(saved.error.code, "unknown_page");
  assert.match(saved.error.message, /pages\/<Module>\/<Page>\.html/i);
  assert.deepEqual(ignored(saved.error.details).files, [component, deep]);
});

test("misplaced stylesheets are visible in Token definitions and exports", async t => {
  const path = await fixture(t, { [stylesheet]: ":root { --color-hidden: #112233; }" });
  const defs = run(["token", "list", path, "--definitions", "--json"]);
  assert.ok(ignored(defs).files.includes(stylesheet));
  const saved = run(["token", "export", path, "--output", join(path, "../colors"), "--json"]);
  assert.match(ignored(saved).message, /tokens\.css/i);
  const { error } = run(["token", "export", path, "--token", "color-hidden", "--json"], 1);
  assert.equal(error.code, "empty_token_selection");
  assert.match(error.message, /tokens\.css/i);
});

test("a large set of ignored paths keeps a complete count in a short reply", async t => {
  const path = await fixture(t, Object.fromEntries(Array.from({ length: 50 }, (_, i) =>
    [`pages/Sub/Nested/${"a".repeat(130)}-${i}.html`, ""])));
  const result = run(["view", path, "--pages", "--json"]);
  const warning = ignored(result);
  assert.equal(warning.count, 51);
  assert.ok(warning.files.length > 0 && warning.files.length <= 5);
  assert.ok(Buffer.byteLength(JSON.stringify(warning)) < 2048);
  assert.equal(result.resultFile, undefined);
});

test("compact Token output keeps the usage warning when the sparse-theme list is saved separately", async t => {
  const tokens = Array.from({ length: 400 }, (_, i) => `--color-only-at-night-${i}: #111111;`).join("\n");
  const path = await fixture(t, {
    "tokens.css": `:root { --color-right: #abcdef; }
      :root[data-mode="day"] { --color-left: #123456; }
      :root[data-mode="night"] { --color-left: #123456; ${tokens} }`,
  });
  const list = ["token", "list", path, "--unused", "--theme", "mode/day", "--json"];
  const summary = run(list);
  assert.ok(summary.resultFile);
  assert.equal(summary.warningCount, 2);
  assert.deepEqual(ignored(summary).files, [deep]);
  assert.deepEqual(run([...list, "--stdout"]).warnings.map(w => w.code), ["missing_theme_value", "unknown_file"]);
});

test("an HTML review with only ignored pages gives a usable recovery path", async t => {
  const path = await fixture(t);
  await rename(join(path, "pages/Billing/Home.html"), join(path, "pages/Billing/Guest/Other.html"));
  const { error } = run(["export", path, "--format", "html", "--output", join(path, "../site"), "--json"], 1);
  assert.equal(error.code, "unknown_canvas");
  assert.deepEqual(error.details.canvases, []);
  assert.doesNotMatch(error.message, /--canvas NAME/);
  assert.match(error.message, /move.*pages\//i);
  assert.equal(ignored(error.details).count, 2);
});

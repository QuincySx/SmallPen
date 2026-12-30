import assert from "node:assert/strict";
import test from "node:test";
import { checkPackageFiles, encodePackage, tokenUseCounts } from "@smallpen/core";
import { nodeOf, pageHtml, presentationOf } from "./helpers/named.mjs";

async function check(content, component) {
  const files = new Map([
    ["index.html", '<!doctype html><html><head><title>Classes</title><meta name="smallpen:package-id" content="pkg_classes"></head><body></body></html>'],
    ["tokens.css", `:root {
      --color-tag: #ee9900; --color-ink: #112233; --opacity-shade: 0;
      --spacing-gutter: 7px; --radius-box: 9px; --size-patch: 31px;
      --border-edge: 3px; --text-title: 23px; --font-ui: "Inter"; --font-weight-heavy: 600;
    }`],
    ["pages/Home.html", pageHtml(`<body class="w-[320px] h-[200px] flex">
${content}
</body>`)],
  ]);
  if (component) files.set("components/Tag.html", component);
  const result = await checkPackageFiles(files);
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  return result;
}

test("check locates overwritten Token classes and preserves the winning values on save", async () => {
  const card = '  <div data-name="Card" class="w-[48px] h-[48px] bg-tag bg-ink"></div>';
  const photo = '  <div data-name="Photo" class="w-[48px] h-[48px] opacity-shade opacity-80"></div>';
  const { issues, values, snapshot } = await check(`${card}\n${photo}`);
  assert.deepEqual(issues.map(({ file, line, column, severity, code }) => [file, line, column, severity, code]), [
    ["pages/Home.html", 9, card.indexOf("bg-tag") + 1, "warning", "token_class_overridden"],
    ["pages/Home.html", 10, photo.indexOf("opacity-shade") + 1, "warning", "token_class_overridden"],
  ]);
  assert.match(issues[0].message, /bg-ink overrides bg-tag.*--color-tag/);
  assert.match(issues[1].message, /opacity-80 overrides opacity-shade.*--opacity-shade/);
  const uses = tokenUseCounts(values.values());
  assert.equal(uses.get("color-tag"), 0);
  assert.equal(uses.get("opacity-shade"), 0);
  assert.equal(uses.get("color-ink"), 1);
  const screen = presentationOf(snapshot, "Home");
  assert.equal(nodeOf(screen, "Card").fills[0].color, "#112233");
  assert.equal(nodeOf(screen, "Photo").opacity, 0.8);
  const saved = encodePackage(snapshot).files.get("pages/Home.html");
  assert.match(saved, /bg-ink/);
  assert.doesNotMatch(saved, /bg-tag|opacity-shade/);
});

test("a clearing class overrides a Token and the warning can be muted on one element", async () => {
  const { issues } = await check(`  <!-- smallpen-ignore token_class_overridden -->
  <div class="size-patch bg-tag bg-none"></div>
  <div class="size-patch bg-tag bg-none"></div>`);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].line, 11);
  assert.match(issues[0].message, /bg-none overrides bg-tag.*--color-tag/);
});

test("distinct and partially overridden fields, repeated classes and paint layers stay quiet", async () => {
  const { issues } = await check(`  <div class="flex size-patch w-16 p-gutter px-2 gap-gutter gap-y-1 rounded-box rounded-tl-[0]
    m-gutter mt-1 bg-tag bg-tag border-edge border-ink border-b-2"></div>
  <p class="text-title text-ink font-ui font-heavy">Title</p>
  <div class="size-patch bg-[var(--color-tag),var(--color-ink)] border-[1px_var(--color-tag),2px_var(--color-ink)]"></div>`);
  assert.deepEqual(issues, []);
});

test("a shorthand replacing every side of a Token class reports that class once", async () => {
  const { issues } = await check('<div class="flex size-patch px-gutter p-2"></div>');
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /p-2 overrides px-gutter.*--spacing-gutter/);
});

test("a variant can replace the base Token without a warning", async () => {
  const { issues } = await check('<sp-use component="Tag"></sp-use>', `<sp-component name="Tag" props="Tone: main | side">
    <div class="size-patch bg-tag opacity-shade"></div>
    <sp-variant when="Tone: side" class="bg-ink opacity-80"></sp-variant>
  </sp-component>`);
  assert.deepEqual(issues, []);
});

test("a repeated Token class only warns once and names the final replacement", async () => {
  const { issues } = await check('<div class="size-patch bg-tag bg-tag bg-[#abc] bg-ink"></div>');
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /bg-ink overrides bg-tag.*--color-tag/);
});

test("a later layer list can retain a Token and lose another", async () => {
  const { issues } = await check(`<div class="size-patch bg-tag bg-[var(--color-tag),#fff]
    border-[1px_var(--color-ink),2px_var(--color-tag)] border-[3px_var(--color-tag)]"></div>`);
  assert.equal(issues.length, 1);
  assert.match(issues[0].message, /border-\[3px_var\(--color-tag\)\] overrides border-\[.*keep --color-ink bound here/);
});

test("check reports a shared variant declaration once at its own class attribute", async () => {
  const { issues } = await check('<sp-use component="Tag"></sp-use>', `<sp-component name="Tag" props="Tone: main | side; Size: large | small">
    <div class="size-patch bg-ink"></div>
    <sp-variant when="Tone: side" class="bg-tag bg-none"></sp-variant>
  </sp-component>`);
  assert.equal(issues.length, 1);
  assert.equal(issues[0].file, "components/Tag.html");
  assert.equal(issues[0].line, 3);
  assert.match(issues[0].message, /bg-none overrides bg-tag.*--color-tag/);
});

test("a stroke Token restored by separate width and color classes remains bound", async () => {
  const { issues, values } = await check('<div class="size-patch border-[1px_var(--color-tag)] border-edge border-tag"></div>');
  assert.deepEqual(issues, []);
  assert.equal(tokenUseCounts(values.values()).get("color-tag"), 1);
});

test("border-none clears a stroke even if another color follows it", async () => {
  const { issues } = await check('<div class="size-patch border-tag border-none border-ink"></div>');
  assert.equal(issues.length, 2);
  assert.match(issues[0].message, /border-none overrides border-tag.*--color-tag/);
  assert.match(issues[1].message, /border-none overrides border-ink.*--color-ink/);
});

test("border-none also suppresses later Token classes until a stroke list replaces it", async () => {
  const { issues, values } = await check(`<div class="size-patch border-none border-tag border-edge"></div>
    <div class="size-patch border-none border-tag border-[1px_var(--color-tag)]"></div>`);
  assert.equal(issues.length, 2);
  assert.match(issues[0].message, /border-none overrides border-tag.*--color-tag/);
  assert.match(issues[1].message, /border-none overrides border-edge.*--border-edge/);
  assert.equal(tokenUseCounts(values.values()).get("color-tag"), 1);
});

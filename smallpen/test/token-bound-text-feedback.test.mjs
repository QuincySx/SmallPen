import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decodePackageFiles, encodePackage, loadPackageFromValues } from "@smallpen/core";
import { nodeOf, pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const files = (content, component) => new Map([
  ["index.html", '<!doctype html><html><head><title>Text</title><meta name="smallpen:package-id" content="pkg_text"></head><body></body></html>'],
  ["tokens.css", ':root { --string-title: "Room"; --string-action: "Book"; --color-ink: #223344; }'],
  ["pages/Home.html", pageHtml(`<body>\n${content}\n</body>`)],
  ...(component ? [["components/Card.html", component]] : []),
]);

test("check points to the first ignored inline tag and explains how to style a bound paragraph", async t => {
  const root = await mkdtemp(join(tmpdir(), "smallpen-bound-text-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Room.smallpen"), Object.fromEntries(files(`  <p data-text="title" class="text-ink">
    <span class="font-bold">Use</span><br><span class="text-ink">this room</span>
  </p>`)));
  const result = spawnSync(process.execPath, [cli, "check", path, "--json", "--stdout"], {
    encoding: "utf8",
    timeout: 15000,
    env: { ...process.env, HOME: root, TMPDIR: root, SMALLPEN_NO_DAEMON: "1", SMALLPEN_HISTORY_CACHE_DIR: join(root, "history") },
  });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  const { issues } = JSON.parse(result.stdout);
  assert.deepEqual(issues.map(({ file, line, column, severity, code }) => [file, line, column, severity, code]), [
    ["pages/Home.html", 10, 5, "warning", "ignored_text_markup"],
  ]);
  assert.match(issues[0].message, /data-text="title".*--string-title/);
  assert.match(issues[0].message, /<span>.*<p>.*remove data-text/i);
});

test("bound text keeps its Token and ignores inline breaks without warning about plain notes or saved HTML", async () => {
  const { issues, values } = await decodePackageFiles(files(`  <p data-name="Title" data-text="title">Use<br>this room</p>
  <p data-name="Action" data-text="action">Description only</p>
  <p data-name="Empty" data-text="title"></p>
  <p data-name="Styled"><span class="font-bold">Styled</span></p>`));
  assert.deepEqual(issues.map(issue => issue.code), ["ignored_text_markup"]);
  assert.match(issues[0].message, /<br>/);
  const home = values.get("pages/Home").presentations[0];
  const title = nodeOf(home, "Title");
  assert.equal(title.text, "Room");
  assert.ok(title.tokenBindings.text);
  assert.equal(title.textBlocks, undefined);
  assert.equal(nodeOf(home, "Action").text, "Book");
  assert.ok(nodeOf(home, "Styled").textBlocks);
  const snapshot = await loadPackageFromValues("memory://room.smallpen", values);
  assert.deepEqual((await decodePackageFiles(encodePackage(snapshot).files)).issues, []);
});

test("component and variant text markup warns once per source paragraph across variant combinations", async () => {
  const { issues, values } = await decodePackageFiles(files("", `<sp-component name="Card" props="State: idle | busy; Size: sm | lg">
  <div class="w-[180px] h-[64px]">
    <p data-name="Label" data-text="title">
      <span class="font-bold">Title</span>
    </p>
  </div>
  <sp-variant when="State: busy">
    <p data-name="Label" data-text="action">
      <span class="italic">Action</span>
    </p>
  </sp-variant>
</sp-component>`));
  assert.deepEqual(issues.map(({ file, line, severity, code }) => [file, line, severity, code]), [
    ["components/Card.html", 4, "warning", "ignored_text_markup"],
    ["components/Card.html", 9, "warning", "ignored_text_markup"],
  ]);
  assert.match(issues[1].message, /--string-action/);
  const { variants } = values.get("components/Card.html").componentSets[0];
  assert.deepEqual(variants.map(variant => nodeOf(variant, "Label").text).sort(), ["Book", "Book", "Room", "Room"]);
});

test("a bound instance override treats inline tags as text markup and keeps its Token", async () => {
  const { issues, values } = await decodePackageFiles(files(`  <sp-use component="Card" data-name="Copy">
    <p data-name="Label" data-text="action">
      <span class="italic">Choose</span><br>this
    </p>
  </sp-use>`, `<sp-component name="Card">
  <div class="w-[180px] h-[64px]"><p data-name="Label">Title</p></div>
</sp-component>`));
  assert.deepEqual(issues.map(({ file, line, severity, code }) => [file, line, severity, code]), [
    ["pages/Home.html", 11, "warning", "ignored_text_markup"],
  ]);
  const copy = nodeOf(values.get("pages/Home").presentations[0], "Copy");
  const { variants } = values.get("components/Card.html").componentSets[0];
  const label = nodeOf(variants[0], "Label").id;
  assert.equal(copy.instance.overrides[`${label}:text`], "Book");
  assert.ok(copy.instance.overrides[`${label}:tokenBindings`].text);
});

test("unknown string Tokens retain their error and paragraph ignores suppress only the requested warning", async () => {
  const { issues } = await decodePackageFiles(files(`  <!-- smallpen-ignore ignored_text_markup -->
  <p data-text="title"><span class="font-bold">Note</span></p>
  <p data-text="missing"><span class="italic">Missing</span></p>`));
  assert.deepEqual(issues.map(({ severity, code }) => [severity, code]), [["error", "unknown_token"]]);
});

test("a string binding on an instance override still validates the paragraph content", async () => {
  const { issues } = await decodePackageFiles(files(`  <sp-use component="Card">
    <p data-name="Label" data-text="action"><strong>Choose</strong></p>
  </sp-use>`, `<sp-component name="Card">
  <div class="w-[180px] h-[64px]"><p data-name="Label">Title</p></div>
</sp-component>`));
  assert.deepEqual(issues.map(({ severity, code }) => [severity, code]), [["error", "unknown_element"]]);
  assert.match(issues[0].message, /<strong>/);
});

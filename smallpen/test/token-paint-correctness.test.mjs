import assert from "node:assert/strict";
import test from "node:test";
import { PNG } from "pngjs";

import {
  applyEffectiveTokenBindings,
  decodePackageFiles,
  encodePackage,
  loadPackageFromValues,
  prepareOperationBatch,
  projectEffectiveSnapshot,
  selectTokenThemes,
} from "@smallpen/core";
import { createEvidence } from "@smallpen/local-package";
import { compilePenpotChanges } from "@smallpen/penpot-adapter";
import { nodeOf, pageHtml, presentationOf } from "./helpers/named.mjs";

function sampleFiles(content, light, dark) {
  return new Map([
    ["index.html", `<!doctype html>
<html data-mode="light">
<head><meta charset="utf-8"><title>Paint</title><meta name="smallpen:package-id" content="pkg_paint"></head>
<body></body>
</html>`],
    ["tokens.css", `:root { ${light} }
:root[data-mode="light"] {}
:root[data-mode="dark"] { ${dark} }`],
    ["pages/Home.html", pageHtml(`<body class="w-[160px] h-[60px] bg-[#ffffff]">${content}</body>`)],
  ]);
}

async function sample(content, light, dark) {
  const { values, issues } = await decodePackageFiles(sampleFiles(content, light, dark));
  assert.deepEqual(issues.filter(issue => issue.severity === "error"), []);
  return loadPackageFromValues("memory://paint.smallpen", values);
}

function theme(product, mode) {
  return selectTokenThemes({ product }, [`mode/${mode}`]).product;
}

async function pixels(product) {
  const { render } = await createEvidence(product, { scale: 1, selector: { viewFormat: "screenshot" } });
  const { width, data } = PNG.sync.read(Buffer.from(render.bytes));
  return (x, y) => data.toString("hex", (y * width + x) * 4, (y * width + x) * 4 + 4);
}

const swatches = `
  <div data-name="Outline" class="left-[10px] top-[10px] w-[40px] h-[40px] border-[10px] border-shade"></div>
  <div data-name="Fill" class="left-[60px] top-[10px] w-[40px] h-[40px] bg-shade"></div>
  <div data-name="Stack" class="left-[110px] top-[10px] w-[40px] h-[40px] bg-[var(--color-shade),#ffffff]"></div>`;

test("reserved classes warn at each use that would silently bypass a matching Token", async () => {
  const content = `
    <div class="w-[40px] h-[40px] border-[6px] border-hidden bg-hidden"></div>
    <div class="flex w-[40px] h-[40px]"><p class="text-left w-full">Left</p></div>
    <div class="w-[40px] h-[40px] border-[6px_var(--color-hidden)_inside] bg-left"></div>`;
  const { issues } = await decodePackageFiles(sampleFiles(content,
    "--color-hidden: #5500aa; --color-left: #123456; --size-full: 20px;", ""));
  assert.deepEqual(issues.filter(issue => issue.severity === "error"), []);
  const warnings = issues.filter(issue => issue.code === "token_class_shadowed");
  assert.equal(warnings.length, 3, JSON.stringify(issues));
  for (const [index, [name, token]] of [["border-hidden", "--color-hidden"], ["text-left", "--color-left"], ["w-full", "--size-full"]].entries()) {
    const warning = warnings[index];
    assert.equal(warning.severity, "warning");
    assert.equal(warning.file, "pages/Home.html");
    assert.ok(warning.line > 0 && warning.column > 0);
    assert.ok(warning.message.includes(name) && warning.message.includes(token));
    assert.match(warning.message, /rename/i);
  }
});

for (const [name, light, dark, first, second] of [
  ["translucent to opaque", "#ff000080", "#0000ff", "ff7f7fff", "0000ffff"],
  ["transparent to opaque", "#ff000000", "#0000ff", "ffffffff", "0000ffff"],
  ["opaque to translucent", "#0000ff", "#ff000080", "0000ffff", "ff7f7fff"],
]) {
  test(`a color Token contributes alpha once to borders and fills, ${name}`, async () => {
    const product = await sample(swatches, `--color-shade: ${light};`, `--color-shade: ${dark};`);
    const changed = theme(product, "dark");
    const colors = async current => {
      const at = await pixels(current);
      return [at(15, 30), at(80, 30), at(130, 30)];
    };
    assert.deepEqual(await colors(product), [first, first, first]);
    assert.deepEqual(await colors(changed), [second, second, second]);
    assert.deepEqual(await colors(theme(changed, "light")), [first, first, first]);
  });
}

test("bound colors keep explicit paint and node opacities separate from the selected color", async () => {
  const product = await sample(`
    <p data-name="Label" class="text-shade">Label</p>
    <div data-name="Edges" class="w-[40px] h-[40px] border-[2px_#111111,3px_var(--color-shade)_outside]"></div>`,
    "--color-shade: #ff000080;", "--color-shade: #0000ff;");
  const screen = presentationOf(product, "Home");
  const label = nodeOf(screen, "Label");
  const edges = nodeOf(screen, "Edges");
  const dark = theme(product, "dark");
  const stroke = applyEffectiveTokenBindings(edges, dark).strokes[1];
  assert.equal(stroke.color, "#0000ff");
  assert.equal(stroke.opacity ?? 1, 1);
  label.fills[0].opacity = 0.25;
  label.opacity = 0.6;
  const bound = applyEffectiveTokenBindings(label, dark);
  assert.equal(bound.opacity, 0.6);
  assert.deepEqual(bound.fills, [{ type: "solid", color: "#0000ff", opacity: 0.25 }]);
});

test("a stroke can start at zero width and appear on one or all sides when the theme changes", async () => {
  const product = await sample(`
    <div data-name="All" class="left-[10px] top-[10px] w-[40px] h-[40px] border-card border-shade"></div>
    <div data-name="Bottom" class="left-[60px] top-[10px] w-[40px] h-[40px] border-b-card border-shade"></div>
    <div data-name="None" class="left-[110px] top-[10px] w-[40px] h-[40px] border-0 border-shade"></div>`,
    "--color-shade: #0000ff; --border-card: 0px;", "--border-card: 3px;");
  const at = await pixels(product);
  assert.deepEqual([at(11, 30), at(80, 48), at(111, 30)], ["ffffffff", "ffffffff", "ffffffff"]);
  const changed = theme(product, "dark");
  const dark = await pixels(changed);
  assert.deepEqual([dark(11, 30), dark(80, 48), dark(61, 30), dark(111, 30)],
    ["0000ffff", "0000ffff", "ffffffff", "ffffffff"]);
  const restored = await pixels(theme(changed, "light"));
  assert.deepEqual([restored(11, 30), restored(80, 48)], ["ffffffff", "ffffffff"]);
  const page = encodePackage(product).files.get("pages/Home.html");
  assert.match(page, /border-card border-shade/);
  assert.match(page, /border-b-card border-shade/);
  assert.match(page, /border-0 border-shade/);
});

test("a type Token switches italic and optional metrics without overwriting explicit text classes", async () => {
  const product = await sample(`
    <p data-name="Title" class="type-title">Title</p>
    <p data-name="Plain" class="type-title not-italic">Plain</p>
    <p data-name="Emphasis" class="italic type-title leading-[30px]">Emphasis</p>`,
    '--type-title: italic 600 20px/1.3 "Source Sans Pro"; --type-title--tracking: 2px;',
    '--type-title: 600 20px "Source Sans Pro";');
  const dark = theme(product, "dark");
  const style = (snapshot, name) => nodeOf(presentationOf(snapshot, "Home"), name).textStyle;
  assert.equal(style(product, "Title").fontStyle, "italic");
  assert.equal(style(product, "Title").letterSpacing, 2);
  const unstyled = projectEffectiveSnapshot(dark);
  assert.equal(style(unstyled, "Title").fontStyle ?? "normal", "normal");
  assert.equal(style(unstyled, "Title").lineHeight, undefined);
  assert.equal(style(unstyled, "Title").letterSpacing, undefined);
  assert.equal(style(unstyled, "Emphasis").fontStyle, "italic");
  assert.equal(style(unstyled, "Emphasis").lineHeight, 1.5);
  const restored = projectEffectiveSnapshot(theme(dark, "light"));
  assert.equal(style(restored, "Title").fontStyle, "italic");
  assert.equal(style(restored, "Plain").fontStyle, "normal");
  const page = encodePackage(product).files.get("pages/Home.html");
  assert.match(page, /class="type-title">Title/);
  assert.match(page, /class="type-title not-italic">Plain/);
  assert.match(page, /class="type-title leading-\[30px\] italic">Emphasis/);
});

test("only a span with its own Token classes warns about static text styling", async () => {
  const { issues } = await decodePackageFiles(sampleFiles(`
    <p class="text-shade type-title"><span>Inherited</span><span class="italic text-[#111111]">Literal</span></p>
    <p><span class="text-shade type-title">Bound<br>words</span></p>`,
    '--color-shade: #ff0000; --type-title: 600 20px/1.2 "Source Sans Pro";',
    '--color-shade: #0000ff; --type-title: 600 30px/1.2 "Source Sans Pro";'));
  assert.deepEqual(issues.map(({ file, line, severity, code }) => [file, line, severity, code]), [
    ["pages/Home.html", 10, "warning", "static_span_token"],
  ]);
  assert.match(issues[0].message, /--color-shade/);
  assert.match(issues[0].message, /--type-title/);
  assert.match(issues[0].message, /default theme.*<p>/);
});

test("an editor font-style override stays explicit on save and across theme changes", async () => {
  const product = await sample('<p data-name="Title" class="type-title">Title</p>',
    '--type-title: italic 600 20px "Source Sans Pro";',
    '--type-title: 600 20px "Source Sans Pro";');
  const title = nodeOf(presentationOf(product, "Home"), "Title");
  const [id] = Object.entries(product.runtime.reverseNodes).find(([, item]) => item.nodeId === title.id);
  const batch = compilePenpotChanges(product, {
    commitId: "pin-italic",
    changes: [{ id, type: "mod-obj", operations: [
      { type: "set", attr: "typography-overrides", val: ["font-style"] },
    ] }],
  });
  assert.deepEqual(batch.operations[0]?.changes["typography-overrides"], ["fontStyle"]);
  const { snapshot } = await prepareOperationBatch(product, batch);
  assert.match(encodePackage(snapshot).files.get("pages/Home.html"), /class="type-title italic">Title/);
  const dark = projectEffectiveSnapshot(theme(snapshot, "dark"));
  assert.equal(nodeOf(presentationOf(dark, "Home"), "Title").textStyle.fontStyle, "italic");
});

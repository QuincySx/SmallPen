import assert from "node:assert/strict";
import test from "node:test";
import { PNG } from "pngjs";
import {
  checkPackageFiles,
  encodePackage,
  projectEffectiveSnapshot,
  selectTokenThemes,
} from "@smallpen/core";
import { createEvidence } from "@smallpen/local-package";
import { nodeOf, pageHtml, presentationOf } from "./helpers/named.mjs";

const rows = [
  ["Slash", "text-sm/6 tracking-wide"],
  ["Fixed", "leading-[24px] text-sm tracking-[0.2em]"],
  ["Style", "type-body leading-6 -tracking-wide"],
  ["Ratio", "text-sm leading-[1.5] tracking-[2px]"],
  ["Precise", "text-sm leading-[1.3125]"],
  ["Default", "text-sm"],
  ["Literal", "text-[12px] leading-[24px] tracking-[0.2em]"],
];

async function sample(files) {
  const result = await checkPackageFiles(files ?? new Map([
    ["index.html", '<!doctype html><html data-mode="large"><head><title>Units</title><meta name="smallpen:package-id" content="pkg_units"></head><body></body></html>'],
    ["tokens.css", `:root[data-mode="large"] { --text-sm: 16px; --type-body: 400 16px/1.4 "Source Sans Pro"; }
      :root[data-mode="small"] { --text-sm: 12px; --type-body: 400 12px/1.1 "Source Sans Pro"; }`],
    ["pages/Home.html", pageHtml(`<body class="w-[840px] h-[100px] bg-[#ffffff]">
      ${rows.map(([name, style], i) => `<p data-name="${name}" class="left-[${i * 120}px] w-[110px] ${style}">Sample<br>Sample<br>Sample</p>`).join("\n")}
    </body>`)],
  ]));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  return result.snapshot;
}

const theme = (product, option) => selectTokenThemes({ product }, ["mode/" + option]).product;
function styles(product) {
  const page = presentationOf(projectEffectiveSnapshot(product), "Home");
  return Object.fromEntries(rows.map(([name]) => [name, nodeOf(page, name).textStyle]));
}

test("font size and typography themes preserve fixed leading and relative tracking", async () => {
  const product = await sample();
  const initial = styles(product);
  assert.equal(initial.Fixed.lineHeight, 1.5);
  assert.equal(initial.Fixed.letterSpacing, 3.2);
  const small = theme(product, "small");
  const selected = styles(small);
  for (const name of ["Slash", "Fixed", "Style"]) {
    assert.equal(selected[name].fontSize, 12);
    assert.equal(selected[name].lineHeight, 2, name);
  }
  assert.equal(selected.Slash.letterSpacing, 0.3);
  assert.equal(selected.Fixed.letterSpacing, 2.4);
  assert.equal(selected.Style.letterSpacing, -0.3);
  assert.equal(selected.Ratio.lineHeight, 1.5);
  assert.equal(selected.Ratio.letterSpacing, 2);
  assert.deepEqual(selected.Default, { fontSize: 12 });
  assert.deepEqual(selected.Literal, { fontSize: 12, lineHeight: 2, letterSpacing: 2.4 });
  assert.deepEqual(styles(theme(small, "large")), initial);
});

test("writing a themed text preserves its px, em and unitless classes on reopen", async () => {
  const product = await sample();
  const { files } = encodePackage(product);
  const page = files.get("pages/Home.html");
  assert.match(page, /leading-\[24px\]/);
  assert.match(page, /tracking-\[0\.2em\]/);
  assert.match(page, /leading-\[1\.3125\]/);
  const reopened = await sample(files);
  for (const mode of ["large", "small"])
    assert.deepEqual(styles(theme(reopened, mode)), styles(theme(product, mode)));
  assert.equal(encodePackage(reopened).files.get("pages/Home.html"), page);
});

test("an edited ratio or absolute tracking overrides the units of the original class", async () => {
  const product = await sample();
  const page = presentationOf(product, "Home");
  Object.assign(nodeOf(page, "Fixed").textStyle, { lineHeight: 1.75, letterSpacing: 1.2 });
  const old = nodeOf(page, "Slash").textStyle;
  delete old.lineHeightPx;
  delete old.letterSpacingEm;
  const reopened = await sample(encodePackage(product).files);
  for (const current of [product, reopened]) {
    const selected = styles(theme(current, "small"));
    assert.equal(selected.Fixed.lineHeight, 1.75);
    assert.equal(selected.Fixed.letterSpacing, 1.2);
    assert.equal(selected.Slash.lineHeight, 1.5);
    assert.equal(selected.Slash.letterSpacing, 0.4);
  }
});

test("a themed paragraph renders like the same fixed CSS text at the selected size", async () => {
  const product = theme(await sample(), "small");
  const { render } = await createEvidence(product, { scale: 1, selector: { viewFormat: "screenshot" } });
  const { width, data } = PNG.sync.read(Buffer.from(render.bytes));
  const ink = [];
  for (let y = 0; y < 90; y++) {
    const row = column => {
      const start = (y * width + column * 120) * 4;
      return data.subarray(start, start + 110 * 4);
    };
    assert.ok(row(1).equals(row(6)), `row ${y}`);
    if (row(1).some(value => value < 255)) ink.push(y);
  }
  const starts = ink.filter((y, i) => !i || ink[i - 1] + 1 !== y);
  assert.deepEqual(starts.map(y => y - starts[0]), [0, 24, 48]);
});

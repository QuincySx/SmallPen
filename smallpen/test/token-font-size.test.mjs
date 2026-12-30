import assert from "node:assert/strict";
import test from "node:test";
import {
  applyEffectiveTokenBindings,
  checkPackageFiles,
  encodePackage,
  listEffectiveTokens,
  projectEffectiveSnapshot,
  selectTokenThemes,
  tokenValueMatchesType,
} from "@smallpen/core";
import { resolveTextUnits } from "../packages/core/src/text-units.mjs";
import { nodeOf, pageHtml, presentationOf } from "./helpers/named.mjs";

function sample(css, classes = "text-label leading-[24px]") {
  return checkPackageFiles(new Map([
    ["index.html", '<!doctype html><html><head><title>Size</title><meta name="smallpen:package-id" content="pkg_size"></head><body></body></html>'],
    ["tokens.css", css],
    ["pages/Home.html", pageHtml(`<body><p data-name="Label" class="${classes}">Hello</p></body>`)],
  ]));
}

test("zero font sizes fail at their declaration, including inactive options and alias targets", async () => {
  for (const size of ["0", "0px", "-0px", "-1px", "0." + "0".repeat(330) + "1px"]) {
    const direct = await sample(`:root { --text-label: ${size}; }`);
    const alias = await sample(`:root { --text-label: var(--text-base); }
      :root[data-mode="day"] { --text-base: 16px; }
      :root[data-mode="night"] { --text-base: ${size}; }`);
    for (const [result, line] of [[direct, 1], [alias, 3]]) {
      assert.equal(result.ok, false);
      const issue = result.issues.find(item => item.code === "invalid_token_value");
      assert.equal(issue?.file, "tokens.css", JSON.stringify(result.issues));
      assert.equal(issue.line, line);
      assert.match(issue.message, /positive/);
    }
  }
  const literal = await sample(":root {}", "text-[0px] leading-[24px]");
  assert.ok(literal.issues.some(issue => issue.file === "pages/Home.html" && issue.code === "invalid_literal"));
});

test("font sizes must be positive while other zero-valued Tokens still round trip", async () => {
  for (const size of [0, -1, Infinity, NaN]) {
    assert.equal(tokenValueMatchesType(size, "font-size"), false);
    assert.equal(tokenValueMatchesType({ fontFamily: "Test", fontSize: size, fontWeight: 400 }, "typography"), false);
  }
  for (const type of ["opacity", "spacing", "sizing", "border-radius", "stroke-width", "letter-spacing", "number"])
    assert.equal(tokenValueMatchesType(0, type), true, type);
  const original = await sample(`:root {
    --text-label: var(--text-size); --opacity-dim: 0; --spacing-gap: 0; --size-side: 0;
    --radius-item: 0; --border-rule: 0; --tracking-space: 0;
  }
  :root[data-mode="day"] { --text-size: 12.5px; }
  :root[data-mode="night"] { --text-size: 0.000001px; }`);
  assert.equal(original.ok, true, JSON.stringify(original.issues));
  const reopened = await checkPackageFiles(encodePackage(original.snapshot).files);
  for (const { snapshot } of [original, reopened]) {
    const { product } = selectTokenThemes({ product: snapshot }, ["mode/night"]);
    for (const { token, value } of listEffectiveTokens(product))
      assert.equal(value, token.path.startsWith("text-") ? 0.000001 : 0);
    const { textStyle } = nodeOf(presentationOf(projectEffectiveSnapshot(product), "Home"), "Label");
    assert.equal(textStyle.lineHeight, 24000000);
  }
});

test("unit conversion never emits an infinite metric when a font size is zero or extremely small", () => {
  for (const size of [0, -1, Number.MIN_VALUE]) {
    assert.throws(() => resolveTextUnits({ fontSize: size }, { lineHeightPx: 24 }), { code: "invalid_text_style" });
  }
  const style = { fontSize: 1e-306 };
  resolveTextUnits(style, { lineHeightPx: 24 });
  assert.equal(style.lineHeight, 24 / style.fontSize);
});

test("legacy number bindings can supply a zero width but never a zero font size", () => {
  const token = { assetId: "tok_size", packageId: "pkg_size" };
  const options = { resolveToken: () => ({ token: { type: "number" }, value: 0 }) };
  const bind = field => applyEffectiveTokenBindings({ tokenBindings: { [field]: token } }, {}, options);
  assert.equal(bind("width").width, 0);
  assert.throws(() => bind("fontSize"), { code: "invalid_text_style" });
});

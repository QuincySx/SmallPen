import assert from "node:assert/strict";
import test from "node:test";

import { checkPackageFiles, projectEffectiveSnapshot, selectTokenThemes } from "@smallpen/core";
import { resolveClass } from "../packages/core/src/html-format/vocabulary.mjs";
import { nodeOf, pageHtml, presentationOf } from "./helpers/named.mjs";

function sample(background, light = "", dark = "") {
  return checkPackageFiles(new Map([
    ["index.html", '<!doctype html><html data-mode="light"><head><title>Paint</title><meta name="smallpen:package-id" content="pkg_paint"></head><body></body></html>'],
    ["tokens.css", `:root[data-mode="light"] { --color-tag: #2563eb; --color-ink: #112233; ${light} }
      :root[data-mode="dark"] { --color-tag: #fbbf24; --color-ink: #ddeeff; ${dark} }`],
    ["pages/Home.html", pageHtml(`<body><div data-name="Tag" class="w-12 h-10 ${background}"></div></body>`)],
  ]));
}

function fills(snapshot, mode) {
  const { product } = selectTokenThemes({ product: snapshot }, [`mode/${mode}`]);
  return nodeOf(presentationOf(projectEffectiveSnapshot(product), "Home"), "Tag").fills;
}

test("a slash opacity suffix suggests a valid color Token with an alpha byte in each theme", async () => {
  const { issues } = await sample("bg-tag/50");
  const [issue] = issues;
  assert.equal(issue.code, "invalid_literal");
  assert.equal(issue.file, "pages/Home.html");
  assert.match(issue.message, /bg-tag\/50.*opacity/i);
  assert.match(issue.message, /Token names.*\//);
  assert.match(issue.message, /each theme/i);
  assert.match(issue.message, /alpha/i);
  assert.doesNotMatch(issue.message, /--color-tag\/50/);
  assert.match(issue.message, /--color-alpha-50-tag: #2563eb80;/);
  assert.match(issue.message, /bg-alpha-50-tag/);

  const result = await sample("bg-alpha-50-tag", "--color-alpha-50-tag: #2563eb80;", "--color-alpha-50-tag: #fbbf2480;");
  assert.deepEqual(result.issues, []);
  assert.equal(fills(result.snapshot, "light")[0].color, "#2563eb80");
  assert.equal(fills(result.snapshot, "dark")[0].color, "#fbbf2480");
});

for (const slash of ["/", "\\/"]) {
  test(`a color declaration with ${slash}25 suggests a valid name and alpha value`, async () => {
    const { issues } = await sample("bg-tag", `--color-tag${slash}25: #2563eb40;`);
    const issue = issues.find(item => item.code === "invalid_token_name");
    assert.match(issue.message, /--color-alpha-25-tag: #2563eb40;/);
  });
}

test("a color before a slash gets an opacity hint while text size and leading keep their meaning", () => {
  const tokens = new Map([["color-tag", { type: "color" }]]);
  assert.match(resolveClass("text-tag/25", tokens).error.message, /text-alpha-25-tag/);
  assert.deepEqual(resolveClass("text-sm/6", tokens).slots.map(([slot]) => slot), ["text", "lineHeight"]);
});

test("named colors, fractional widths and missing Tokens keep their own resolution", () => {
  const tokens = new Map();
  assert.equal(resolveClass("bg-white", tokens).slots[0][1].color, "#ffffff");
  assert.match(resolveClass("w-1/2", tokens).error.message, /percent sizes/);
  assert.equal(resolveClass("bg-missing", tokens).error.code, "unknown_token");
});

test("the opacity example uses the declared RGB before the default color", async () => {
  const { issues } = await sample("bg-white/50", "--color-white: #fffdfa;", "--color-white: #fbfffa;");
  assert.match(issues[0].message, /--color-alpha-50-white: #fffdfa80;/);
  assert.match(resolveClass("bg-white/50", new Map()).error.message, /--color-alpha-50-white: #ffffff80;/);
});

test("the suggested border color does not resolve as a side width", () => {
  const tokens = new Map([["color-t", { type: "color" }]]);
  const { error } = resolveClass("border-t/50", tokens);
  const name = /--color-([a-z0-9-]+):/.exec(error.message)[1];
  assert.ok(error.message.includes(`border-${name}`));
  const repaired = new Map([[`color-${name}`, { type: "color" }]]);
  assert.deepEqual(resolveClass(`border-${name}`, repaired).slots, [["border", { token: `color-${name}`, tokenType: "color" }]]);
});

test("a gradient with variable stops suggests a working themed layer under literal hex stops", async () => {
  const { issues } = await sample("bg-[linear-gradient(to_right,var(--color-tag),var(--color-ink))]");
  const [issue] = issues;
  assert.equal(issue.code, "invalid_literal");
  assert.match(issue.message, /gradient stops.*hex/i);
  assert.match(issue.message, /var\(\).*layer/i);
  const example = "bg-[linear-gradient(to_right,#00000000,#00000080),var(--color-tag)]";
  assert.ok(issue.message.includes(example), issue.message);

  const result = await sample(example);
  assert.deepEqual(result.issues, []);
  const light = fills(result.snapshot, "light");
  const dark = fills(result.snapshot, "dark");
  assert.deepEqual(light[0].stops.map(stop => stop.opacity), [0, 0.5]);
  assert.deepEqual(light[0], dark[0]);
  assert.equal(light[1].color, "#2563eb");
  assert.equal(dark[1].color, "#fbbf24");
});

test("a missing variable in a radial stop gets a self-contained gradient example", () => {
  const tokens = new Map();
  const { error } = resolveClass("bg-[radial-gradient(var(--color-missing),#fff)]", tokens);
  const example = "bg-[radial-gradient(#00000000,#00000080)]";
  assert.ok(error.message.includes(example), error.message);
  assert.equal(resolveClass(example, tokens).slots[0][1].gradient.type, "radial-gradient");
});

test("a variable in its own layer keeps its missing Token error", () => {
  const { error } = resolveClass("bg-[radial-gradient(#000,#fff),var(--color-missing)]", new Map());
  assert.equal(error.code, "unknown_token");
  assert.match(error.message, /no Token --color-missing/);
});

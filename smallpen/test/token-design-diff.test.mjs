import assert from "node:assert/strict";
import test from "node:test";
import { checkPackageFiles, designChanges, listEffectiveTokens, selectTokenThemes } from "@smallpen/core";
import { pageHtml } from "./helpers/named.mjs";

async function sample(css, body, attrs = "") {
  const result = await checkPackageFiles(new Map([
    ["index.html", `<!doctype html><html ${attrs}><head><title>Diff</title><meta name="smallpen:package-id" content="pkg_diff"></head><body></body></html>`],
    ["tokens.css", css],
    ...(body ? [["pages/Home.html", pageHtml(body)]] : []),
  ]));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  return result.snapshot;
}

test("an alias can change only under two non-default options together", async () => {
  const css = `:root[data-brand="alpha"] { --color-lefty: #112233; --color-righty: #112233; }
    :root[data-brand="beta"] { --color-lefty: #ff0000; --color-righty: #00ff00; }
    :root[data-mode="light"] { --color-action: #444444; }
    :root[data-mode="dark"] { --color-action: var(--color-lefty); }`;
  const before = await sample(css);
  const after = await sample(css.replace("var(--color-lefty)", "var(--color-righty)"));
  const value = (product) => {
    const view = selectTokenThemes({ product }, ["brand/beta", "mode/dark"]);
    return listEffectiveTokens(view.product).find(({ token }) => token.path === "color-action").value;
  };
  assert.equal(value(before), "#ff0000");
  assert.equal(value(after), "#00ff00");
  const changes = designChanges(before, after);
  assert.deepEqual(changes, [{
    kind: "token", name: "color-action", change: "changed",
    detail: "mode/dark alias var(--color-lefty) → var(--color-righty)",
  }]);
  assert.deepEqual(designChanges(before, after), changes);
  assert.deepEqual(designChanges(before, before), []);
});

test("replacing an alias with the same literal text is a definition change", async () => {
  const css = ':root { --string-user: "{string-user}"; --string-title: var(--string-user); }';
  const before = await sample(css);
  const after = await sample(css.replace("var(--string-user)", '"{string-user}"'));
  assert.deepEqual(designChanges(before, after), [{
    kind: "token", name: "string-title", change: "changed", detail: "base alias var(--string-user) → none",
  }]);
  assert.deepEqual(designChanges(after, before), [{
    kind: "token", name: "string-title", change: "changed", detail: "base alias none → var(--string-user)",
  }]);
});

const day = ':root[data-mode="day"] { --color-ink: #0000ff; }';
const night = ':root[data-mode="night"] { --color-ink: #ff0000; }';
const label = '<body class="w-[240px] h-[120px]"><p data-name="Label" class="text-ink">Sample</p></body>';
const switched = { kind: "theme", name: "mode", change: "changed", detail: "default mode/day → mode/night" };

test("a new default is a theme change, with no edits to named values or page bindings", async () => {
  const before = await sample(day + night, label);
  const reordered = await sample(night + day, label);
  const explicit = await sample(day + night, label, 'data-mode="night"');
  assert.deepEqual(designChanges(before, reordered), [switched]);
  assert.deepEqual(designChanges(before, explicit), [switched]);
  assert.deepEqual(designChanges(explicit, reordered), []);
  const preview = selectTokenThemes({ product: before }, ["mode/night"]);
  assert.deepEqual(designChanges(before, preview.product), []);
});

test("changing the default alongside a named value still reports that named edit", async () => {
  const before = await sample(day + night, label);
  const after = await sample(night.replace("#ff0000", "#771122") + day, label);
  assert.deepEqual(designChanges(before, after), [
    switched,
    { kind: "token", name: "color-ink", change: "changed", detail: "mode/night #ff0000 → #771122" },
  ]);
});

test("adding or removing the default does not attribute its value to another option", async () => {
  const before = await sample(day, label);
  const after = await sample(night + day, label);
  const findInk = (a, b) => designChanges(a, b).find(row => row.name === "color-ink").detail;
  assert.equal(findInk(before, after), "mode/night none → #ff0000");
  assert.equal(findInk(after, before), "mode/night #ff0000 → none");
});

test("an alias missing from every single-option preview can still change", async () => {
  const css = `:root[data-brand="alpha"] { --color-paper: #ffffff; }
    :root[data-brand="beta"] { --color-lefty: #ff0000; --color-righty: #00ff00; }
    :root[data-mode="light"] { --color-border: #444444; }
    :root[data-mode="dark"] { --color-action: var(--color-lefty); }`;
  const before = await sample(css);
  const after = await sample(css.replace("var(--color-lefty)", "var(--color-righty)"));
  assert.deepEqual(designChanges(before, after), [{
    kind: "token", name: "color-action", change: "changed",
    detail: "mode/dark alias var(--color-lefty) → var(--color-righty)",
  }]);
});

const shared = `:root { --color-ink: #333333; --color-mid: var(--color-ink);
  --color-view: var(--color-mid); --color-red: #ff0000; --color-green: #00ff00; }`;
const mode = `:root[data-mode="light"] { --color-border: #111111; }
  :root[data-mode="dark"] { --color-ink: var(--color-red); --color-border: #bbbbbb; }`;
const brand = `:root[data-brand="alpha"] { --color-mark: #ff0000; }
  :root[data-brand="beta"] { --color-ink: var(--color-green); --color-mark: #0000ff; }`;

test("moving competing groups reports a changed winner outside all single-option previews", async () => {
  const before = await sample(shared + mode + brand);
  const after = await sample(shared + brand + mode);
  const value = (product, themes) => {
    const view = selectTokenThemes({ product }, themes);
    return listEffectiveTokens(view.product).find(({ token }) => token.path === "color-view").value;
  };
  for (const themes of [[], ["mode/dark"], ["brand/beta"]])
    assert.equal(value(before, themes), value(after, themes));
  const both = ["mode/dark", "brand/beta"];
  assert.equal(value(before, both), "#00ff00");
  assert.equal(value(after, both), "#ff0000");
  assert.deepEqual(designChanges(before, after), [{
    kind: "token", name: "color-ink", change: "changed",
    detail: "priority brand/beta → mode/dark when both are active",
  }]);
  assert.match(designChanges(after, before)[0].detail, /priority mode\/dark → brand\/beta/);
  assert.deepEqual(designChanges(before, before), []);
});

test("group priority compares literals and ignores disjoint, identical or fully masked overrides", async () => {
  const compare = async (left, right, extra = "") => designChanges(
    await sample(shared + left + right + extra), await sample(shared + right + left + extra),
  );
  const red = mode.replace("var(--color-red)", "#ff0000");
  const green = brand.replace("var(--color-green)", "#00ff00");
  assert.equal((await compare(red, green))[0]?.name, "color-ink");
  assert.deepEqual(await compare(red, green.replace("--color-ink", "--color-paper")), []);
  assert.deepEqual(await compare(red, green.replace("#00ff00", "#FF0000")), []);
  assert.deepEqual(await compare(mode, brand.replace("color-green", "color-red")), []);
  const mask = ':root[data-skin="default"] { --color-ink: #ffaa00; }';
  assert.deepEqual(await compare(red, green, mask), []);
  const partial = mask + ':root[data-skin="plain"] { --color-accent: #112233; }';
  const firstMatches = red.replace("--color-border: #111111", "--color-ink: #00ff00");
  assert.deepEqual(await compare(firstMatches, green, partial), [{
    kind: "token", name: "color-ink", change: "changed",
    detail: "priority brand/beta → mode/dark when both are active",
  }]);
  const [light, dark] = mode.split("\n");
  assert.deepEqual(designChanges(await sample(shared + mode + brand), await sample(shared + light + brand + dark)), []);
});

test("bound words follow their Token while an actual rebinding still appears", async () => {
  const css = ':root { --string-title: "Robin"; --string-user: "Sam"; }';
  const body = '<body class="w-[240px] h-[120px]"><p data-name="Label" data-text="title">Fallback</p></body>';
  const before = await sample(css, body);
  const updated = await sample(css.replace("Robin", "Sam"), body);
  assert.deepEqual(designChanges(before, updated), [
    { kind: "token", name: "string-title", change: "changed", detail: "Robin → Sam" },
  ]);
  const rebound = await sample(css, body.replace("title", "user"));
  assert.match(designChanges(before, rebound).find(row => row.kind === "page").detail, /text string-title → string-user/);
});

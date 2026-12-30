import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  checkPackageFiles,
  encodePackage,
  listEffectiveTokens,
  prepareOperationBatch,
  projectEffectiveSnapshot,
  selectTokenThemes,
  tokenUseCounts,
} from "@smallpen/core";
import { tokenExportCommand, tokenListCommand } from "../apps/cli/bin/commands/token.mjs";
import { validateTokenLibrary } from "../packages/core/src/package/validate-fields.mjs";
import { writeTokenCell } from "../packages/core/src/token-authoring.mjs";
import { parseTokenEntries } from "../packages/core/src/tokens/domain.mjs";
import { nodeOf, onlyScreen, pageHtml, presentationOf, writePackage } from "./helpers/named.mjs";

const index = '<!doctype html><html><head><title>Example</title><meta name="smallpen:package-id" content="pkg_test"></head><body></body></html>';
const check = (css, body) => checkPackageFiles(new Map([
  ["index.html", index], ["tokens.css", css],
  ...(body ? [["pages/Home.html", pageHtml(body)]] : []),
]));

test("an invalid stylesheet suggests the exact relative link for each page", async () => {
  for (const [path, href] of [["pages/Cart.html", "../tokens.css"], ["pages/Checkout/Cart.mobile.html", "../../tokens.css"]]) {
    const verify = link => checkPackageFiles(new Map([
      ["index.html", index], ["tokens.css", ":root {}"],
      [path, `<html><head><title>Cart</title><link rel="stylesheet" href="${link}"></head><body></body></html>`],
    ]));
    const invalid = await verify("tokens.css");
    const issue = invalid.issues.find(item => item.code === "invalid_stylesheet");
    assert.ok(issue.message.includes(`href="${href}"`), issue.message);
    assert.equal((await verify(href)).ok, true);
  }
});

test("Token uses count each component and page once, independent of files, variants or platforms", async () => {
  const binding = '<p class="text-ink">Bound</p>';
  const component = name => `<sp-component name="${name}" props="Size: small | large"><div class="flex">${binding}${binding}</div></sp-component>`;
  const page = pageHtml(`<body class="flex">${binding}${binding}</body>`);
  for (const files of [
    [["components/Shared.html", component("Tag") + component("Badge")]],
    [["components/Tag.html", component("Tag")], ["components/Badge.html", component("Badge")]],
  ]) {
    const result = await checkPackageFiles(new Map([
      ["index.html", index], ["tokens.css", ":root { --color-ink: #333333; --color-copy: var(--color-ink); }"],
      ["pages/Home.html", page], ["pages/Home.mobile.html", page], ...files,
    ]));
    assert.equal(result.ok, true, JSON.stringify(result.issues));
    // One page, two named components and one alias declaration.
    assert.equal(tokenUseCounts(result.values.values()).get("color-ink"), 4);
  }
});

function valuesOf(result, themes) {
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  const snapshot = themes ? selectTokenThemes({ product: result.snapshot }, themes).product : result.snapshot;
  return Object.fromEntries(listEffectiveTokens(snapshot).map(item => [item.token.path, item.value]));
}

async function project(t, css) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-literals-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Demo.smallpen"), { "tokens.css": css });
  return { path, dir };
}

async function exported({ path, dir }, format) {
  const result = await tokenExportCommand(path, ["token-export", path, "--format", format, "--output", join(dir, format)]);
  const text = await readFile(result.files[0].file, "utf8");
  return format === "css" ? text : JSON.parse(text);
}

test("comments outside strings disappear while quoted comment markers and escaped quotes survive", async () => {
  const css = ':root {\n' +
    '  --string-tip: /* note */ "Use \\"/* text */\\" now"; /* end */\n' +
    "  --string-single: 'A /* ; } */ B';\n" +
    '  --string-open: "/*";\n}';
  const original = await check(css);
  const expected = {
    "string-tip": 'Use "/* text */" now',
    "string-single": "A /* ; } */ B",
    "string-open": "/*",
  };
  assert.deepEqual(valuesOf(original), expected);
  const reread = await checkPackageFiles(encodePackage(original.snapshot).files);
  assert.deepEqual(valuesOf(reread), expected);
});

test("a comment before an invalid value keeps the value's original location", async () => {
  const result = await check(":root {\n  --spacing-tiny: /* prefix\n */ bad;\n}");
  const issue = result.issues.find(item => item.code === "invalid_token_value");
  assert.deepEqual([issue.file, issue.line, issue.column], ["tokens.css", 3, 5]);
});

test("CSS hex escapes consume one to six digits and at most one trailing space", async t => {
  const css = ':root {\n' +
    '  --string-word: "A\\41 B";\n' +
    '  --string-lines: "upper\\A next\\a  space\\00000Aface";\n' +
    '  --string-symbols: "a\\a0 b\\22 c\\1F600\\000041b";\n' +
    '  --string-plain: "a\\\\A b\\! \\\"quoted\\\"";\n' +
    '  --string-invalid: "\\0 \\d800 \\DFFF \\110000\\ffffff";\n' +
    '  --string-control: "\\d C\\c D";\n' +
    '}';
  const expected = {
    "string-word": "AAB",
    "string-lines": "upper\nnext\n space\nface",
    "string-symbols": 'a\u00a0b"c\u{1f600}Ab',
    "string-plain": 'a\\A b! "quoted"',
    "string-invalid": "\ufffd".repeat(5),
    "string-control": "\rC\fD",
  };
  assert.deepEqual(valuesOf(await check(css)), expected);
  const sample = await project(t, css);
  assert.deepEqual(await exported(sample, "flat"), expected);
  const encoded = await exported(sample, "css");
  assert.doesNotMatch(encoded, /[\f\r]/);
  assert.deepEqual(valuesOf(await check(encoded)), expected);
});

test("CSS line continuation differs from whitespace terminating a hex escape", async () => {
  for (const newline of ["\n", "\r\n", "\r", "\f"]) {
    const css = ':root { --string-line: "a\\' + newline + 'b\\41' + newline + 'c\\a\tD"; }';
    assert.equal(valuesOf(await check(css))["string-line"], "abAc\nD");
  }
});

test("CLI definitions mark a quoted var() as literal while preserving its value", async t => {
  const sample = await project(t, ':root { --string-name: "Alex"; --string-quoted: "var(--string-name)"; --string-alias: var(--string-name); }');
  const result = await tokenListCommand(sample.path, ["tokens", sample.path, "--definitions"]);
  const entries = Object.fromEntries(result.items.map(({ token }) => [token.name, token]));
  assert.equal(entries["string-quoted"].value, entries["string-alias"].value);
  assert.equal(entries["string-quoted"].cssLiteral, true);
  assert.equal(entries["string-alias"].cssLiteral, undefined);
  const css = await exported(sample, "css");
  assert.deepEqual(valuesOf(await check(css)), {
    "string-name": "Alex", "string-quoted": "var(--string-name)", "string-alias": "Alex",
  });
});

const placeholders = ':root {\n' +
  '  --string-user: "Robin";\n' +
  '  --string-placeholder: "{string-user}";\n' +
  '  --string-alias: var(--string-user);\n' +
  '  --string-copy: var(--string-placeholder);\n}';

test("a placeholder with no matching Token remains text when bound and saved", async () => {
  const original = await check(':root { --string-literal: "{name}"; }',
    '<body><p data-name="Text" data-text="literal">Example</p></body>');
  assert.equal(valuesOf(original)["string-literal"], "{name}");
  const screen = onlyScreen(projectEffectiveSnapshot(original.snapshot));
  assert.equal(nodeOf(presentationOf(screen), "Text").text, "{name}");
  const encoded = encodePackage(original.snapshot);
  assert.match(encoded.files.get("tokens.css"), /--string-literal: "\{name\}";/);
  assert.equal(valuesOf(await checkPackageFiles(encoded.files))["string-literal"], "{name}");
});

test("a quoted Token name inside braces is not a reference or a use", async () => {
  const original = await check(placeholders);
  const expected = {
    "string-user": "Robin",
    "string-placeholder": "{string-user}",
    "string-copy": "{string-user}",
    "string-alias": "Robin",
  };
  assert.deepEqual(valuesOf(original), expected);
  const uses = tokenUseCounts(original.values.values());
  assert.equal(uses.get("string-user"), 1);
  assert.equal(uses.get("string-placeholder"), 1);
  const copy = listEffectiveTokens(original.snapshot, { traceSources: true }).find(item => item.token.path === "string-copy");
  assert.deepEqual(copy.aliasChain.map(item => item.alias), ["string-placeholder", null]);
  const encoded = encodePackage(original.snapshot);
  assert.deepEqual(valuesOf(await checkPackageFiles(encoded.files)), expected);
});

test("CLI definitions and exports distinguish placeholders from CSS aliases", async t => {
  const sample = await project(t, placeholders);
  const list = await tokenListCommand(sample.path, ["tokens", sample.path, "--definitions"]);
  const definitions = Object.fromEntries(list.items.map(({ token }) => [token.name, token.value]));
  assert.equal(definitions["string-placeholder"], "{string-user}");
  assert.equal(definitions["string-alias"], "var(--string-user)");
  const css = await exported(sample, "css");
  assert.match(css, /--string-placeholder: "\{string-user\}";/);
  assert.match(css, /--string-copy: var\(--string-placeholder\);/);
  assert.equal((await exported(sample, "json")).string.placeholder, "{string-user}");
  assert.equal((await exported(sample, "flat"))["string-copy"], "{string-user}");
  const filtered = await tokenExportCommand(sample.path, [
    "token-export", sample.path, "--format", "css", "--token", "string-placeholder", "--output", sample.dir,
  ]);
  assert.equal(filtered.warnings, undefined);
});

test("a native Token value edit drops the old literal marker and preserves the inverse", async () => {
  const { snapshot } = await check(placeholders);
  const edit = await prepareOperationBatch(snapshot, {
    baseRevision: snapshot.revision,
    batchId: "change-literal",
    operations: [{ type: "set-token-value", path: "string-placeholder", value: "Welcome" }],
  });
  assert.match(encodePackage(edit.snapshot).files.get("tokens.css"), /--string-placeholder: "Welcome";/);
  const restored = await prepareOperationBatch(edit.snapshot, edit.result.inverseBatch);
  assert.equal(encodePackage(restored.snapshot).files.get("tokens.css"), encodePackage(snapshot).files.get("tokens.css"));
});

test("cell edits keep the literal marker only when copying the same text", async () => {
  const { snapshot } = await check(placeholders);
  const { sets } = snapshot.entries["tokens.css"];
  const literal = sets[0].tokens.find(token => token.name === "string-placeholder");
  const edit = value => writeTokenCell(sets, sets[0].id, literal, value, () => "tok_new").token;
  assert.equal(edit("Welcome").cssLiteral, undefined);
  assert.equal(edit("{string-alias}").cssLiteral, undefined);
  assert.equal(edit(literal.value).cssLiteral, true);
  const empty = [{ id: "tset_new", tokens: [] }];
  const copy = writeTokenCell(empty, "tset_new", literal, literal.value, () => "tok_new");
  assert.equal(copy.token.cssLiteral, true);
});

test("legacy JSON string aliases still resolve and do not accept CSS metadata", async () => {
  const { snapshot } = await check(':root { --string-user: "Robin"; --string-copy: var(--string-user); }');
  const library = snapshot.entries["tokens.css"];
  const file = "tokens/legacy.json";
  const tokens = parseTokenEntries({ entries: { tokens: [file] } }, { [file]: library });
  assert.equal([...tokens.values()].find(token => token.path === "string-copy").resolvedValue, "Robin");
  library.sets[0].tokens[1].cssLiteral = true;
  assert.throws(() => validateTokenLibrary(library, file), { code: "unsupported_token_field" });
  library.sets[0].tokens[1].value = "ordinary text";
  assert.throws(() => validateTokenLibrary(library, "tokens.css"), { code: "unsupported_token_field" });
});

test("an italic font retains style, weight and tracking in each export", async t => {
  const sample = await project(t, ':root { --type-title: italic 600 20px/1.3 "Source Sans Pro"; --type-title--tracking: -0.25px; }');
  const expected = {
    fontStyle: "italic", fontWeight: 600, fontSize: 20,
    lineHeight: 1.3, fontFamily: "Source Sans Pro", letterSpacing: -0.25,
  };
  assert.deepEqual((await exported(sample, "flat"))["type-title"], expected);
  assert.deepEqual((await exported(sample, "json")).type.title, expected);
  const css = await exported(sample, "css");
  assert.match(css, /--type-title: italic 600 20px\/1.3 "Source Sans Pro";/);
  assert.deepEqual(valuesOf(await check(css))["type-title"], expected);
});

test("font shorthand accepts spaces around the line height separator", async () => {
  const data = await check(':root { --type-title: 600 20px / 1.3 "Source Sans Pro"; }');
  assert.deepEqual(valuesOf(data)["type-title"], {
    fontWeight: 600, fontSize: 20, lineHeight: 1.3, fontFamily: "Source Sans Pro",
  });
});

test("unquoted font names with a version number remain readable", async () => {
  const data = await check(":root { --font-body: Source Sans 3; --type-body: 400 16px Source Sans 3; }");
  const values = valuesOf(data);
  assert.equal(values["font-body"], "Source Sans 3");
  assert.equal(values["type-body"].fontFamily, "Source Sans 3");
});

test("each theme distinguishes an alias from its quoted name and can set tracking independently", async () => {
  const result = await check(`:root {
  --font-main: "Inter";
  --font-caption: "{font-main}";
  --type-display: italic 600 20px "Inter";
  --type-display--tracking: 0.2px;
  --type-title: var(--type-display);
}
:root[data-mode="plain"] {}
:root[data-mode="compact"] {
  --font-caption: var(--font-main);
  --type-display--tracking: -0.5px;
  --type-display: 400 16px "Inter";
}`);
  const base = valuesOf(result);
  assert.equal(base["font-caption"], "{font-main}");
  assert.equal(base["type-title"].letterSpacing, 0.2);
  const reread = await checkPackageFiles(encodePackage(result.snapshot).files);
  assert.deepEqual(valuesOf(reread), base);
  const values = valuesOf(reread, ["mode/compact"]);
  assert.equal(values["font-caption"], "Inter");
  assert.equal(values["type-title"].letterSpacing, -0.5);
  assert.equal(values["type-title"].fontStyle, undefined);
});

for (const [name, shorthand] of [
  ["additional slash", '400 16px/1.2/2 "Inter"'],
  ["invalid low weight", '000 16px/1.2 "Inter"'],
  ["invalid high weight", '999 16px/1.2 "Inter"'],
  ["zero line height", '400 16px/0 "Inter"'],
  ["empty family", '400 16px/1.2 ""'],
  ["trailing words", '400 16px/1.2 "Inter" extraneous'],
  ["multiple quoted families", '400 16px/1.2 "Inter" "Arial"'],
]) {
  test("a malformed font points to its declaration: " + name, async () => {
    const result = await check(":root {\n  --type-bad: " + shorthand + ";\n}");
    const issue = result.issues.find(item => item.code === "invalid_token_value");
    assert.equal(issue?.file, "tokens.css");
    assert.equal(issue.line, 2);
    assert.ok(issue.column > 2);
  });
}

test("tracking on a typography alias reports the ignored declaration", async () => {
  const data = await check(':root {\n  --type-base: 400 16px "Inter";\n  --type-copy: var(--type-base);\n  --type-copy--tracking: 2px;\n}');
  const issue = data.issues.find(item => item.code === "invalid_token_value");
  assert.equal(issue?.file, "tokens.css");
  assert.equal(issue.line, 4);
  assert.match(issue.message, /alias/);
});

test("duplicate tracking points to the repeated value within that theme", async () => {
  const data = await check(':root {\n  --type-base: 400 16px "Inter";\n  --type-base--tracking: 2px;\n  --type-base--tracking: 3px;\n}');
  const issue = data.issues.find(item => item.code === "duplicate_token");
  assert.equal(issue?.file, "tokens.css");
  assert.equal(issue.line, 4);
});

test("CSS and JSON preserve the same numeric Token values, including very small decimals", async t => {
  const sample = await project(t, ':root {\n' +
    '  --spacing-thin: 0.00003px;\n' +
    '  --size-large: 1250000000000000000000px;\n' +
    '  --tracking-tight: -0.00000004px;\n' +
    '  --opacity-dim: 0.123456;\n' +
    '  --type-title: 600 16.582937px/1.234567 "Source Sans Pro";\n' +
    '  --type-title--tracking: 0.9876543px;\n' +
    '  --shadow-tile: 0 0.000001px 0.123456px 0 #00000044;\n}');
  const css = await exported(sample, "css");
  const flat = await exported(sample, "flat");
  assert.equal(flat["spacing-thin"], 0.00003);
  assert.equal(flat["tracking-tight"], -0.00000004);
  assert.match(css, /--tracking-tight: -0\.00000004px;/);
  assert.deepEqual(valuesOf(await check(css)), flat);
});

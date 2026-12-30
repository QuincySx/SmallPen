import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

async function fixture(t, css, body = "<body></body>") {
  const root = await mkdtemp(join(tmpdir(), "sp-token-themes-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "demo.smallpen"), {
    "tokens.css": css,
    "pages/Home.html": pageHtml(body),
  });
  const run = (args, status = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--json", "--stdout"], {
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, HOME: root, TMPDIR: root, SMALLPEN_HISTORY_CACHE_DIR: join(root, "history") },
    });
    assert.equal(result.status, status, result.stdout || result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  };
  return { path, run };
}

const sparse = `:root { --color-action: var(--color-primary); }
:root[data-brand="alpha"] { --color-day: #ff0000; }
:root[data-brand="beta"] { --color-day: #0000ff; --color-night: #000099; }
:root[data-mode="light"] { --color-primary: var(--color-day); }
:root[data-mode="dark"] { --color-primary: var(--color-night); }`;
const darkAlpha = ["--theme", "brand/alpha", "--theme", "mode/dark"];

test("interleaved overrides explain which group wins across preview and export", async t => {
  const first = ':root[data-mode="light"] {}';
  const brand = ':root[data-brand="alpha"] { --color-ink: #123456; }';
  const last = ':root[data-mode="dark"] { --color-ink: #abcdef; }';
  const base = ':root { --color-ink: #000000; --color-main: var(--color-ink); }';
  const { path, run } = await fixture(t, [base, first, brand, last].join("\n"), '<body class="bg-main"></body>');
  const warnings = () => run(["check", path]).issues.filter(issue => issue.code === "theme_group_order");
  const [warning] = warnings();
  assert.equal(warning?.severity, "warning");
  assert.equal(warning.line, 4);
  assert.match(warning.message, /--color-ink.*brand\/alpha.*mode\/dark/);
  for (const flags of [darkAlpha, ["--theme", "mode/dark", "--theme", "brand/alpha"]]) {
    const spec = run(["view", path, "--page", "Home", "--as", "spec", ...flags]);
    assert.equal(spec.tokenSources.find(token => token.path === "color-main").value, "#123456");
    const result = run(["token", "export", path, "--format", "flat", ...flags]);
    assert.equal(JSON.parse(await readFile(result.files[0].file, "utf8"))["color-main"], "#123456");
  }
  for (const css of [base + first + last + brand, base + first + brand + last.replace("#abcdef", "#123456"),
    base + first + brand + last.replace("color-ink", "color-other")]) {
    await writeFile(join(path, "tokens.css"), css);
    assert.deepEqual(warnings(), []);
  }
});

test("effective Token reads distinguish an unavailable value from an unknown name", async t => {
  const { path, run } = await fixture(t, sparse);
  for (const args of [["token", "list", path, "--limit", "0"], ["view", path, "--tokens"], ["view", path, "--tokens", "--as", "png"]]) {
    const warning = run([...args, ...darkAlpha]).warnings.find(item => item.code === "missing_theme_value");
    assert.deepEqual(warning.tokens, ["color-action", "color-night", "color-primary"]);
    assert.deepEqual(warning.themes, ["brand/alpha", "mode/dark"]);
  }
  for (const name of ["color-action", "color-night"]) {
    const filter = [...darkAlpha, "--token", name];
    const list = run(["token", "list", path, ...filter]);
    assert.deepEqual(list.items, []);
    assert.deepEqual(list.warnings[0].tokens, [name]);
    const error = run(["view", path, ...filter], 1).error;
    assert.equal(error.code, "missing_theme_value");
    assert.match(error.message, /brand\/alpha/);
  }
  assert.equal(run(["view", path, ...darkAlpha, "--token", "color-absent"], 1).error.code, "unknown_token");
  assert.equal(run(["token", "list", path, ...darkAlpha, "--token", "color-day"]).warnings, undefined);
  assert.equal(run(["token", "list", path, "--theme", "brand/beta", "--theme", "mode/dark"]).warnings, undefined);
});

test("package overview and its suggested reads use the requested themes", async t => {
  const { path, run } = await fixture(t, sparse);
  const overview = run(["view", path, ...darkAlpha]);
  assert.equal(overview.warnings?.[0].code, "missing_theme_value");
  const tokens = run(overview.nextOperations.find(({ argv }) => argv.includes("--tokens")).argv);
  assert.deepEqual(tokens.selection.themes, ["brand/alpha", "mode/dark"]);
  assert.deepEqual(tokens.warnings, overview.warnings);
  const pages = overview.nextOperations.find(({ argv }) => argv.includes("--pages"));
  assert.ok(pages.argv.includes("brand/alpha") && pages.argv.includes("mode/dark"));
});

test("a missing active alias cancels the entire Token export before replacing any file", async t => {
  const { path, run } = await fixture(t, sparse);
  for (const format of ["flat", "json", "css"]) {
    const output = join(path, "..", format);
    const args = ["token", "export", path, "--format", format, "--by", "mode", "--output", output];
    const first = run([...args, "--theme", "brand/beta"]);
    const before = await Promise.all(first.files.map(({ file }) => readFile(file)));
    const { error } = run([...args, "--theme", "brand/alpha"], 1);
    assert.equal(error.code, "missing_theme_value");
    assert.equal(error.writeState, "not-applied");
    assert.deepEqual(error.details.unresolved, ["color-action", "color-primary"]);
    assert.equal(error.details.file, first.files.find(item => item.option === "mode/dark").file);
    assert.deepEqual(await Promise.all(first.files.map(({ file }) => readFile(file))), before);
  }
  const args = ["token", "export", path, "--theme", "brand/alpha", "--theme", "mode/light"];
  const sparseResult = run(args);
  assert.equal(sparseResult.files[0].tokens, 3);
  assert.deepEqual(sparseResult.warnings[0].tokens, ["color-night"]);
  assert.equal(run([...args, "--token", "color-night"], 1).error.code, "missing_theme_value");
  const day = run(["token", "export", path, ...darkAlpha, "--token", "color-day"]);
  assert.equal(day.files[0].tokens, 1);
  assert.equal(day.warnings, undefined);
});

test("opposite aliases in mutually exclusive options resolve independently", async t => {
  const { path, run } = await fixture(t, `:root[data-mode="light"] {
  --color-a: var(--color-b);
  --color-b: #112233;
}
:root[data-mode="dark"] {
  --color-a: #445566;
  --color-b: var(--color-a);
}`);
  run(["check", path]);
  for (const [option, expected] of [["light", "#112233"], ["dark", "#445566"]]) {
    const { items } = run(["token", "list", path, "--theme", "mode/" + option]);
    assert.deepEqual(items.map(item => item.value), [expected, expected]);
  }
});

test("an overridden base alias cannot complete a cycle in any active selection", async t => {
  const { path, run } = await fixture(t, `:root {
  --color-a: var(--color-b);
  --color-b: var(--color-a);
}
:root[data-mode="light"] { --color-a: #112233; }
:root[data-mode="dark"] { --color-b: #445566; }`);
  run(["check", path]);
  const { items } = run(["token", "list", path, "--theme", "mode/dark"]);
  assert.deepEqual(items.map(item => item.value), ["#445566", "#445566"]);
});

test("an unreportable theme matrix fails with an actionable selection before rendering", async t => {
  const groups = Array.from({ length: 32 }, (_, n) =>
    `:root[data-axis-${n}="a"] { --color-swatch-${n}: #111111; }
:root[data-axis-${n}="b"] { --color-swatch-${n}: #222222; }`).join("\n");
  const { path, run } = await fixture(t, groups, '<body class="bg-swatch-1"></body>');
  const before = run(["check", path]);
  const { error } = run(["check", path, "--render", "--all-themes"], 1);
  assert.equal(error.code, "theme_matrix_too_large");
  assert.equal(error.details.combinationCount, 2 ** 32);
  assert.match(error.message, /--theme/);
  assert.equal(error.writeState, "not-applied");
  const selected = run(["check", path, "--render", "--theme", "axis-1/b"]);
  assert.equal(selected.revision, before.revision);
  assert.equal(selected.renderOk, true);
});

test("interrupting a theme run counts the remaining combinations without expanding them", async t => {
  const groups = Array.from({ length: 6 }, (_, n) =>
    `:root[data-axis-${n}="a"] { --color-test-${n}: #111111; }
:root[data-axis-${n}="b"] { --color-test-${n}: #222222; }`).join("\n");
  const { path } = await fixture(t, groups, '<body class="bg-test-1"></body>');
  const root = join(path, "..");
  const hook = join(root, "interrupt.mjs");
  // Deliver the signal to this child as soon as it starts the first target.
  await writeFile(hook, `
    process.on("newListener", function installed(event, listener) {
      if (event !== "SIGINT" || listener.name !== "interrupt") return;
      process.off("newListener", installed);
      setImmediate(() => process.emit("SIGINT"));
    });
  `);
  const interrupt = args => {
    const result = spawnSync(process.execPath, ["--import", hook, cli, "check", path, "--render", "--all-themes", "--request-id", "cancel", ...args], {
      encoding: "utf8", timeout: 15000,
      env: { ...process.env, HOME: root, TMPDIR: root, SMALLPEN_HISTORY_CACHE_DIR: join(root, "history") },
    });
    assert.equal(result.status, 130, result.stdout || result.stderr || String(result.error));
    return result.stdout;
  };
  const reply = JSON.parse(interrupt(["--json", "--stdout"]));
  assert.equal(reply.renderOk, false);
  assert.equal(reply.render.coverage.interrupted, true);
  assert.equal(reply.render.uncheckedCombinationCount, 63);
  assert.equal(reply.render.uncheckedCombinations.length, 20);
  assert.match(reply.render.uncheckedNote, /first 20/);
  const text = interrupt([]);
  assert.match(text, /render interrupted.*63.*combination/i);
  assert.doesNotMatch(text, /0 rendering problems/);
  assert.match(text, /file checks/i);
});

test("equivalent options on a long path do not multiply the search", async t => {
  const chain = Array.from({ length: 64 }, (_, n) => {
    const alias = `--color-step-${n}: var(--color-step-${n + 1});`;
    return `${n % 2 ? `:root { ${alias} }` : ""}
:root[data-extra-${n}="on"] { ${alias} }
:root[data-extra-${n}="off"] { ${n % 2 ? "" : alias} }`;
  });
  const { path, run } = await fixture(t, `:root[data-mode="light"] {
  --color-step-64: #112233;
  --color-start: var(--color-step-0);
}
:root[data-mode="dark"] {
  --color-step-64: var(--color-start);
  --color-start: #445566;
}
${chain.join("\n")}`);
  const result = run(["check", path]);
  assert.equal(result.warnings, 0, JSON.stringify(result.issues));
});

test("a cycle across non-default options rejects the edit at the actual aliases", async t => {
  const { path, run } = await fixture(t, ":root { --color-base: #abcdef; }");
  const before = run(["check", path]);
  // Irrelevant groups must not multiply the number of alias paths to check.
  const groups = Array.from({ length: 32 }, (_, n) =>
    `:root[data-extra-${n}="on"] {} :root[data-extra-${n}="off"] {}`).join("\n");
  await writeFile(join(path, "tokens.css"), `:root {
  --color-base: #abcdef;
  --color-a: var(--color-base);
  --color-b: var(--color-base);
  --color-inbound: var(--color-a);
}
:root[data-mode="light"] {}
:root[data-mode="dark"] {
  --color-a: var(--color-b);
}
:root[data-contrast="normal"] {}
:root[data-contrast="high"] {
  --color-b: var(--color-a);
}
${groups}`);
  const result = run(["check", path], 1);
  assert.equal(result.acceptedRevision, before.revision);
  const cycles = result.issues.filter(issue => issue.code === "token_alias_cycle");
  assert.deepEqual(cycles.map(issue => [issue.file, issue.line]), [["tokens.css", 9], ["tokens.css", 13]]);
  assert.match(cycles[0].message, /--color-a.*--color-b/);
  assert.match(cycles[1].message, /--color-b.*--color-a/);
});

test("a string translated through an alias chain needs no duplicate translation", async t => {
  const { path, run } = await fixture(t, `:root {
  --string-title: var(--string-copy);
  --string-copy: var(--string-choice);
  --string-choice: "Ready";
  --string-save: "Save";
}
:root[data-language="en"] {}
:root[data-language="fr"] { --string-choice: "Prepared"; }`);
  const result = run(["check", path]);
  const warnings = result.issues.filter(issue => issue.code === "missing_translation");
  assert.equal(warnings.length, 1, JSON.stringify(warnings));
  assert.match(warnings[0].message, /--string-save.*"Save"/);
  const { items } = run(["token", "list", path, "--theme", "language/fr", "--token", "string-title"]);
  assert.equal(items[0].value, "Prepared");
});

test("a long, acyclic alias chain still supplies the page binding", async t => {
  const aliases = Array.from({ length: 40 }, (_, n) =>
    `  --color-step-${n}: var(--color-step-${n + 1});`).join("\n");
  const { path, run } = await fixture(t, `:root {
${aliases}
}
:root[data-mode="day"] { --color-step-40: #123456; }`, '<body class="bg-step-0"></body>');
  const check = run(["check", path]);
  assert.equal(check.warnings, 0, JSON.stringify(check.issues));
  const spec = run(["view", path, "--page", "Home", "--as", "spec"]);
  assert.equal(spec.tokenSources[0].value, "#123456");
});

test("missing theme values name the affected binding without borrowing another option", async t => {
  const { path, run } = await fixture(t, `:root { --color-surface: var(--color-brand); }
:root[data-mode="light"] {}
:root[data-mode="dark"] { --color-brand: #aabbcc; }`, '<body class="bg-surface"></body>');
  const result = run(["check", path]);
  assert.ok(result.issues.some(issue => issue.code === "missing_theme_value" &&
    issue.file === "pages/Home.html" && /--color-surface.*mode\/light/.test(issue.message)), JSON.stringify(result.issues));
  const view = ["view", path, "--page", "Home", "--as"];
  const spec = run([...view, "spec"]);
  const png = run([...view, "png", "--output", join(path, "..", "light.png")]);
  for (const reply of [spec, png]) {
    assert.ok(reply.diagnostics.some(issue => issue.code === "missing_theme_value" &&
      /--color-surface.*mode\/light/.test(issue.message)), JSON.stringify(reply.diagnostics));
    assert.doesNotMatch(JSON.stringify(reply), /#aabbcc/);
  }
  assert.match(spec.text, /#000000/);
  assert.equal((await readFile(png.output)).subarray(1, 4).toString(), "PNG");
  const dark = run([...view, "spec", "--theme", "mode/dark"]);
  assert.ok(!dark.diagnostics.some(issue => issue.code === "missing_theme_value"));
  assert.match(dark.text, /#aabbcc/);
});

test("render checks name a missing non-default theme value and still check both options", async t => {
  const { path, run } = await fixture(t, `:root[data-mode="day"] { --color-panel: #aabbcc; }
:root[data-mode="night"] {}`, '<body class="bg-panel"></body>');
  const { issues, render } = run(["check", path, "--render", "--all-themes"]);
  assert.ok(!issues.some(issue => issue.file === "pages/Home.html" && issue.code === "missing_theme_value"));
  assert.equal(render.coverage.completedTargetCount, 2);
  assert.ok(render.issues.some(issue => issue.code === "missing_theme_value" &&
    issue.themes === "mode/night" && issue.message.includes("--color-panel")), JSON.stringify(render.issues));
  const spec = run(["view", path, "--page", "Home", "--as", "spec", "--theme", "mode/night"]);
  assert.match(spec.text, /#000000/);
  assert.match(spec.text, /\{color-panel\}/);
  assert.doesNotMatch(spec.text, /#aabbcc|unknown Token|token_source_unavailable|Skipped: text-fit/);
  assert.deepEqual(spec.tokenSources, []);
});

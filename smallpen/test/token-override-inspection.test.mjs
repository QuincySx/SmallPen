import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { PNG } from "pngjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const colors = {
  day: { fill: "#112233", accent: "#aa1111", label: "Custom day" },
  night: { fill: "#443311", accent: "#bb22cc", label: "Custom night" },
};

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-instance-theme-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Test.smallpen"), {
    "tokens.css": `:root { --color-live: var(--color-accent); --string-live: var(--string-copy); }
      :root[data-mode="day"] { --color-ink: #112233; --color-accent: #aa1111; --string-copy: "Custom day"; --opacity-live: 0.8; }
      :root[data-mode="night"] { --color-ink: #443311; --color-accent: #bb22cc; --string-copy: "Custom night"; --opacity-live: 1; }
      :root[data-mode="quiet"] { --color-ink: #443311; --color-accent: #bb22cc; --string-copy: ""; --opacity-live: 0; }`,
    "components/Tag.html": `<sp-component name="Tag" props="Tone: main | side">
      <div class="w-[148px] h-[60px] bg-[#ffffff]">
        <div data-name="Marker" class="left-[8px] top-[8px] w-[22px] h-[22px] bg-ink"></div>
        <p data-name="Label" class="left-[38px] top-[14px] text-[14px] text-[#ffffff]">Inherited</p>
      </div>
      <sp-variant when="Tone: side" class="bg-ink"></sp-variant>
    </sp-component>`,
    "pages/Home.html": pageHtml(`<body class="w-[320px] h-[90px]">
      <sp-use component="Tag" data-name="Dynamic" class="bg-ink">
        <div data-name="Marker" class="bg-live opacity-live"></div>
        <p data-name="Label" data-text="live"></p>
      </sp-use>
      <sp-use component="Tag" data-name="Fixed" props="Tone: side" class="left-[160px]">
        <div data-name="Marker" class="bg-[#ff7766]"></div>
        <p data-name="Label">Fixed label</p>
      </sp-use>
    </body>`),
  });
  return (command, theme, ...args) => {
    const result = spawnSync(process.execPath, [cli, command, path, "--page", "Home", "--theme", "mode/" + theme,
      ...args, "--json", "--stdout"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout || result.stderr);
    return JSON.parse(result.stdout);
  };
}

function checkOverrides(spec, theme) {
  const expected = colors[theme];
  const summary = spec.split("\n").find(line => line.includes("Marker.fills") && line.includes("string-live"));
  assert.ok(summary?.includes(expected.accent), summary);
  assert.ok(summary.includes("Label.text=" + expected.label), summary);
  assert.ok(summary.includes(expected.fill), summary);
  assert.ok(summary.includes('"fill":"color-live"'));
  assert.ok(summary.includes('"text":"string-live"'));
}

test("the copy summary and its expanded fields agree across theme changes", async t => {
  const run = await fixture(t);
  for (const theme of ["night", "day"]) {
    const compact = run("view", theme, "--as", "spec");
    const expanded = run("view", theme, "--as", "spec", "--element", "Dynamic", "--full");
    assert.equal(compact.tokenSources.find(item => item.path === "color-live").value, colors[theme].accent);
    assert.ok(expanded.text.includes(`text: "${colors[theme].label}"`));
    assert.match(compact.text, /Marker\.fills=.*#ff7766.*Label\.text=Fixed label/);
    checkOverrides(compact.text, theme);
    checkOverrides(expanded.text, theme);
  }
});

test("the exported spec reports the painted override without changing its Token binding", async t => {
  const run = await fixture(t);
  const save = () => run("export", "night", "--format", "png", "--output", "Night.png", "--evidence");
  const first = save();
  const png = PNG.sync.read(await readFile(first.imagePath));
  const offset = (16 * png.width + 14) * 4;
  assert.equal("#" + png.data.toString("hex", offset, offset + 3), colors.night.accent);
  checkOverrides(await readFile(first.specPath, "utf8"), "night");
  assert.equal(save().writeState, "unchanged");
});

test("a blank override and zero opacity do not fall back to their original values", async t => {
  const run = await fixture(t);
  const spec = run("view", "quiet", "--as", "spec");
  assert.match(spec.text, /Marker\.opacity=0;/);
  assert.match(spec.text, /Label\.text=;/);
  assert.doesNotMatch(spec.text, /Custom day|Marker\.opacity=0\.8/);
});

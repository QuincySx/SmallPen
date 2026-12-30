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

async function fixture(t, classes) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-flex-gaps-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Test.smallpen"), {
    "tokens.css": `:root { --spacing-gutter: 7px; --spacing-cross: var(--spacing-side); }
      :root[data-mode="regular"] { --spacing-side: 13px; }
      :root[data-mode="tight"] { --spacing-side: 0; }`,
    "pages/Home.html": pageHtml(`<body class="w-[200px] h-[140px] bg-[#ffffff]">
      <div data-name="Tiles" class="${classes}">
        <div data-name="A" class="w-[40px] h-[25px] bg-[#ff0000]"></div>
        <div data-name="B" class="w-[40px] h-[25px] bg-[#0000ff]"></div>
        <div data-name="C" class="w-[40px] h-[25px] bg-[#00ff00]"></div>
        <div data-name="D" class="w-[40px] h-[25px] bg-[#000000]"></div>
      </div>
    </body>`),
  });
  return (command, mode, ...args) => {
    const result = spawnSync(process.execPath, [cli, command, path, "--page", "Home",
      "--theme", "mode/" + mode, ...args, "--json", "--stdout"], { cwd: root, encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    return JSON.parse(result.stdout);
  };
}

const tiles = report => report.nodes.find(node => node.name === "Tiles");
const layoutLine = text => text.split("\n").find(line => line.includes("layout:"));

for (const direction of ["row", "column"]) {
  test(`wrapped ${direction} specifications and PNG evidence include both themed gaps`, async t => {
    const row = direction === "row";
    const layout = row
      ? "flex-row gap-gutter gap-y-cross w-[90px] h-[100px]"
      : "flex-col gap-y-gutter gap-x-cross w-[130px] h-[60px]";
    const run = await fixture(t, "flex flex-wrap content-start " + layout);
    for (const [mode, gap] of [["regular", 13], ["tight", 0]]) {
      const spec = run("view", mode, "--as", "spec");
      const line = layoutLine(spec.text);
      assert.ok(line.includes(`layout: ${direction}`), line);
      assert.ok(line.includes(`${row ? "row" : "column"} ${gap} {spacing-cross}`), line);
      assert.ok(line.includes(`${row ? "column" : "row"} 7 {spacing-gutter}`), line);
      assert.ok(line.includes(`spacing-side (Test / mode/${mode})`), line);
      const full = run("view", mode, "--as", "spec", "--full");
      const { fields, layout } = tiles(full.inspection);
      assert.equal(fields.gap.value, 7);
      assert.equal(fields.gap.token.path, "spacing-gutter");
      assert.equal(layout.rowGap, row ? gap : 7);
      assert.equal(layout.columnGap, row ? 7 : gap);
      const cross = fields[row ? "rowGap" : "columnGap"];
      assert.equal(cross.value, gap);
      assert.equal(cross.token.path, "spacing-cross");
      assert.equal(cross.token.aliases.at(-1).path, "spacing-side");
      const saved = run("export", mode, "--format", "spec", "--output", "tiles.txt");
      assert.equal(await readFile(saved.output, "utf8"), spec.text + "\n");
      const bundle = () => run("export", mode, "--format", "png", "--evidence", "--output", "review.png");
      const evidence = bundle();
      const report = JSON.parse(await readFile(evidence.evidencePath, "utf8"));
      assert.equal(await readFile(evidence.specPath, "utf8"), spec.text);
      assert.deepEqual(tiles(report).fields.rowGap, fields.rowGap);
      assert.deepEqual(tiles(report).fields.columnGap, fields.columnGap);
      const { data, width } = PNG.sync.read(await readFile(evidence.imagePath));
      const offset = pos => 4 * (row ? pos * width + 5 : 5 * width + pos);
      const start = (row ? 25 : 40) + gap;
      assert.equal(data.readUInt32BE(offset(start)), 0x00ff00ff);
      assert.notEqual(data.readUInt32BE(offset(start - 1)), 0x00ff00ff);
      assert.equal(bundle().writeState, "unchanged");
    }
  });
}

test("overriding one axis of a wrapped shorthand with a literal keeps the other binding", async t => {
  const run = await fixture(t, "flex flex-wrap gap-gutter gap-x-[0px] w-[90px] h-[100px]");
  const full = run("view", "regular", "--as", "spec", "--full");
  const { fields } = tiles(full.inspection);
  assert.equal(fields.gap.value, 0);
  assert.equal(fields.columnGap.kind, "literal");
  assert.equal(fields.rowGap.token.path, "spacing-gutter");
  assert.match(layoutLine(full.text), /gap row 7 \{spacing-gutter\}.* column 0 · literal/);
});

test("non-wrapping flex keeps its one-line main-axis gap", async t => {
  const run = await fixture(t, "flex flex-row gap-gutter gap-y-cross w-[200px] h-[70px]");
  const full = run("view", "regular", "--as", "spec", "--full");
  const { fields } = tiles(full.inspection);
  assert.equal(fields.rowGap, undefined);
  assert.equal(fields.columnGap, undefined);
  assert.match(layoutLine(full.text), /layout: row · gap=7 \{spacing-gutter\}.*nowrap/);
});

test("grid specifications keep both gap labels and zero-valued bindings", async t => {
  const run = await fixture(t, "grid grid-cols-2 grid-rows-2 gap-gutter gap-y-cross w-[100px] h-[100px]");
  const full = run("view", "tight", "--as", "spec", "--full");
  const { fields, layout } = tiles(full.inspection);
  assert.equal(layout.rowGap, 0);
  assert.equal(layout.columnGap, 7);
  assert.equal(fields.rowGap.token.path, "spacing-cross");
  assert.match(layoutLine(full.text), /layout: grid .*gap row 0 \{spacing-cross\}.* column 7 \{spacing-gutter\}/);
});

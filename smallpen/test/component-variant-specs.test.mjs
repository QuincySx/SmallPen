import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json", "--stdout"], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stdout || result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-variant-spec-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { packagePath } = run("init", join(root, "Design.smallpen"));
  await mkdir(join(packagePath, "components"), { recursive: true });
  await writeFile(join(packagePath, "components", "Toggle.html"), `<sp-component name="Toggle" props="Size: md | sm">
  <div class="flex flex-row px-[14px] py-[8px] bg-[#262582]">
    <p data-name="Label" class="text-[#ffffff] text-[17px]">Try</p>
  </div>
  <sp-variant when="Size: sm"><p data-name="Label" class="text-[12px]"></p></sp-variant>
</sp-component>
`);
  return { target: [packagePath, "--component", "Toggle"], output: join(root, "toggle.txt") };
}

test("component specs distinguish measured bounds from variant styles and page the whole text", async (t) => {
  const { target } = await fixture(t);
  const view = run("view", ...target, "--as", "spec");
  assert.match(view.text, /Size: sm — .*Label font 12px/);
  assert.doesNotMatch(view.text.split("Variants:")[1], /\d+×\d+|position \d+,\d+/);
  assert.match(view.text, /--variant "Size: sm"/);
  assert.equal(view.contentBytes, Buffer.byteLength(view.text));
  assert.equal(view.page.total, view.text.split("\n").length);
  const count = run("view", ...target, "--as", "spec", "--limit", "0");
  assert.equal(count.text, "");
  assert.equal(count.page.total, view.page.total);
});

test("a component spec export includes the same variant differences and bytes on retry", async (t) => {
  const { target, output } = await fixture(t);
  const view = run("view", ...target, "--as", "spec", "--full");
  const args = ["export", ...target, "--format", "spec", "--full", "--output", output];
  const receipt = run(...args);
  const text = await readFile(output, "utf8");
  assert.equal(text, view.text + "\n");
  assert.equal(receipt.artifactHash, createHash("sha256").update(text).digest("hex"));
  assert.equal(run(...args).writeState, "unchanged");
});

test("an explicit variant or element keeps a single measured spec", async (t) => {
  const { target, output } = await fixture(t);
  const selected = run("view", ...target, "--variant", "Size: sm", "--as", "spec");
  assert.doesNotMatch(selected.text, /Variants:/);
  assert.equal(selected.layout.target.variant, "Size: sm");
  const element = run("export", ...target, "--element", "Label", "--format", "spec", "--output", output);
  assert.equal(element.layout.target.element, "Label");
  assert.doesNotMatch(await readFile(output, "utf8"), /Variants:/);
});

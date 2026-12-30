import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const button = `<sp-component name="Button" props="Style: primary | secondary; Size: regular | compact">
  <div class="flex items-center justify-center w-fit h-[52px] px-[20px] bg-[#203fb5]">
    <p data-name="Label" class="text-base font-bold text-[#ffffff]">Continue</p>
  </div>
  <sp-variant when="Style: secondary" class="bg-[#dbe4ff]">
    <p data-name="Label" class="text-[#203fb5]"></p>
  </sp-variant>
  <sp-variant when="Size: compact" class="h-[40px] px-[16px]">
    <p data-name="Label" class="text-sm"></p>
  </sp-variant>
</sp-component>`;

async function fixture(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-sheet-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Sheet Samples.smallpen"), {
    "components/Button.html": button,
    ...files,
  });
  return { path, output: join(dir, "Sheet.png") };
}

async function run(...args) {
  if (!args.includes("--json")) args.push("--json", "--stdout");
  const result = JSON.parse(execFileSync(process.execPath, [cli, ...args], { encoding: "utf8" }));
  return result.resultFile ? JSON.parse(await readFile(result.resultFile.path, "utf8")) : result;
}

function assertSheet({ nodes, issues }) {
  assert.deepEqual(issues, []);
  const root = nodes[0].geometry.bounds;
  const boxes = nodes.filter(node => node.depth === 1).map(node => node.geometry.bounds);
  for (const [i, box] of boxes.entries()) {
    assert.ok(box.x >= 0 && box.y >= 0);
    assert.ok(box.x + box.width <= root.width && box.y + box.height <= root.height);
    for (const previous of boxes.slice(0, i)) {
      assert.ok(box.x >= previous.x + previous.width || box.y >= previous.y + previous.height);
    }
  }
}

test("a variant sheet reserves measured label space and keeps each instance at its own size", async t => {
  const { path, output } = await fixture(t);
  const target = [path, "--component", "Button"];
  const args = ["export", ...target, "--format", "png", "--evidence", "--output", output];
  const saved = await run(...args);
  const evidence = JSON.parse(await readFile(saved.evidencePath, "utf8"));
  assertSheet(evidence);
  const instances = evidence.nodes.filter(node => node.depth === 2);
  assert.deepEqual(instances.map(({ geometry: { bounds } }) => [Math.round(bounds.width), Math.round(bounds.height)]),
    [[106, 52], [90, 40], [106, 52], [90, 40]]);
  const view = await run("view", ...target, "--as", "png");
  assert.equal(view.issueCount, 0);
  assert.equal(view.renderHash, saved.renderHash);
  assert.equal((await run(...args)).writeState, "unchanged");
});

test("component and Token catalogs wrap long labels and fit a wide hugging instance", async t => {
  const longName = "Very descriptive ".repeat(14) + "button";
  const token = "color-" + "surface-".repeat(28) + "primary";
  const { path } = await fixture(t, {
    "tokens.css": `:root { --${token}: #202060; --color-next: #ffcc00; }`,
    "components/Long.html": button.replace('name="Button"', `name="${longName}"`)
      .replace("Continue", "Some lengthy sample text that needs room"),
  });
  for (const selector of [["--components"], ["--tokens"], ["--component", longName]]) {
    const sheet = await run("view", path, ...selector, "--as", "wireframe", "--full");
    assertSheet(sheet.inspection);
    const { nodes } = sheet.inspection;
    assert.ok(nodes[0].geometry.bounds.width <= 960);
    assert.ok(nodes.some(node => node.depth === 1 && node.geometry.bounds.height > 24 &&
      (node.name === longName || node.name.startsWith(token))));
    for (const node of nodes.filter(node => node.depth === 2)) {
      const parent = nodes[nodes.indexOf(node) - 1];
      assert.ok(parent.geometry.bounds.width + 0.01 >= node.geometry.bounds.width);
    }
  }
});

test("preview warnings lead to the same sheet and stop once its inspection is shown", async t => {
  const { path, output } = await fixture(t, {
    "components/Button.html": button.replace("#ffffff", "#203fb5"),
  });
  for (const args of [
    ["export", path, "--component", "Button", "--format", "png", "--evidence", "--output", output],
    ["view", path, "--component", "Button", "--as", "png"],
    ["view", path, "--components", "--as", "png"],
  ]) {
    const sheet = await run(...args);
    assert.ok(sheet.issueCount > 0);
    assert.deepEqual(sheet.issueSummary.map(issue => issue.code), ["low_text_contrast"]);
    const { argv } = sheet.nextOperations[0];
    const details = await run(...argv);
    assert.equal(details.inspection?.issues.length, sheet.issueCount);
    assert.deepEqual(details.issueSummary, sheet.issueSummary);
    assert.deepEqual(details.target, sheet.target);
    assert.ok(!details.nextOperations.some(next => next.argv.join() === argv.join()));
  }
});

test("an unbroken Token name wraps inside the sheet and links to its own inspection", async t => {
  const token = "color-" + "x".repeat(400);
  const { path } = await fixture(t, { "tokens.css": `:root { --${token}: #122038; }` });
  const sheet = await run("view", path, "--token", token, "--as", "png");
  assert.deepEqual(sheet.issueSummary.map(issue => issue.code), ["text_word_split"]);
  const details = await run(...sheet.nextOperations[0].argv);
  assert.deepEqual(details.target, { token });
  assert.deepEqual(details.issueSummary, sheet.issueSummary);
  const label = details.inspection.nodes.find(node => node.name.startsWith(token));
  const bounds = label.geometry.bounds;
  assert.ok(bounds.height > 24 && bounds.x + bounds.width <= sheet.width);
  assert.deepEqual(details.nextOperations, []);
});

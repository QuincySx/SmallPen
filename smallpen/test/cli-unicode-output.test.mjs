import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { variantDifferences } from "../apps/cli/bin/design-text.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const emoji = "\u{1f9f0}";
const sample = (length) => "a".repeat(length) + emoji + " xyz";

function run(args, status = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8" });
  assert.equal(result.status, status, result.stdout || result.stderr);
  return JSON.parse(result.stdout);
}

const page = (text) => pageHtml('<body class="bg-[#ffffff]"><p data-name="Label" class="text-[#ffffff]">' + text + "</p></body>");
async function fixture(t, text) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-unicode-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return writePackage(join(root, "demo.smallpen"), { "pages/Home.html": page(text) });
}

test("outline excerpts omit a whole emoji and count the omitted characters", async (t) => {
  const path = await fixture(t, sample(58));
  const { text } = run(["view", path, "--page", "Home", "--stdout"]);
  assert.ok(text.isWellFormed());
  assert.ok(text.includes("a".repeat(58) + '…" (+5 chars)'));
});

test("compact specs contain a valid quoted excerpt in JSON replies and saved text", async (t) => {
  const content = "\u90e8".repeat(119) + emoji + " xyz";
  const path = await fixture(t, content);
  const { text } = run(["view", path, "--page", "Home", "--as", "spec", "--stdout"]);
  const quoted = text.match(/text: (".*?") · /)[1];
  assert.ok(JSON.parse(quoted).isWellFormed());
  assert.match(quoted, /\+5 chars/);
  const output = join(path, "..", "spec.txt");
  run(["export", path, "--page", "Home", "--format", "spec", "--output", output]);
  assert.equal(await readFile(output, "utf8"), text + "\n");
  const full = run(["view", path, "--page", "Home", "--as", "spec", "--full", "--stdout"]);
  assert.ok(full.text.includes(content));
});

test("render issue excerpts keep complete characters", async (t) => {
  const path = await fixture(t, sample(38));
  const result = run(["view", path, "--page", "Home", "--as", "issues", "--full", "--stdout"]);
  const contrast = result.issues.find(({ code }) => code === "low_text_contrast");
  assert.equal(contrast.text, "a".repeat(38) + "…");
});

test("variant summaries keep complete characters", () => {
  const variant = (size, text) => ({
    selection: { size },
    rootId: "label",
    nodes: { label: { name: "Title", type: "TEXT", text } },
  });
  const set = {
    name: "Button",
    axes: [{ id: "size", name: "Size" }],
    variants: [variant("normal", "First"), variant("large", sample(39))],
  };
  assert.ok(variantDifferences(set).isWellFormed());
});

test("the changes report keeps complete characters on both sides of an edit", async (t) => {
  const path = await fixture(t, "Before");
  const start = run(["check", path]);
  await writeFile(join(path, "pages/Home.html"), page(sample(44)));
  run(["check", path]);
  const delta = run(["changes", path, "--since", start.revision]);
  assert.match(delta.text, /Before/);
  assert.ok(delta.text.isWellFormed());
});

test("bounded invalid option values keep complete characters", () => {
  const { error } = run(["view", "missing.smallpen", "--as", sample(255)], 1);
  assert.equal(error.details.received, "a".repeat(255) + "…");
});

test("bounded error messages retain the original text in the full result file", async () => {
  const command = sample(1023 - "Unknown command: ".length) + "b".repeat(9000);
  const reply = run([command], 1);
  assert.ok(reply.error.message.isWellFormed());
  const full = JSON.parse(await readFile(reply.resultFile.path, "utf8"));
  assert.ok(full.error.message.includes(command));
});

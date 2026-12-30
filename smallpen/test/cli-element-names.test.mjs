import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { elementPath, findElement } from "@smallpen/core";
import { pageHtml } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
function run(args, expected = 0) {
  const result = spawnSync(process.execPath, [cli, ...args, "--json", "--stdout"], { encoding: "utf8" });
  assert.equal(result.status, expected, result.stdout || result.stderr);
  return JSON.parse(result.stdout);
}

async function fixture(t, nested) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-element-name-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { packagePath } = run(["init", join(root, "demo.smallpen")]);
  await mkdir(join(packagePath, "pages"), { recursive: true });
  await writeFile(join(packagePath, "pages/Board.html"), pageHtml(`<body class="bg-[#ffffff]">
  <p data-name="Read / Write" class="text-[#222222] w-[99px] h-[28px]">Literal</p>
  ${nested ? '<div data-name="Read" class="top-[60px] w-[120px] h-[50px]"><p data-name="Write" class="text-[#222222] w-[77px] h-[28px]">Nested</p></div>' : ""}
</body>`));
  assert.equal(run(["check", packagePath]).ok, true);
  return [packagePath, "--page", "Board", "--element"];
}

test("a literal slash name from the suggested elements is directly selectable", async (t) => {
  const target = await fixture(t, false);
  const { error } = run(["view", ...target, "Missing"], 1);
  assert.ok(error.details.elements.includes("Read / Write"));
  assert.match(run(["view", ...target, "Read / Write"]).text, /Literal/);
});

test("a slash name and a path require a choice with executable suggestions for all three readers", async (t) => {
  const target = await fixture(t, true);
  const selector = "Read / Write";
  const { error } = run(["view", ...target, selector], 1);
  assert.equal(error.code, "ambiguous_element");
  assert.equal(run(["export", ...target, selector, "--format", "png"], 1).error.code, error.code);
  assert.equal(run(["check", ...target, selector, "--render"], 1).error.code, error.code);
  const choices = error.details.elements;
  assert.equal(choices.length, 2);
  const widths = [];
  for (const choice of choices) {
    const preview = run(["view", ...target, choice, "--as", "png"]);
    const image = run(["export", ...target, choice, "--format", "png"]);
    assert.equal(preview.renderHash, image.renderHash);
    const check = run(["check", ...target, choice, "--render"]);
    assert.equal(check.renderOk, true, JSON.stringify(check.render));
    widths.push(image.width);
  }
  assert.deepEqual(widths.sort(), [77, 99]);
});

const nodes = {
  root: { name: "Root", children: ["literal", "group", "brackets"] },
  literal: { name: "Read / Write" },
  group: { name: "Read", children: ["leaf"] },
  leaf: { name: "Write" },
  brackets: { name: "Read / Write [2]" },
};
const pick = (text) => findElement(nodes, "root", text, "Board");

test("literal numbered names take priority and reverse lookup still identifies each element", () => {
  assert.equal(pick("Read / Write [2]"), "brackets");
  assert.equal(pick(elementPath(nodes, "root", "literal")), "literal");
  assert.equal(pick(elementPath(nodes, "root", "leaf")), "leaf");
  assert.throws(() => pick("Root"), { code: "unknown_element" });
});

for (const selector of ["Write[0]", "Write[2]"]) {
  test(`an out-of-range element index in ${selector} reports the one-based range`, () => {
    assert.throws(() => pick(selector), (error) => {
      assert.equal(error.code, "unknown_element");
      assert.match(error.message, /start at 1/);
      assert.equal(error.details.maximum, 1);
      assert.equal(pick(error.details.elements[0]), "leaf");
      return true;
    });
  });
}

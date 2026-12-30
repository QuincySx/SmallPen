import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { openPackage } from "@smallpen/local-package";
import { designChanges } from "../packages/core/src/design-diff.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

async function compare(t, before, after) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-renames-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const load = async (name, files) => openPackage(await writePackage(join(dir, name + ".smallpen"), files));
  return designChanges(await load("Before", before), await load("After", after));
}

const component = (name, title, width, color, props = "") =>
  `<sp-component name="${name}" ${props}><div class="w-[${width}px] h-[110px] bg-[${color}]"><p data-name="Title">${title}</p></div></sp-component>`;

for (const props of ["", 'props="Size: small | large"']) {
  test(`same child names and ${props || "no properties"} do not establish a component rename`, async t => {
    const changes = await compare(t, {
      "components/Shipping.html": component("Shipping", "Before", 241, "#555555", props),
    }, {
      "components/Logout.html": component("Logout", "Account deletion", 331, "#ab33cd", props),
    });
    assert.deepEqual(changes.filter(x => x.kind === "component").map(x => [x.name, x.change]),
      [["Logout", "added"], ["Shipping", "removed"]]);
  });
}

test("an unchanged component can be renamed while a variant value is added", async t => {
  const changes = await compare(t, {
    "components/Tag.html": component("Tag", "Pending", 90, "#555555", 'props="Tone: neutral | success"'),
  }, {
    "components/Badge.html": component("Badge", "Pending", 90, "#555555", 'props="Tone: neutral | success | danger"'),
  });
  assert.ok(changes.some(x => x.name === "Badge" && x.change === "renamed" && x.detail === "was Tag"));
  assert.ok(changes.some(x => x.name === "Badge (Tone: danger)" && x.change === "added"));
});

test("renames compare the unbound properties of every paint, ignoring only the bound value", async t => {
  const files = (name, ink, background, border) => ({
    "tokens.css": `:root { --color-ink: ${ink}; }`,
    [`components/${name}.html`]: `<sp-component name="${name}">
      <div class="w-[52px] h-[32px] bg-[var(--color-ink),${background}] border-[${border}px_var(--color-ink)]"></div>
    </sp-component>`,
  });
  const before = files("Tag", "#333333", "#aaaaaa", 1);
  const changes = async (...props) => (await compare(t, before, files("Badge", "#555555", ...props)))
    .filter(item => item.kind === "component").map(item => item.change).sort();
  assert.deepEqual(await changes("#aaaaaa", 1), ["renamed"]);
  assert.deepEqual(await changes("#bbbbbb", 1), ["added", "removed"]);
  assert.deepEqual(await changes("#aaaaaa", 2), ["added", "removed"]);
});

test("two identical new definitions cannot both be a unique replacement", async t => {
  const chip = name => component(name, "Pending", 104, "#222222");
  const changes = await compare(t, {
    "components/Tag.html": chip("Tag"),
  }, {
    "components/Labels.html": chip("Badge") + chip("Pill"),
  });
  assert.deepEqual(changes.filter(x => x.kind === "component").map(x => x.change).sort(),
    ["added", "added", "removed"]);
});

test("a unique unchanged layer can be renamed, but identical copies are ambiguous", async t => {
  const layer = (name, text) => `<p data-name="${name}">${text}</p>`;
  const page = body => pageHtml(`<body>${body}</body>`);
  const changes = await compare(t, {
    "pages/Home.html": page(layer("Title", "Order details") + layer("Action", "Click")),
  }, {
    "pages/Home.html": page(layer("Heading", "Order details") + layer("Primary", "Click") + layer("Secondary", "Click")),
  });
  const edits = changes.filter(x => x.kind === "page");
  assert.deepEqual(edits.filter(x => x.change === "renamed").map(x => x.element), ["Heading"]);
  assert.deepEqual(edits.filter(x => x.change === "removed").map(x => x.element), ["Action"]);
  assert.deepEqual(edits.filter(x => x.change === "added").map(x => x.element).sort(), ["Primary", "Secondary"]);
});

test("frames with the same child name and plain rectangles with different designs are separate edits", async t => {
  const page = (name, color, words) => pageHtml(`<body>
    <div data-name="${name}" class="bg-[${color}] w-[130px] h-[70px]"><p data-name="Title">${words}</p></div>
    <div data-shape="rectangle" data-name="${name} icon" class="bg-[${color}] w-[20px] h-[20px]"></div>
  </body>`);
  const changes = await compare(t,
    { "pages/Home.html": page("Details", "#555555", "Before") },
    { "pages/Home.html": page("Warning", "#ab33cd", "Account deletion") });
  const edits = changes.filter(x => x.kind === "page");
  assert.ok(edits.every(x => x.change !== "renamed"));
  for (const name of ["Details", "Details icon"]) assert.ok(edits.some(x => x.element === name && x.change === "removed"));
  for (const name of ["Warning", "Warning icon"]) assert.ok(edits.some(x => x.element === name && x.change === "added"));
});

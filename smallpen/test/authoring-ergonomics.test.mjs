import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { decodePackageFiles, encodePackage } from "@smallpen/core";
import { inspectMedia, openPackage } from "@smallpen/local-package";
import { parseShadow } from "../packages/core/src/html-format/vocabulary.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

// Minimal 1x1 PNG for image-backdrop scrim tests.
const ONE_BY_ONE_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function runCli(args, expectedStatus = 0) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  if (expectedStatus !== undefined) {
    assert.equal(result.status, expectedStatus, result.stderr || result.stdout);
  }
  return result;
}

// Build a valid minimal SFNT binary with an unsupported cmap format 6 table.
function sfntWithUnsupportedCmap6() {
  const cmap = Buffer.alloc(24);
  cmap.writeUInt16BE(0, 0); // version
  cmap.writeUInt16BE(1, 2); // numTables
  cmap.writeUInt16BE(0, 4); // platformID = 0 (Unicode)
  cmap.writeUInt16BE(3, 6); // encodingID = 3
  cmap.writeUInt32BE(12, 8); // offset = 12
  cmap.writeUInt16BE(6, 12); // format = 6 (unsupported by opentype.js)
  cmap.writeUInt16BE(12, 14); // length = 12
  cmap.writeUInt16BE(0, 16); // language
  cmap.writeUInt16BE(65, 18); // firstCode = 'A'
  cmap.writeUInt16BE(1, 20); // entryCount = 1
  cmap.writeUInt16BE(1, 22); // glyphIdArray[0] = 1

  const head = Buffer.alloc(54);
  head.writeUInt32BE(0x00010000, 0);
  head.writeUInt32BE(0x5f0f3cf5, 12); // magicNumber
  head.writeUInt16BE(1000, 18); // unitsPerEm

  const tables = [
    { tag: "cmap", data: cmap },
    { tag: "head", data: head },
  ];
  const headerSize = 12 + tables.length * 16;
  const align4 = (n) => (n + 3) & ~3;
  let total = headerSize;
  for (const t of tables) total += align4(t.data.length);
  const out = Buffer.alloc(total);
  out.writeUInt32BE(0x00010000, 0);
  out.writeUInt16BE(tables.length, 4);
  out.writeUInt16BE(32, 6);
  out.writeUInt16BE(1, 8);
  out.writeUInt16BE(0, 10);
  let offset = headerSize;
  for (let i = 0; i < tables.length; i += 1) {
    const pos = 12 + i * 16;
    out.write(tables[i].tag, pos, 4, "ascii");
    out.writeUInt32BE(0, pos + 4);
    out.writeUInt32BE(offset, pos + 8);
    out.writeUInt32BE(tables[i].data.length, pos + 12);
    tables[i].data.copy(out, offset);
    offset += align4(tables[i].data.length);
  }
  return out;
}

test("parseShadow accepts rgba() and space-separated rgb() colors and tokens.css gives shadow hints", async () => {
  assert.deepEqual(parseShadow("0px 2px 8px 0px rgba(0, 0, 0, 0.35)"), {
    offsetX: 0,
    offsetY: 2,
    blur: 8,
    spread: 0,
    color: "#00000059",
  });
  assert.deepEqual(parseShadow("0 4px 12px rgb(15 23 42 / 20%)"), {
    offsetX: 0,
    offsetY: 4,
    blur: 12,
    spread: 0,
    color: "#0f172a33",
  });
  assert.equal(parseShadow("0px 2px 8px rgba(300, 0, 0, 0.5)"), undefined);

  const files = new Map([
    ["index.html", '<!doctype html><html><head><title>Shadows</title><meta name="smallpen:package-id" content="pkg_shadows001"></head></html>'],
    ["tokens.css", ":root {\n  --shadow-ok: 0px 2px 8px rgba(0, 0, 0, 0.35);\n  --shadow-bad: not-a-shadow;\n}\n"],
  ]);
  const decoded = await decodePackageFiles(files, { inspectMedia: (bytes) => inspectMedia(bytes) });
  const bad = decoded.issues.find((issue) => issue.code === "invalid_token_value");
  assert.ok(bad, JSON.stringify(decoded.issues));
  assert.match(bad.message, /0px 2px 8px 0px #00000059/);
  assert.ok(decoded.issues.filter((i) => i.severity === "error").length === 1);
});

test("svg accepts stroke-width tokens, multiple paths, component usage, and nested Icon overrides", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-svg-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "Icons.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #ffffff;
  --color-accent: #1d4ed8;
  --color-ink: #0f172a;
  --color-on-accent: #ffffff;
  --border-focus: 2px;
  --spacing-sm: 8px;
  --radius-control: 6px;
  --type-label: 600 13px/1.3 "Source Sans Pro";
}`,
    "components/Icon.html": `<sp-component name="Icon" props="Glyph: arrow | check">
  <div data-name="Icon" class="flex items-center justify-center w-[20px] h-[20px]">
    <svg data-name="Vector" viewBox="0 0 20 20" class="w-[16px] h-[16px] stroke-ink stroke-focus">
      <path d="M4 10 L16 10"></path>
      <path d="m11 5 5 5 -5 5"></path>
    </svg>
  </div>
  <sp-variant when="Glyph: check">
    <svg data-name="Vector" viewBox="0 0 20 20" class="w-[16px] h-[16px] stroke-ink stroke-focus">
      <path d="M4 10 L8 14 L16 6"></path>
    </svg>
  </sp-variant>
</sp-component>`,
    "components/ToolButton.html": `<sp-component name="ToolButton" props="State: default | active">
  <div data-name="ToolButton" class="flex flex-row items-center gap-sm px-sm py-sm rounded-control bg-surface">
    <sp-use data-name="Icon" component="Icon" props="Glyph: arrow"></sp-use>
    <p data-name="Label" class="type-label text-ink">Arrow</p>
  </div>
  <sp-variant when="State: active" class="bg-accent">
    <sp-use data-name="Icon">
      <svg data-name="Vector" class="stroke-on-accent stroke-focus"></svg>
    </sp-use>
    <p data-name="Label" class="text-on-accent">Arrow</p>
  </sp-variant>
</sp-component>`,
    "pages/Home.html": pageHtml(`<body class="flex flex-row items-center gap-sm w-[320px] h-[120px] p-sm bg-surface">
  <sp-use data-name="BtnArrow" component="ToolButton" props="State: default"></sp-use>
  <sp-use data-name="BtnCheck" component="ToolButton" props="State: active">
    <sp-use data-name="Icon" props="Glyph: check"></sp-use>
    <p data-name="Label">Done</p>
  </sp-use>
</body>`),
  });

  const reply = JSON.parse(runCli(["check", pkg, "--render", "--json"]).stdout);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.errors, 0);
  assert.equal(reply.renderOk, true, JSON.stringify(reply.render));
  assert.equal(reply.render.visualStatus, "no-issues-found", JSON.stringify(reply.render));

  // Verify lossless HTML round-trip for variant <svg> paths (scaled from viewBox 0 0 20 20 into 16x16) and nested Icon overrides.
  const snapshot = await openPackage(pkg);
  const { files: encoded } = encodePackage(snapshot);
  const iconHtml = encoded.get("components/Icon.html");
  assert.match(iconHtml, /M3\.2 8 L12\.8 8 M8\.8 4 l4 4 l-4 4/);
  assert.match(iconHtml, /M3\.2 8 L6\.4 11\.2 L12\.8 4\.8/);
  const redecoded = await decodePackageFiles(encoded);
  assert.deepEqual(redecoded.issues.filter((issue) => issue.severity === "error"), []);
});

test("component root w-full suggests a literal preview width instead of a one-off size token", async () => {
  const files = new Map([
    ["index.html", '<!doctype html><html><head><title>Width</title><meta name="smallpen:package-id" content="pkg_width0001"></head></html>'],
    ["tokens.css", ":root { --color-ink: #111111; }"],
    ["components/Row.html", '<sp-component name="Row"><div class="flex flex-row w-full h-[32px]"><p class="text-ink">Row</p></div></sp-component>'],
  ]);
  const decoded = await decodePackageFiles(files, { inspectMedia: (bytes) => inspectMedia(bytes) });
  const issue = decoded.issues.find((entry) => entry.code === "layout_not_in_app");
  assert.ok(issue, JSON.stringify(decoded.issues));
  assert.match(issue.message, /default preview size like w-\[280px\]/);
  assert.match(issue.message, /<sp-use>/);
});

test("transparent reusable component passes render checks while transparent page still skips contrast", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-transparent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "Transparent.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #ffffff;
  --color-ink: #0f172a;
  --spacing-sm: 8px;
  --type-label: 600 13px/1.3 "Source Sans Pro";
}`,
    "components/FieldRow.html": `<sp-component name="FieldRow">
  <div data-name="FieldRow" class="flex flex-row items-center w-[240px] h-[36px] px-sm">
    <p data-name="Label" class="type-label text-ink">Username</p>
  </div>
</sp-component>`,
    "pages/Home.html": pageHtml(`<body class="flex flex-col w-[320px] h-[160px] p-sm bg-surface">
  <sp-use data-name="UserRow" component="FieldRow" class="w-full"></sp-use>
</body>`),
  });

  const clean = JSON.parse(runCli(["check", pkg, "--render", "--json"]).stdout);
  assert.equal(clean.renderOk, true, JSON.stringify(clean.render));
  assert.equal(clean.render.coverage.skippedCount, 0);
  assert.equal(clean.render.visualStatus, "no-issues-found");

  // A page without a background still reports skipped text-contrast.
  await writeFile(join(pkg, "pages/Home.html"), pageHtml('<body><p class="text-ink">Unbacked</p></body>'));
  const unbacked = JSON.parse(runCli(["check", pkg, "--render", "--page", "Home", "--json"]).stdout);
  assert.equal(unbacked.renderOk, false);
  assert.ok(unbacked.render.coverage.skipped.some((skip) => skip.check === "text-contrast"));
});

test("translucent scrim over photo verifies provable WCAG pass and provable contrast failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-scrim-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "Scrim.smallpen"), {
    "tokens.css": `:root {
  --color-canvas: #111318;
  --color-scrim-dark: #090b10cc;
  --color-scrim-weak: #090b1033;
  --color-scrim-whisper: #090b1005;
  --color-ink-light: #f8fafc;
  --color-ink-mid: #767676;
  --color-ink-dark: #111827;
  --spacing-md: 12px;
  --type-body: 600 14px/1.3 "Source Sans Pro";
}`,
    "pages/GoodScrim.html": pageHtml(`<body class="flex items-center justify-center w-[320px] h-[200px] bg-canvas">
  <div data-name="Photo" class="flex items-center justify-center w-[280px] h-[160px] bg-[url(../assets/frame.png)]">
    <div data-name="Scrim" class="flex items-center justify-center px-md py-md bg-scrim-dark">
      <p data-name="Caption" class="type-body text-ink-light">Provably readable</p>
    </div>
  </div>
</body>`),
    "pages/BadScrim.html": pageHtml(`<body class="flex items-center justify-center w-[320px] h-[200px] bg-canvas">
  <div data-name="Photo" class="flex items-center justify-center w-[280px] h-[160px] bg-[url(../assets/frame.png)]">
    <div data-name="Scrim" class="flex items-center justify-center px-md py-md bg-scrim-dark">
      <p data-name="Caption" class="type-body text-ink-dark">Provably unreadable</p>
    </div>
  </div>
</body>`),
    "pages/WeakScrim.html": pageHtml(`<body class="flex items-center justify-center w-[320px] h-[200px] bg-canvas">
  <div data-name="Photo" class="flex items-center justify-center w-[280px] h-[160px] bg-[url(../assets/frame.png)]">
    <div data-name="Scrim" class="flex items-center justify-center px-md py-md bg-scrim-weak">
      <p data-name="Caption" class="type-body text-ink-light">Depends on photo</p>
    </div>
  </div>
</body>`),
    "pages/ImgBackdrop.html": pageHtml(`<body class="w-[320px] h-[200px] bg-canvas">
  <img data-name="Photo" src="../assets/frame.png" class="left-[20px] top-[20px] w-[280px] h-[160px]" />
  <div data-name="Scrim" class="left-[60px] top-[60px] w-[200px] h-[60px] flex items-center justify-center bg-scrim-weak">
    <p data-name="Caption" class="type-body text-ink-light">Over img element</p>
  </div>
</body>`),
    "pages/MidGrayScrim.html": pageHtml(`<body class="flex items-center justify-center w-[320px] h-[200px] bg-canvas">
  <div data-name="Photo" class="flex items-center justify-center w-[280px] h-[160px] bg-[url(../assets/frame.png)]">
    <div data-name="Scrim" class="flex items-center justify-center px-md py-md bg-scrim-whisper">
      <p data-name="Caption" class="type-body text-ink-mid">Mid gray over photo</p>
    </div>
  </div>
</body>`),
  });
  await mkdir(join(pkg, "assets"), { recursive: true });
  await writeFile(join(pkg, "assets/frame.png"), ONE_BY_ONE_PNG);

  const good = JSON.parse(runCli(["check", pkg, "--render", "--page", "GoodScrim", "--json"]).stdout);
  assert.equal(good.renderOk, true, JSON.stringify(good.render));
  assert.equal(good.render.coverage.skippedCount, 0);
  assert.equal(good.render.visualStatus, "no-issues-found");

  const bad = JSON.parse(runCli(["check", pkg, "--render", "--page", "BadScrim", "--json"]).stdout);
  assert.equal(bad.renderOk, true, JSON.stringify(bad.render));
  assert.equal(bad.render.visualStatus, "issues");
  assert.ok(bad.render.issues.some((issue) => issue.code === "low_text_contrast"));

  const weak = JSON.parse(runCli(["check", pkg, "--render", "--page", "WeakScrim", "--json"]).stdout);
  assert.equal(weak.renderOk, false);
  assert.ok(weak.render.coverage.skipped.some((skip) => skip.check === "text-contrast"));

  const overImg = JSON.parse(runCli(["check", pkg, "--render", "--page", "ImgBackdrop", "--json"]).stdout);
  assert.equal(overImg.renderOk, false, JSON.stringify(overImg.render));
  assert.ok(overImg.render.coverage.skipped.some((skip) => skip.check === "text-contrast"));

  const midGray = JSON.parse(runCli(["check", pkg, "--render", "--page", "MidGrayScrim", "--json"]).stdout);
  assert.equal(midGray.renderOk, false, JSON.stringify(midGray.render));
  assert.ok(midGray.render.coverage.skipped.some((skip) => skip.check === "text-contrast"));
});

test("info-only possible_overlap keeps visualStatus at no-issues-found while reporting the info finding", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-overlap-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "Overlap.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #14171e;
  --color-track: #1b1f29;
  --color-playhead: #c8143f;
}`,
    "pages/Timeline.html": pageHtml(`<body class="w-[320px] h-[120px] bg-surface">
  <div data-name="Track" class="left-[16px] top-[24px] w-[280px] h-[48px] bg-track"></div>
  <div data-name="Playhead" class="left-[120px] top-[12px] w-[2px] h-[80px] bg-playhead"></div>
</body>`),
  });

  const reply = JSON.parse(runCli(["check", pkg, "--render", "--json"]).stdout);
  assert.equal(reply.renderOk, true, JSON.stringify(reply.render));
  assert.equal(reply.render.visualStatus, "no-issues-found");
  assert.ok(reply.render.issues.some((issue) => issue.code === "possible_overlap" && issue.severity === "info"));
});

test("static check rejects SFNT fonts with unsupported cmap tables and names the font file", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-font-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "FontCheck.smallpen"), {
    "tokens.css": `@font-face {
  font-family: "LegacyMono";
  src: url("./assets/fonts/LegacyMono.ttf");
  font-weight: 400;
  font-style: normal;
}
:root {
  --color-surface: #ffffff;
  --color-ink: #0f172a;
  --type-mono: 400 12px/1.4 "LegacyMono";
}`,
    "pages/Home.html": pageHtml('<body class="w-[240px] h-[120px] bg-surface"><p class="type-mono text-ink">hello</p></body>'),
  });
  await mkdir(join(pkg, "assets/fonts"), { recursive: true });
  await writeFile(join(pkg, "assets/fonts/LegacyMono.ttf"), sfntWithUnsupportedCmap6());

  const reply = JSON.parse(runCli(["check", pkg, "--json"], 1).stdout);
  assert.equal(reply.ok, false);
  const fontIssue = reply.issues.find((issue) => issue.code === "unsupported_font_file");
  assert.ok(fontIssue, JSON.stringify(reply.issues));
  assert.match(fontIssue.message, /assets\/fonts\/LegacyMono\.ttf/);
  assert.match(fontIssue.message, /cmap/i);

  // Wrong magic bytes (e.g. an HTML 404 saved as .ttf) also fail static check.
  await writeFile(join(pkg, "assets/fonts/LegacyMono.ttf"), Buffer.from("<html>404</html>"));
  const badMagic = JSON.parse(runCli(["check", pkg, "--json"], 1).stdout);
  assert.equal(badMagic.ok, false);
  assert.ok(badMagic.issues.some((issue) => issue.code === "unsupported_font_file"), JSON.stringify(badMagic.issues));
});

test("fill-none, stroke-none, @font-face format(), and img src override guidance work cleanly", async () => {
  const files = new Map([
    ["index.html", '<!doctype html><html><head><title>Polish</title><meta name="smallpen:package-id" content="pkg_polish001"></head></html>'],
    [
      "tokens.css",
      `@font-face {
  font-family: "CustomMono";
  src: url("./assets/fonts/CustomMono.ttf") format("truetype");
  font-weight: 400;
  font-style: normal;
}
:root {
  --color-surface: #ffffff;
  --color-ink: #0f172a;
  --border-icon: 1.5px;
}`,
    ],
    ["assets/fonts/CustomMono.ttf", new Uint8Array([0x00, 0x01, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0])],
    ["assets/a.png", ONE_BY_ONE_PNG],
    ["assets/b.png", ONE_BY_ONE_PNG],
    [
      "components/Card.html",
      `<sp-component name="Card" props="Mode: a | b">
  <div data-name="Card" class="flex flex-col w-[120px] h-[120px] bg-surface">
    <svg data-name="Glyph" viewBox="0 0 16 16" class="w-[16px] h-[16px] fill-none stroke-ink stroke-icon">
      <path d="M2 8 L14 8"></path>
    </svg>
    <img data-name="Photo" src="../assets/a.png" class="w-[80px] h-[80px]" />
  </div>
  <sp-variant when="Mode: b">
    <img data-name="Photo" src="../assets/b.png" />
  </sp-variant>
</sp-component>`,
    ],
    [
      "pages/Home.html",
      pageHtml(`<body class="w-[240px] h-[200px] bg-surface">
  <sp-use data-name="Item" component="Card">
    <svg data-name="Glyph" class="stroke-none"></svg>
    <img data-name="Photo" src="../assets/b.png" />
  </sp-use>
</body>`),
    ],
  ]);

  const decoded = await decodePackageFiles(files, { inspectMedia: (bytes) => inspectMedia(bytes) });
  const errors = decoded.issues.filter((issue) => issue.severity === "error");
  assert.equal(errors.length, 2, JSON.stringify(errors));
  assert.ok(errors.every((issue) => issue.code === "override_not_allowed" && /bg-\[url/.test(issue.message)), JSON.stringify(errors));
  assert.ok(!decoded.issues.some((issue) => issue.code === "invalid_font_face" || issue.code === "unknown_token"));
});

test("single-option :root[data-base=\"default\"] keeps shared :root empty and round-trips cleanly", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-base-group-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "BaseGroup.smallpen"), {
    "index.html": '<!doctype html><html data-base="default" data-color="dark"><head><title>BaseGroup</title><meta name="smallpen:package-id" content="pkg_basegrp01"></head></html>',
    "tokens.css": `:root[data-base="default"] {
  --spacing-md: 12px;
  --radius-sm: 6px;
  --type-body: 400 13px/1.4 "Source Sans Pro";
}

:root[data-color="dark"] {
  --color-surface: #121721;
  --color-ink: #f1f5f9;
}

:root[data-color="light"] {
  --color-surface: #ffffff;
  --color-ink: #0f172a;
}
`,
    "pages/Home.html": pageHtml('<body class="flex w-[240px] h-[120px] p-md rounded-sm bg-surface"><p class="type-body text-ink">Clean</p></body>'),
  });

  const reply = JSON.parse(runCli(["check", pkg, "--render", "--all-themes", "--json"]).stdout);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.renderOk, true, JSON.stringify(reply.render));
  assert.deepEqual(reply.render.combinations, ["base/default + color/dark", "base/default + color/light"]);

  const snapshot = await openPackage(pkg);
  const { files: encoded } = encodePackage(snapshot);
  const css = encoded.get("tokens.css");
  assert.doesNotMatch(css, /^:root\s*\{\s*--/m);
  assert.match(css, /:root\[data-base="default"\]/);
  assert.match(css, /:root\[data-color="dark"\]/);
  assert.match(css, /:root\[data-color="light"\]/);
});

test("svg viewBox maps coordinates with xMidYMid meet and stays idempotent on round-trip", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-viewbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "ViewBox.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #ffffff;
  --color-ink: #0f172a;
}`,
    "pages/Home.html": pageHtml(`<body class="flex flex-row gap-[8px] w-[320px] h-[120px] bg-surface">
  <svg data-name="Wide" viewBox="0 0 24 12" class="w-[16px] h-[16px] stroke-ink stroke-[1.5px] fill-none">
    <path d="m0 6 24 0"></path>
    <path d="m12-3 6 6"></path>
  </svg>
  <svg data-name="Arc" viewBox="0 0 24 24" class="w-[12px] h-[12px] stroke-ink stroke-[1.5px] fill-none">
    <path d="M4 12a8 8 0 0116 0a8 8 0 10-16 0Z"></path>
  </svg>
  <svg data-name="Offset" viewBox="4 2 16 16" class="w-[16px] h-[16px] stroke-ink stroke-[1.5px] fill-none">
    <path d="M4 2 L20 18"></path>
  </svg>
  <div data-name="Holder" class="flex w-[12px] h-[12px]">
    <svg data-name="FillBox" viewBox="0 0 24 24" class="w-full h-full stroke-ink stroke-[1.5px] fill-none">
      <path d="M0 0 L24 24"></path>
    </svg>
  </div>
</body>`),
  });

  const snapshot = await openPackage(pkg);
  const screenKey = snapshot.manifest.entries.screens[0];
  const nodes = Object.values(snapshot.entries[screenKey].presentations[0].nodes);
  const byName = (name) => nodes.find((node) => node.name === name);
  // 24x12 -> 16x16: scale = 2/3, ty = (16 - 8)/2 = 4; initial lowercase `m` is absolute and compact second-path `m12-3` also normalizes to absolute `M`
  assert.equal(byName("Wide").pathData, "M0 8 l16 0 M8 2 l4 4");
  // 24x24 -> 12x12: scale = 0.5, compact arc flags 01 and 10 parsed as separate flags
  assert.equal(byName("Arc").pathData, "M2 6 a4 4 0 0 1 8 0 a4 4 0 1 0 -8 0 Z");
  // Non-zero viewBox origin shifts coordinates into [0..16]
  assert.equal(byName("Offset").pathData, "M0 0 L16 16");
  // Deferred viewBox on w-full h-full resolves after seedGeometry
  assert.equal(byName("FillBox").pathData, "M0 0 L12 12");

  // Round-trip stays idempotent (encoded <svg> omits viewBox so re-decoding keeps exact paths)
  const { files: encoded } = encodePackage(snapshot);
  const redecoded = await decodePackageFiles(encoded);
  assert.deepEqual(redecoded.issues.filter((issue) => issue.severity === "error"), []);
  const reNodes = Object.values(redecoded.values.get(screenKey).presentations[0].nodes);
  assert.equal(reNodes.find((node) => node.name === "Wide").pathData, "M0 8 l16 0 M8 2 l4 4");
  assert.equal(reNodes.find((node) => node.name === "Arc").pathData, "M2 6 a4 4 0 0 1 8 0 a4 4 0 1 0 -8 0 Z");

  // Invalid viewBox reports invalid_viewbox
  const bad = await decodePackageFiles(new Map([
    ["index.html", '<!doctype html><html><head><title>Bad</title><meta name="smallpen:package-id" content="pkg_badvb01"></head></html>'],
    ["tokens.css", ":root { --color-ink: #0f172a; }"],
    ["pages/Home.html", pageHtml('<body class="w-[100px] h-[100px]"><svg viewBox="0 0 0 24" class="w-[16px] h-[16px] fill-ink"><path d="M0 0 L10 10"></path></svg></body>')],
  ]));
  assert.ok(bad.issues.some((issue) => issue.code === "invalid_viewbox"), JSON.stringify(bad.issues));
});

test("standalone transparent component with translucent tint avoids false skipped text-contrast while pages still check", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-tint-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "TintRow.smallpen"), {
    "tokens.css": `:root {
  --color-canvas: #0f172a;
  --color-hover-tint: #3b82f624;
  --color-ink: #f8fafc;
  --type-label: 600 13px/1.3 "Source Sans Pro";
}`,
    "components/ListRow.html": `<sp-component name="ListRow" props="State: idle | selected">
  <div data-name="ListRow" class="flex flex-row items-center w-[220px] h-[36px] px-[12px]">
    <p data-name="Title" class="type-label text-ink">prod-gateway-01</p>
  </div>
  <sp-variant when="State: selected" class="bg-hover-tint"></sp-variant>
</sp-component>`,
    "pages/Home.html": pageHtml(`<body class="flex flex-col w-[320px] h-[160px] p-[16px] bg-canvas">
  <sp-use data-name="Row" component="ListRow" props="State: selected"></sp-use>
</body>`),
  });

  const reply = JSON.parse(runCli(["check", pkg, "--render", "--json"]).stdout);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.renderOk, true, JSON.stringify(reply.render));
  assert.equal(reply.render.visualStatus, "no-issues-found", JSON.stringify(reply.render));
  assert.equal(reply.render.coverage.skippedCount, 0, JSON.stringify(reply.render));
});

test("single-side border radius classes work with tokens, defaults, overrides, and round-trip", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-radius-sides-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "RadiusSides.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #ffffff;
  --color-panel: #e2e8f0;
  --radius-card: 10px;
  --radius-sm: 4px;
}`,
    "components/Panel.html": `<sp-component name="Panel">
  <div data-name="Panel" class="w-[120px] h-[60px] bg-panel rounded-t-card"></div>
</sp-component>`,
    "pages/Home.html": pageHtml(`<body class="flex flex-row gap-[8px] w-[480px] h-[120px] bg-surface">
  <div data-name="TopToken" class="w-[60px] h-[60px] bg-panel rounded-t-card"></div>
  <div data-name="RightDefault" class="w-[60px] h-[60px] bg-panel rounded-r-lg"></div>
  <div data-name="BottomLiteral" class="w-[60px] h-[60px] bg-panel rounded-b-[6px]"></div>
  <div data-name="LeftFull" class="w-[60px] h-[60px] bg-panel rounded-l-full"></div>
  <div data-name="TopZero" class="w-[60px] h-[60px] bg-panel rounded-card rounded-t-none"></div>
  <sp-use data-name="Overridden" component="Panel" class="rounded-b-sm"></sp-use>
</body>`),
  });

  const snapshot = await openPackage(pkg);
  const screenKey = snapshot.manifest.entries.screens[0];
  const nodes = Object.values(snapshot.entries[screenKey].presentations[0].nodes);
  const byName = (name) => nodes.find((node) => node.name === name);
  assert.deepEqual(byName("TopToken").cornerRadius, [10, 10, 0, 0]);
  assert.ok(byName("TopToken").tokenBindings?.radiusTopLeft);
  assert.ok(byName("TopToken").tokenBindings?.radiusTopRight);
  assert.equal(byName("TopToken").tokenBindings?.radiusBottomRight, undefined);
  assert.deepEqual(byName("RightDefault").cornerRadius, [0, 8, 8, 0]);
  assert.deepEqual(byName("BottomLiteral").cornerRadius, [0, 0, 6, 6]);
  assert.deepEqual(byName("LeftFull").cornerRadius, [9999, 0, 0, 9999]);
  assert.deepEqual(byName("TopZero").cornerRadius, [0, 0, 10, 10]);
  assert.deepEqual(byName("Overridden").cornerRadius, [10, 10, 4, 4]);
  assert.ok(byName("Overridden").tokenBindings?.radiusTopLeft);
  assert.ok(byName("Overridden").tokenBindings?.radiusTopRight);
  assert.ok(byName("Overridden").tokenBindings?.radiusBottomRight);
  assert.ok(byName("Overridden").tokenBindings?.radiusBottomLeft);

  const { files: encoded } = encodePackage(snapshot);
  const redecoded = await decodePackageFiles(encoded);
  assert.deepEqual(redecoded.issues.filter((issue) => issue.severity === "error"), []);
  const reNodes = Object.values(redecoded.values.get(screenKey).presentations[0].nodes);
  assert.deepEqual(reNodes.find((node) => node.name === "TopToken").cornerRadius, [10, 10, 0, 0]);
  assert.deepEqual(reNodes.find((node) => node.name === "Overridden").cornerRadius, [10, 10, 4, 4]);
});

test("svg overrides preserve inherited fills, round-trip fill-none/stroke-none/stroke tokens, and reject <path> in <sp-use>", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-svg-overrides-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "SvgOverrides.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #ffffff;
  --color-ink: #0f172a;
  --color-accent: #1d4ed8;
  --border-icon: 2px;
}`,
    "components/Badge.html": `<sp-component name="Badge" props="Style: outlined | filled">
  <div data-name="Badge" class="flex items-center justify-center w-[24px] h-[24px]">
    <svg data-name="Glyph" viewBox="0 0 16 16" class="w-[16px] h-[16px] fill-ink stroke-accent stroke-icon">
      <path d="M2 8 L14 8"></path>
    </svg>
  </div>
  <sp-variant when="Style: filled">
    <svg data-name="Glyph" class="stroke-none"></svg>
  </sp-variant>
</sp-component>`,
    "pages/Home.html": pageHtml(`<body class="flex flex-row gap-[8px] w-[240px] h-[80px] bg-surface">
  <sp-use data-name="Dimmed" component="Badge">
    <svg data-name="Glyph" class="opacity-50"></svg>
  </sp-use>
  <sp-use data-name="NoFillNoStroke" component="Badge">
    <svg data-name="Glyph" class="fill-none stroke-none"></svg>
  </sp-use>
</body>`),
  });

  const snapshot = await openPackage(pkg);
  const screenKey = snapshot.manifest.entries.screens[0];
  const nodes = Object.values(snapshot.entries[screenKey].presentations[0].nodes);
  const dimmed = nodes.find((node) => node.name === "Dimmed");
  const cleared = nodes.find((node) => node.name === "NoFillNoStroke");
  // Dimming only opacity must NOT write an empty fills override that wipes the icon fill.
  assert.ok(!Object.keys(dimmed.instance.overrides ?? {}).some((key) => key.endsWith(":fills")), JSON.stringify(dimmed.instance.overrides));
  assert.ok(Object.entries(cleared.instance.overrides ?? {}).some(([key, value]) => key.endsWith(":fills") && Array.isArray(value) && value.length === 0));
  assert.ok(Object.entries(cleared.instance.overrides ?? {}).some(([key, value]) => key.endsWith(":strokes") && Array.isArray(value) && value.length === 0));

  const { files: encoded } = encodePackage(snapshot);
  const badgeHtml = encoded.get("components/Badge.html");
  const homeHtml = encoded.get("pages/Home.html");
  assert.match(badgeHtml, /stroke-icon/);
  assert.doesNotMatch(badgeHtml, /border-icon/);
  assert.match(badgeHtml, /stroke-none/);
  assert.match(homeHtml, /fill-none/);
  assert.match(homeHtml, /stroke-none/);

  const redecoded = await decodePackageFiles(encoded);
  assert.deepEqual(redecoded.issues.filter((issue) => issue.severity === "error"), []);

  // Putting <path> inside <sp-use><svg> reports override_not_allowed instead of missing_name.
  const badFiles = new Map(encoded);
  badFiles.set("pages/Home.html", pageHtml(`<body class="w-[240px] h-[80px] bg-surface">
  <sp-use data-name="Bad" component="Badge">
    <svg data-name="Glyph"><path d="M0 0 L10 10"></path></svg>
  </sp-use>
</body>`));
  const bad = await decodePackageFiles(badFiles);
  assert.ok(bad.issues.some((issue) => issue.code === "override_not_allowed"), JSON.stringify(bad.issues));
});

test("positioning classes accept spacing tokens including negative offsets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-ergonomics-offsets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "Offsets.smallpen"), {
    "tokens.css": `:root {
  --color-surface: #ffffff;
  --color-badge: #2563eb;
  --spacing-zero: 0px;
  --spacing-xs: 4px;
  --spacing-sm: 8px;
  --spacing-md: 16px;
}`,
    "pages/Home.html": pageHtml(`<body class="w-[200px] h-[100px] bg-surface">
  <div data-name="Start" class="left-md top-sm w-[40px] h-[20px] bg-badge"></div>
  <div data-name="End" class="right-sm bottom-xs w-[40px] h-[20px] bg-badge"></div>
  <div data-name="InsetAll" class="inset-sm bg-badge"></div>
  <div data-name="InsetAxes" class="inset-x-md inset-y-xs bg-badge"></div>
  <div data-name="Negative" class="-left-xs -top-sm w-[20px] h-[20px] bg-badge"></div>
  <div data-name="NegZero" class="-left-zero w-[20px] h-[20px] bg-badge"></div>
</body>`),
  });

  const snapshot = await openPackage(pkg);
  const screenKey = snapshot.manifest.entries.screens[0];
  const nodes = Object.values(snapshot.entries[screenKey].presentations[0].nodes);
  const byName = (name) => nodes.find((node) => node.name === name);
  assert.equal(byName("Start").x, 16);
  assert.equal(byName("Start").y, 8);
  assert.equal(byName("End").x, 200 - 40 - 8);
  assert.equal(byName("End").y, 100 - 20 - 4);
  assert.equal(byName("InsetAll").x, 8);
  assert.equal(byName("InsetAll").y, 8);
  assert.equal(byName("InsetAll").width, 200 - 16);
  assert.equal(byName("InsetAll").height, 100 - 16);
  assert.equal(byName("InsetAxes").x, 16);
  assert.equal(byName("InsetAxes").y, 4);
  assert.equal(byName("InsetAxes").width, 200 - 32);
  assert.equal(byName("InsetAxes").height, 100 - 8);
  assert.equal(byName("Negative").x, -4);
  assert.equal(byName("Negative").y, -8);
  assert.equal(Object.is(byName("NegZero").x, 0), true);

  const { files: encoded } = encodePackage(snapshot);
  const redecoded = await decodePackageFiles(encoded);
  assert.deepEqual(redecoded.issues.filter((issue) => issue.severity === "error"), []);
});



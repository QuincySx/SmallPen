import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const missing = String.fromCodePoint(0x10ffff);
const other = String.fromCodePoint(0x10fffe);

async function fixture(t, content, extra = {}) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-glyphs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Test.smallpen"), {
    "pages/Home.html": pageHtml(`<body class="w-[320px] h-[180px] bg-[#ffffff]">${content}</body>`),
    ...extra,
  });
  return (command, ...args) => {
    const run = spawnSync(process.execPath, [cli, command, path, ...args, "--json", "--stdout"], {
      cwd: root, encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stdout || run.stderr);
    return JSON.parse(run.stdout);
  };
}

function verify(report) {
  assert.equal(report.issueCount, 1);
  assert.equal(report.issues.length, 1);
  const [issue] = report.issues;
  assert.equal(issue.code, "text_missing_glyph");
  assert.equal(issue.where, "Label");
  assert.match(issue.message, /U\+10FFFF/);
  assert.match(issue.message, /@font-face/);
  assert.equal(report.coverage.complete, false);
  const skipped = report.coverage.skipped.filter(skip => skip.check === "text-fit");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].code, "text_missing_glyph");
  assert.equal(skipped[0].reason, "missing-glyphs");
}

test("check, issues and evidence count a missing glyph once and keep the skipped text check", async t => {
  const run = await fixture(t, `<p data-name="Label" class="text-[#111111]">Sample ${missing}${missing}</p>`);
  verify(run("check", "--render").render);
  verify(run("view", "--page", "Home", "--as", "issues"));
  const spec = run("view", "--page", "Home", "--as", "spec");
  assert.equal(spec.issueCount, 1);
  assert.match(spec.text, /U\+10FFFF.*@font-face/);
  const bundle = run("export", "--page", "Home", "--format", "png", "--output", "Home.png", "--evidence");
  assert.equal(bundle.issueCount, 1);
  const evidence = JSON.parse(await readFile(bundle.evidencePath, "utf8"));
  verify({ ...evidence, issueCount: bundle.issueCount });
});

test("different copy labels retain their own missing code points and locations", async t => {
  const copies = [missing, other, missing + other].map((text, i) => `
    <sp-use component="Badge" data-name="Copy${i}" class="top-[${i * 50}px]">
      <p data-name="Caption">${text}</p>
    </sp-use>`).join("");
  const run = await fixture(t, copies, {
    "components/Badge.html": `<sp-component name="Badge">
      <div class="w-[100px] h-[40px] bg-[#ffffff]">
        <p data-name="Caption" class="text-[#111111]">Plain</p>
      </div>
    </sp-component>`,
  });
  const report = run("view", "--page", "Home", "--as", "issues");
  const issues = report.issues.filter(issue => issue.code.startsWith("text_missing_glyph"));
  assert.equal(issues.length, 3);
  const codes = index => issues.find(item => item.where === `Copy${index} › Caption`).message.match(/U\+[0-9A-F]+/g);
  assert.deepEqual(codes(0), ["U+10FFFF"]);
  assert.deepEqual(codes(1), ["U+10FFFE"]);
  assert.deepEqual(codes(2), ["U+10FFFF", "U+10FFFE"]);
});

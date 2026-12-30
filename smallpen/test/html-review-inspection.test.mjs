import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const page = (classes, text) => pageHtml(
  `<body class="bg-[#ffffff] w-[240px] h-[160px]"><p data-name="Label" class="${classes}">${text}</p></body>`,
);

async function review(t, files) {
  const root = await mkdtemp(join(tmpdir(), "smallpen-review-inspection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = await writePackage(join(root, "Source.smallpen"), files);
  const output = join(root, "review");
  const result = spawnSync(process.execPath, [
    cli, "export", path, "--format", "html", "--output", output, "--json",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const receipt = JSON.parse(result.stdout);
  const manifest = JSON.parse(await readFile(receipt.manifestPath, "utf8"));
  assert.deepEqual(receipt.coverage, manifest.coverage);
  assert.equal(receipt.issueCount, manifest.issueCount);
  return { receipt, manifest, output };
}

test("HTML review records complete visual checks for a clean page", async t => {
  const { receipt, manifest } = await review(t, {
    "pages/Home.html": page("text-[#222222]", "Welcome"),
  });
  assert.equal(receipt.issueCount, 0);
  assert.equal(receipt.coverage.incompleteCheckVersions, 0);
  assert.equal(receipt.coverage.skippedCount, 0);
  assert.equal(receipt.coverage.affectedVersions, 0);
  assert.deepEqual(receipt.coverage.inspectionExamples, []);
  assert.equal(manifest.pages[0].checksComplete, true);
  assert.equal(manifest.pages[0].issueCount, 0);
});

test("HTML review locates fallback and overflow separately from skipped checks and geometry", async t => {
  const { receipt, manifest, output } = await review(t, {
    "pages/Home.html": page("text-[#222222] text-[18px] w-[60px] h-[10px]", "Long text forced into a small box will not fit"),
    "pages/Home.mobile.html": page("font-[DefinitelyMissingFamily] text-[#222222]", "Private headline"),
    "pages/Skip.html": page("text-[18px]", "No explicit foreground"),
    "pages/Skip.tablet.html": page("text-[16px]", "No explicit foreground"),
  });
  assert.equal(receipt.issueCount, 2);
  assert.equal(receipt.coverage.incompleteCheckVersions, 2);
  assert.equal(receipt.coverage.skippedCount, 2);
  assert.equal(receipt.coverage.partialVersions, 0);
  assert.equal(receipt.coverage.unresolvedCount, 0);
  assert.equal(receipt.coverage.affectedVersions, 4);
  assert.equal(receipt.coverage.inspectionExamples.length, 3);
  for (const example of receipt.coverage.inspectionExamples) {
    const version = manifest.pages.find(item => item.name === example.page && item.platform === example.platform);
    assert.equal(example.evidence, version.artifacts.evidence);
    assert.deepEqual(example.issueCodes, version.issueCodes);
    assert.equal(example.checksComplete, version.checksComplete);
  }
  assert.doesNotMatch(JSON.stringify([receipt, manifest]), /Private headline|Long text forced/);
  for (const version of manifest.pages) {
    const evidence = JSON.parse(await readFile(join(output, version.artifacts.evidence), "utf8"));
    const expected = version.name === "Skip" ? [] :
      [version.platform === "mobile" ? "font_render_fallback" : "text_overflow"];
    assert.deepEqual(evidence.issues.map(issue => issue.code), expected);
    assert.deepEqual(version.issueCodes, expected);
    assert.equal(version.issueCount, evidence.issues.length);
    assert.equal(version.checksComplete, version.name !== "Skip");
    assert.equal(version.checksComplete, evidence.coverage.complete);
    assert.equal(version.skippedCount, evidence.coverage.skipped.length);
    assert.ok(evidence.coverage.checks.includes("text-fit"));
    const spec = await readFile(join(output, version.artifacts.spec), "utf8");
    for (const code of expected) assert.ok(spec.includes(code));
  }
});

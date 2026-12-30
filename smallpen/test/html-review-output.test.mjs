import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { defaultTokenWorkspace } from "@smallpen/core";
import { exportHtmlReview, openPackage } from "@smallpen/local-package";
import { selectedDesign } from "../apps/cli/bin/design-output.mjs";
import { renderHtmlReviewPage } from "../apps/cli/bin/html-render.mjs";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "sp-review-output-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "test.smallpen"), {
    "pages/Home.html": pageHtml('<body class="w-[240px] h-[160px] bg-[#ffffff]"><p>Hello</p></body>'),
  });
  const output = join(dir, "review");
  const run = (path, status) => {
    const args = ["export", pkg, "--format", "html", "--page", "Home", "--output", path, "--json"];
    const reply = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
    assert.equal(reply.status, status, reply.stdout + reply.stderr);
    return JSON.parse(reply.stdout);
  };
  return { output, run, workspace: defaultTokenWorkspace({ product: await openPackage(pkg) }) };
}

test("HTML export refuses an ordinary file used as an output parent before writing", async t => {
  const { output, run } = await fixture(t);
  await writeFile(output, "keep");
  assert.equal(run(output, 1).error.code, "review_output_exists");
  const { error } = run(join(output, "nested"), 1);
  assert.equal(error.code, "invalid_output_directory");
  assert.equal(error.writeState, "not-applied");
  assert.match(error.message, /--output/);
  assert.equal(await readFile(output, "utf8"), "keep");
});

test("an empty read-only review directory can be retried after permission is restored", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async t => {
  const { output, run } = await fixture(t);
  await mkdir(output);
  try {
    await chmod(output, 0o555);
    const { error } = run(output, 1);
    assert.equal(error.code, "invalid_output_directory");
    assert.equal(error.writeState, "not-applied");
    assert.match(error.message, /writable/);
    assert.deepEqual(await readdir(output), []);
  } finally {
    await chmod(output, 0o755);
  }
  assert.equal(run(output, 0).writeState, "committed");
});

test("only one HTML export can claim an empty directory, and a renderer failure keeps its identity", async t => {
  const { output, workspace } = await fixture(t);
  await mkdir(output);
  let claims = 0;
  const failure = Object.assign(new Error("renderer failed"), { code: "EACCES" });
  const results = await Promise.allSettled(Array.from({ length: 8 }, () =>
    exportHtmlReview(workspace, { output, page: "Home", onWrite: () => claims++ }, async () => { throw failure; })));
  assert.equal(claims, 1);
  assert.equal(results.filter(item => item.reason === failure).length, 1);
  const refused = results.filter(item => item.reason?.code === "review_output_exists");
  assert.equal(refused.length, results.length - 1);
  assert.ok(refused.every(item => item.reason.details.artifactsVerified === false));
  assert.deepEqual(await readdir(output), ["pages"]);
});

test("a competing artifact stops an HTML review and preserves the list of completed files", async t => {
  const { output, workspace } = await fixture(t);
  const conflict = join(output, "pages", "0001.spec.txt");
  const written = [];
  await assert.rejects(exportHtmlReview(workspace, {
    output, page: "Home", onWrite: file => { if (file) written.push(file); },
  }, async ({ screenId, presentationId }) => {
    await writeFile(conflict, "competing file", { flag: "wx" });
    return renderHtmlReviewPage(workspace, selectedDesign(workspace, { screenId, presentationId }));
  }), error => {
    assert.equal(error.code, "review_output_conflict");
    assert.equal(error.details.path, conflict);
    assert.match(error.message, /new.*--output/);
    return true;
  });
  assert.deepEqual(written, [join(output, "pages", "0001.png")]);
  assert.equal(await readFile(conflict, "utf8"), "competing file");
  await assert.rejects(stat(join(output, "index.html")), { code: "ENOENT" });
});

test("a missing pages directory during rendering reports the failed output path", async t => {
  const { output, workspace } = await fixture(t);
  await assert.rejects(exportHtmlReview(workspace, { output, page: "Home" }, async ({ screenId, presentationId }) => {
    await rename(join(output, "pages"), join(output, "moved"));
    return renderHtmlReviewPage(workspace, selectedDesign(workspace, { screenId, presentationId }));
  }), error => {
    assert.equal(error.code, "review_write_failed");
    assert.equal(error.details.reason, "ENOENT");
    assert.equal(error.details.path, join(output, "pages", "0001.png"));
    assert.match(error.message, /new.*--output/);
    return true;
  });
  assert.deepEqual(await readdir(output), ["moved"]);
});

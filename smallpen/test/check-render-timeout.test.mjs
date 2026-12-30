import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const original = pageHtml('<body class="bg-[#ffffff]"><p class="text-[#111111]">Home</p></body>');

async function fixture(t, themes = 2) {
  const dir = await mkdtemp(join(tmpdir(), "sp-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const pkg = await writePackage(join(dir, "sample.smallpen"), {
    "pages/Home.html": original,
    "tokens.css": [":root { --color-ink: #111111; }",
      ...Array.from({ length: themes }, (_, i) => `:root[data-mode="ink${i}"] { --color-ink: #111111; }`),
    ].join("\n"),
  });
  const run = (args, { text = false, status = 0 } = {}) => {
    const result = spawnSync(process.execPath, [cli, "check", pkg, ...args, ...(text ? [] : ["--json"])], {
      encoding: "utf8",
      env: { ...process.env, TMPDIR: dir, HOME: dir, SMALLPEN_HISTORY_CACHE_DIR: join(dir, "history") },
    });
    assert.equal(result.status, status, result.stdout + result.stderr);
    return text ? result.stdout : JSON.parse(result.stdout);
  };
  return { run, file: join(pkg, "pages/Home.html") };
}

test("a count-only render explains how to retry timed-out themes without repeating a rollback", async t => {
  const { run, file } = await fixture(t);
  run([]);
  await writeFile(file, pageHtml('<body><p style="color:red">Bad edit</p></body>'));
  const rejected = run(["--render", "--target-timeout", "1"], { status: 1 });
  assert.equal(rejected.render.timeoutNote, undefined);
  const args = [...rejected.gate.revert.argv.slice(2), "--render", "--all-themes", "--limit", "0", "--target-timeout"];
  const failed = run([...args, "1"]);
  const restored = (await stat(file)).mtimeMs;
  assert.equal(failed.writeState, "committed");
  assert.equal(failed.renderOk, false);
  assert.equal(failed.render.coverage.failedTargetCount, 2);
  assert.deepEqual(failed.render.issues, []);
  assert.match(failed.render.paginationNote, /Count only/);
  assert.match(failed.render.timeoutNote, /timed out.*--target-timeout 30000/i);
  assert.match(failed.render.timeoutNote, /same --request-id/);
  const text = run([...args.filter(arg => arg !== "--json"), "1"], { text: true });
  assert.ok(text.includes(failed.render.timeoutNote));
  assert.match(text, /No changes were repeated/);
  assert.match(text, /Count only/);
  const recovered = run([...args, "30000"]);
  assert.equal(recovered.renderOk, true, JSON.stringify(recovered.render.coverage));
  assert.equal(recovered.replayed, true);
  assert.equal(recovered.writeState, "unchanged");
  assert.equal(recovered.originalResult.revertedFileCount, 1);
  assert.equal(recovered.render.timeoutNote, undefined);
  const reused = run([...args, "1"]);
  assert.equal(reused.renderReplayed, true);
  assert.equal(reused.render.timeoutNote, undefined);
  assert.equal((await stat(file)).mtimeMs, restored);
  assert.equal(await readFile(file, "utf8"), original);
});

test("a render timeout without a receipt does not suggest repeating an unguarded rollback", async t => {
  const { run } = await fixture(t);
  run([]);
  const reply = run(["--render", "--page", "Home", "--revert", "--target-timeout", "1", "--full"]);
  assert.equal(reply.render.issues[0].code, "validation_target_timeout");
  assert.match(reply.render.timeoutNote, /without --revert/);
  assert.doesNotMatch(reply.render.timeoutNote, /--request-id/);
});

test("a skipped contrast check does not suggest increasing the timeout", async t => {
  const { run, file } = await fixture(t);
  await writeFile(file, pageHtml('<body><p class="text-[#111111]">Home</p></body>'));
  const result = run(["--render", "--limit", "0"]);
  assert.equal(result.renderOk, false);
  assert.ok(result.render.coverage.skipped.some(skip => skip.check === "text-contrast"));
  assert.equal(result.render.timeoutNote, undefined);
});

test("large render summaries retain the timeout hint alongside a full report", async t => {
  const { run } = await fixture(t, 22);
  const result = run(["--render", "--all-themes", "--full", "--limit", "1", "--target-timeout", "1"]);
  assert.ok(result.resultFile.path);
  assert.match(result.render.timeoutNote, /--target-timeout 30000/);
  assert.match(result.render.paginationNote, /--full/);
  const full = JSON.parse(await readFile(result.resultFile.path, "utf8"));
  assert.equal(full.render.timeoutNote, result.render.timeoutNote);
  assert.equal(full.render.issues.length, 22);
});

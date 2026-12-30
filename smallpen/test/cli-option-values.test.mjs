import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
const launch = fileURLToPath(new URL("../apps/cli/bin/smallpen-check.cjs", import.meta.url));

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "sp-options-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const body = pageHtml('<body class="bg-[#ffffff]"><p data-name="--help" class="w-[87px] text-ink">Title</p></body>');
  const pkg = await writePackage(join(root, "Trial.smallpen"), {
    "pages/Board.html": body, "pages/--tokens.html": body,
    "tokens.css": ':root[data-mode="light"] { --color-ink: #123456; } :root[data-mode="dark"] { --color-ink: #654321; }',
  });
  const run = (args, status = 0, input) => {
    const child = spawnSync(process.execPath, [input ? launch : cli, ...args, ...(args.includes("--json") ? [] : ["--json"])], {
      cwd: root, timeout: 15000, encoding: "utf8", input,
      env: { ...process.env, TMPDIR: root, SMALLPEN_NO_DAEMON: input ? "0" : "1" },
    });
    assert.equal(child.status, status, child.stdout + child.stderr);
    return JSON.parse(child.stdout);
  };
  return { pkg, root, body, run };
}

test("attached values and separate values identify the same request and retained output", async t => {
  const { pkg, run, root } = await fixture(t);
  const args = ["check", pkg, "--render", "--page=Board", "--request-id=verify", "--theme=mode/dark", "--limit=0"];
  assert.equal(run(args).replayed, false);
  const next = run(["check", pkg, "--render", "--page", "Board", "--request-id", "verify", "--theme", "mode/dark", "--limit", "1"]);
  assert.equal(next.replayed, true);
  assert.equal(next.renderReplayed, true);
  const output = join(root, "path=one");
  const exportArgs = ["token", "export", pkg, "--format=flat", "--type=color", "--theme=mode/dark", "--token=color-ink", "--output=" + output];
  const reply = run(exportArgs);
  assert.equal(reply.writeState, "committed");
  assert.ok((await stat(reply.files[0].file)).isFile());
  assert.match(await readFile(reply.files[0].file, "utf8"), /654321/);
  assert.equal(run(exportArgs).writeState, "unchanged");
  const page = run(["schema", "commands", "--limit=1", "--offset=1"]).page;
  assert.equal(page.offset, 1);
  assert.equal(page.limit, 1);
});

test("an option value of -h cannot silently replace a grouped command with help", async t => {
  const { pkg, root, run } = await fixture(t);
  const saved = run(["token", "export", pkg, "--output", "-h"]);
  assert.equal(saved.writeState, "committed");
  assert.equal((await stat(join(root, "-h"))).isDirectory(), true);
  assert.match(run(["token", "list", pkg, "--limit", "-h"], 1).error.code, /invalid/);
  assert.equal(run(["token", "list", "-h"]).command, "token list");
});

test("flag-shaped names are explicit selectors, including in suggested operations", async t => {
  const { pkg, run } = await fixture(t);
  const target = [pkg, "--page=--tokens", "--element=--help"];
  const view = run(["view", ...target, "--as=png"]);
  assert.equal(view.width, 87);
  assert.equal(run(["export", ...target, "--format=png"]).renderHash, view.renderHash);
  assert.equal(run(["check", ...target, "--render"]).ok, true);
  assert.ok(view.nextOperations[0].argv.includes("--element=--help"));
  run(view.nextOperations[0].argv);
  assert.equal(run(["view", pkg, "--page", "Board", "--element", "--help"], 1).error.code, "missing_option_value");
  assert.equal(run(["view", pkg, "--page=--tokens", "--page", "Board"], 1).error.code, "duplicate_option");
});

test("attached arguments preserve safety checks, separators and stdin delivery", async t => {
  const { pkg, root, run, body } = await fixture(t);
  assert.equal(run(["check", pkg, "--draft=-", "--draft-name=In"], 0, body).draft.page, "In");
  const reserved = join(root, "smallpen-cli-" + process.getuid?.(), "results");
  if (process.getuid)
    assert.equal(run(["token", "export", pkg, "--output=" + reserved], 1).error.code, "reserved_output_path");
  assert.equal(run(["check", pkg, "--revert=false"], 1).error.code, "unknown_option");
  assert.equal(run(["token", "list", pkg, "--token=--json"], 1).error.code, "unknown_option");
  assert.equal(run(["view", pkg, "--page=Board", "--limit=bogus"], 1).error.writeState, "not-applied");
  assert.equal(run(["token", "list", pkg, "--token", "var( --color-ink )"]).items.length, 1);
  assert.equal(run(["token", "list", pkg, "--token", "--color-ink "]).items.length, 1);
});

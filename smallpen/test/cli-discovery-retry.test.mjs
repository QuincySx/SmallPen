import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { schemaTopic } from "../apps/cli/bin/schema.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));

function run(argv, code = 0) {
  const result = spawnSync(process.execPath, [cli, ...argv], { encoding: "utf8" });
  assert.equal(result.status, code, result.stdout || result.stderr);
  return argv.includes("--json") ? JSON.parse(result.stdout) : result.stdout;
}

test("short version flags return the same build and reject extra command arguments", () => {
  const version = run(["--version", "--json"]);
  for (const alias of ["-v", "-V"]) {
    assert.deepEqual(run([alias, "--json"]), version);
    assert.equal(run([alias]), run(["--version"]));
    assert.equal(run([alias, "unexpected", "--json"], 1).error.code, "unexpected_argument");
  }
});

test("Token usage counts explain deduplication and draft reads do not promise history", () => {
  const schema = run(["schema", "command", "token", "list", "--json"]);
  for (const text of [schema.parameters.unused.description, run(["help", "token", "list"]), run(["help", "token", "list", "--full"])]) {
    assert.match(text, /each page.*once/i);
    assert.match(text, /alias declaration/i);
  }
  assert.match(run(["help", "rules", "start"]), /draft.*layout\.revision/i);
});

test("version probes accept output flags on either side of the command", () => {
  const version = run(["version", "--json"]);
  for (const command of ["version", "--version", "-v", "-V"]) {
    assert.deepEqual(run(["--json", command]), version);
    assert.deepEqual(run(["--stdout", "--json", command, "--json"]), version);
    assert.deepEqual(run(["--json", command, "--stdout"]), version);
  }
  assert.equal(run(["--stdout", "--version"]), run(["--version"]));
});

test("leading output flags do not hide extra arguments or turn a write into a version probe", () => {
  for (const [args, code] of [
    [["--json", "-V", "unexpected"], "unexpected_argument"],
    [["--json", "version", "--version"], "unknown_option"],
    [["--stdout", "--json", "-v", "--stdout"], "duplicate_option"],
    [["check", "missing.smallpen", "--revert", "--version", "--json"], "unknown_option"],
    [["--json", "check", "missing.smallpen", "--version"], "unknown_command"],
  ]) {
    const { error } = run(args, 1);
    assert.equal(error.code, code);
    assert.equal(error.writeState, "not-applied");
  }
});

for (const [action, alias] of [["list", "tokens"], ["export", "token-export"]]) {
  test(`full token ${action} help returns an executable public schema query`, () => {
    const help = run(["help", "token", action, "--full", "--json"]);
    assert.deepEqual(help.next, ["schema", "command", "token", action, "--json"]);
    const schema = run(help.next);
    assert.equal(schema.command, `token ${action}`);
    assert.equal(schema.next, undefined);
    assert.deepEqual(schema.parameters, help.parameters);
  });

  for (const name of [alias, `token ${action}`]) {
    test(`schema accepts "${name}" and returns the public token ${action} contract`, () => {
      const expected = schemaTopic("command", "token", { action });
      assert.deepEqual(schemaTopic("command", name), expected);
    });
  }
}

test("both levels of export help explain how to recover from a delivery collision", () => {
  for (const target of [["export"], ["token", "export"]]) {
    const brief = run(["help", ...target, "--json"]);
    const full = run(["help", ...target, "--full", "--json", "--stdout"]);
    for (const text of [brief.notes.join(" "), full.guidance])
      assert.match(text, /output_artifact_conflict.*--output/);
  }
});

test("check help distinguishes a view revision from the last accepted revision", () => {
  const brief = run(["help", "check", "--json"]);
  const full = run(["help", "check", "--full", "--json", "--stdout"]);
  for (const text of [brief.notes.join(" "), full.guidance])
    assert.match(text, /--if-content.*view/i);
});

test("the command index advertises executable queries for the current page", () => {
  const index = run(["schema", "commands", "--limit", "1", "--offset", "1", "--json"]);
  const [page, detail] = index.nextOperations;
  assert.equal(run(page.argv).page.offset, 2);
  assert.equal(run(detail.argv).command, index.commands[0].name);
  assert.deepEqual(schemaTopic("commands", undefined, { limit: 0 }).nextOperations, []);
});

test("group discovery leads to action schemas without referring back to the group", () => {
  const group = run(["schema", "command", "token", "--json"]);
  assert.deepEqual(group.nextOperations.map(({ argv }) => run(argv).command),
    group.actions.map(({ action }) => `token ${action}`));
});

test("validate help points to check --render and its real schema", () => {
  const help = run(["help", "validate", "--json"]);
  assert.equal(help.command, "check");
  assert.match(help.usage, /smallpen check <package> --render/);
  assert.equal(run(help.nextOperations[0].argv).parameters.render.type, "boolean");
  const full = run(["validate", "--help", "--full", "--json", "--stdout"]);
  assert.equal(full.command, "check");
  assert.match(full.guidance, /check --render/);
  assert.equal(run(full.next).command, "check");
  const legacy = JSON.parse(run(["validate", "--help"], 1)).error;
  assert.equal(legacy.details.suggestion, "check --render");
  assert.equal(run(legacy.details.nextOperations[0].argv).parameters.render.type, "boolean");
  assert.doesNotMatch(run(["--help", "validate"]), /smallpen validate/);
  assert.equal(run(["validate", "--json"], 1).error.code, "unknown_command");
  assert.equal(run(["schema", "command", "validate", "--json"], 1).error.code, "unknown_schema_command");
});

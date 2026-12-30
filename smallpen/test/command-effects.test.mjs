import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { readAccepted } from "@smallpen/local-package";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const cli = fileURLToPath(new URL("../apps/cli/bin/smallpen.mjs", import.meta.url));
function run(args, status = 0, input) {
  const { stdout, stderr, status: actual } = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", input });
  assert.equal(actual, status, stdout + stderr);
  return args.includes("--json") ? JSON.parse(stdout) : stdout;
}

const page = pageHtml('<body><p data-name="Title">Hello</p></body>');
async function fixture(t, files = {}) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-effects-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Test.smallpen"), { "pages/Home.html": page, ...files });
  return { dir, path, home: join(path, "pages/Home.html") };
}

test("element checks name the single version rendered even when another version has errors", async t => {
  const body = color => pageHtml(`<body class="bg-[#ffffff]">
    <div data-name="Action" class="bg-[#ffffff] w-[150px] h-[40px]"><p class="text-[${color}]">Open</p></div>
  </body>`);
  const { path } = await fixture(t, {
    "pages/Home.html": body("#111111"),
    "pages/Home.mobile.html": body("#ffffff"),
  });
  const args = ["check", path, "--page", "Home", "--render", "--element", "Action"];
  const text = run(args);
  assert.match(text, /Home \(desktop\) \/ Action/);
  assert.match(text, /--element.*--platform/);
  const first = run([...args, "--json"]);
  assert.equal(first.render.issueCount, 0);
  assert.match(first.render.scopeNote, /--element.*--platform/);
  const inspect = ["view", path, "--as", "issues", "--page", "Home", "--element", "Action", "--json"];
  assert.equal(run(inspect).scopeNote, first.render.scopeNote);
  assert.equal(run([...inspect, "--platform", "mobile"]).scopeNote, undefined);
  const all = run([...args, "--all-themes", "--limit", "0", "--json"]);
  assert.equal(all.render.scopeNote, first.render.scopeNote);
  const other = run([...args, "--platform", "mobile", "--json"]);
  assert.equal(other.render.scopeNote, undefined);
  assert.equal(other.render.target.platform, "mobile");
  assert.ok(other.render.issues.some(issue => issue.code === "low_text_contrast"));
  assert.match(run([...args, "--platform", "mobile"]), /Home \(mobile\) \/ Action/);
  const whole = run([...args.slice(0, -2), "--json"]);
  assert.equal(whole.render.coverage.completedTargetCount, 2);
  assert.equal(whole.render.scopeNote, undefined);
});

test("element checks on a component distinguish the default variant from an explicit one", async t => {
  const { path } = await fixture(t, {
    "components/Badge.html": '<sp-component name="Badge" props="Size: sm | lg"><div class="flex"><p data-name="Label">Sale</p></div></sp-component>',
  });
  const args = ["check", path, "--render", "--component", "Badge", "--element", "Label"];
  const first = run([...args, "--json"]);
  assert.match(first.render.scopeNote, /--element.*--variant/);
  const inspect = ["view", path, "--as", "issues", "--component", "Badge", "--element", "Label", "--full", "--json"];
  assert.equal(run(inspect).scopeNote, first.render.scopeNote);
  assert.equal(run([...inspect, "--variant", "lg"]).scopeNote, undefined);
  assert.equal(first.render.target.variant, "Size: sm");
  assert.match(run(args), /Badge \(Size: sm\) \/ Label/);
  const chosen = run([...args, "--variant", "lg", "--full", "--json", "--stdout"]);
  assert.equal(chosen.render.scopeNote, undefined);
  assert.equal(chosen.render.target.variant, "Size: lg");
});

test("check help makes the single target of an element explicit", () => {
  assert.match(run(["check", "--help"]), /--element/);
  assert.match(run(["help", "check"]), /--element.*one.*version.*variant/i);
});

test("the class and format references explain unsupported Token bindings", () => {
  const classes = run(["help", "rules", "classes"]);
  assert.match(classes, /token_class_overridden/);
  assert.match(classes, /bg-brand\/50/);
  assert.match(run(["help", "rules", "format"]), /data-text.*ignored_text_markup/);
});

test("terminal command schemas do not instruct an agent to query the same schema again", () => {
  for (const command of [["export"], ["token", "export"]]) {
    const schema = run(["schema", "command", ...command, "--json"]);
    assert.ok(schema.parameters);
    assert.equal(schema.next, undefined);
  }
});

test("empty collections offer no impossible preview operations", async t => {
  const { path } = await fixture(t);
  for (const flag of ["--components", "--tokens"]) {
    const reply = run(["view", path, flag, "--json"]);
    assert.deepEqual(reply.nextOperations ?? [], []);
    assert.match(reply.text, /\(no (components|tokens)\)/i);
  }
  const overview = run(["view", path, "--json"]);
  assert.ok(overview.nextOperations.every(({ argv }) => !argv.includes("--components")));
  await rm(join(path, "pages/Home.html"));
  const empty = run(["view", path, "--json"]);
  assert.ok((empty.nextOperations ?? []).every(({ argv }) => !argv.includes("--pages")));
});

test("an empty sheet cannot replace an existing preview with a title-only image", async t => {
  const { dir, path } = await fixture(t);
  const output = join(dir, "kept.png");
  const contents = Buffer.from("previous preview");
  await writeFile(output, contents);
  for (const target of [["--tokens"], ["--components"], []]) {
    const code = target.includes("--tokens") ? "empty_token_selection" : "empty_component_selection";
    const { error } = run(["view", path, ...target, "--as", "png", "--output", output, "--json"], 1);
    assert.equal(error.code, code);
    assert.equal(error.writeState, "not-applied");
    assert.deepEqual(await readFile(output), contents);
    assert.equal(run(["view", path, ...target, "--as", "wireframe", "--json"], 1).error.code, code);
  }
});

test("view resolves the same Token selector in text and sheet previews", async t => {
  const { path, dir } = await fixture(t, { "tokens.css": ":root { --color-ink: #ff0000; --color-ink-strong: #000000; --color-inked: #cccccc; }" });
  const output = join(dir, "selected.png");
  let original;
  for (const value of ["color-ink", "{color-ink}", "var(--color-ink)", "--color-ink"]) {
    const args = ["view", path, "--token", value, "--json"];
    const read = run(args);
    assert.equal(read.tokenCount, 2);
    assert.equal(read.target.token, "color-ink");
    const preview = run([...args, "--as", "png", "--output", output]);
    assert.equal(preview.target.token, "color-ink");
    if (original) {
      assert.equal(preview.writeState, "unchanged");
      assert.deepEqual(await readFile(output), original);
    } else original = await readFile(output);
  }
  const { error } = run(["view", path, "--token", "color-ink)", "--as", "png", "--output", output, "--json"], 1);
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(await readFile(output), original);
});

test("draft checks, previews and exports resolve stdin names like file names", async t => {
  const { dir, path, home } = await fixture(t);
  const source = join(dir, "Trial.mobile.html");
  const trial = pageHtml('<body class="w-[390px] h-[400px] bg-[#ffffff]"><p class="text-[#111111]">Hello</p></body>');
  await writeFile(source, trial);
  const before = run(["view", path, "--json"]).revision;
  for (const [command, extra] of [["check", ["--render"]], ["view", []], ["export", ["--format", "spec"]]]) {
    for (const draft of [
      ["-", "--draft-name", "Trial.mobile.html"],
      ["-", "--draft-name", "Trial.html", "--platform", "mobile"],
      [source, "--platform", "mobile"],
    ]) {
      const result = run([command, path, "--draft", ...draft, ...extra, "--json"], 0, trial);
      assert.equal(result.draft.page, "Trial");
      assert.equal(result.draft.platform, "mobile");
      if (command === "check") assert.equal(result.renderOk, true);
    }
    const { error } = run([command, path, "--draft", source, "--platform", "tablet", ...extra, "--json"], 1);
    assert.equal(error.code, "conflicting_draft_platform");
    assert.match(error.message, /mobile/);
    assert.equal(error.writeState, "not-applied");
  }
  assert.equal(run(["view", path, "--json"]).revision, before);
  assert.equal(await readFile(home, "utf8"), page);
  assert.equal(await readFile(source, "utf8"), trial);
});

test("drafts validate the actual page path and keep the platform in follow-up operations", async t => {
  const { path, dir } = await fixture(t);
  const source = join(dir, "Trial.html");
  await writeFile(source, page);
  for (const [name, code] of [["Trial.unknown", "invalid_draft_name"], ["Home.html", "draft_name_taken"], ["Home.desktop", "draft_name_taken"]]) {
    const reply = run(["check", path, "--draft", "-", "--draft-name", name, "--json"], 1, page);
    assert.equal(reply.error.code, code);
  }
  const desktop = run(["view", path, "--draft", "-", "--draft-name", "Trial.desktop.html", "--json"], 0, page);
  assert.equal(desktop.draft.platform, "desktop");
  for (const draft of [[source], ["-", "--draft-name", "Trial"]]) {
    const reply = run(["view", path, "--draft", ...draft, "--platform", "tablet", "--json"], 0, page);
    assert.equal(reply.draft.platform, "tablet");
    const next = run(reply.nextOperations[0].argv, 0, page);
    assert.deepEqual(next.draft, reply.draft);
  }
});

for (const [command, format] of [["view", "png"], ["export", "spec"]]) {
  test(command + " cannot overwrite its input through an output alias", async t => {
    const { dir, path, home } = await fixture(t);
    const alias = join(dir, "alias");
    await symlink(join(path, "pages"), alias, "junction");
    const output = command === "view" ? home : join(alias, "Home.html");
    const { error } = run([command, path, "--page", "Home", command === "view" ? "--as" : "--format", format, "--output", output, "--json"], 1);
    assert.equal(error.code, "output_inside_package");
    assert.equal(error.writeState, "not-applied");
    assert.equal(await readFile(home, "utf8"), page);
  });
}

test("an evidence bundle rejects all paths before writing the first artifact", async t => {
  const { path } = await fixture(t, { "assets/kept.txt": "text" });
  const dir = join(path, "assets");
  const before = await readdir(dir);
  const { error } = run(["export", path, "--page", "Home", "--format", "png", "--evidence", "--output", join(dir, "Review.png"), "--json"], 1);
  assert.equal(error.code, "output_inside_package");
  assert.deepEqual(await readdir(dir), before);
});

for (const [args, hint] of [
  [["--page", "Missing", "--all-themes"], "--render"],
  [["--file", "pages/Home.html"], "--revert"],
  [["--render", "--theme", "color/dark", "--all-themes"], "--all-themes"],
  [["--draft-name", "Unused"], "--draft"],
]) {
  test("check rejects ignored arguments before accepting files: " + args.join(" "), async t => {
    const { path } = await fixture(t);
    const { error } = run(["check", path, ...args, "--json"], 1);
    assert.ok(error.message.includes(hint));
    assert.equal(error.writeState, "not-applied");
    assert.equal(await readAccepted(path), undefined);
  });
}

test("repeated revert reports an unchanged result and keeps the accepted revision", async t => {
  const { path, home } = await fixture(t);
  const first = run(["check", path, "--json"]);
  await writeFile(home, "<script>bad</script>");
  const args = ["check", path, "--revert", "--file", "pages/Home.html", "--json"];
  assert.equal(run(args).gate.reverted[0].action, "restored");
  const before = await readAccepted(path);
  const repeated = run(args);
  assert.equal(repeated.revision, first.revision);
  assert.equal(repeated.gate.revertStatus, "unchanged");
  assert.match(repeated.gate.note, /nothing to revert/i);
  assert.equal((await readAccepted(path)).acceptedAt, before.acceptedAt);
  assert.match(run(args.slice(0, -1)), /nothing to revert/i);
});

test("invalid theme choices cannot consume a request ID or accept the current edit", async t => {
  const { path, home } = await fixture(t, { "tokens.css": ':root[data-mode="day"] { --color-bg: #ffffff; }\n:root[data-mode="night"] { --color-bg: #000000; }' });
  const base = run(["check", path, "--json"]);
  await writeFile(home, page.replace("Hello", "New"));
  const args = ["check", path, "--render", "--theme", "mode/day", "--request-id", "theme", "--json"];
  for (const [value, code] of [
    ["oops", "invalid_theme_argument"], ["mode/", "invalid_theme_argument"], ["mode/day/extra", "invalid_theme_argument"],
    ["mode/other", "unknown_token_theme"], ["mode/day", "duplicate_token_theme_group"], ["mode/night", "duplicate_token_theme_group"],
  ]) {
    const input = code === "duplicate_token_theme_group" ? [...args, "--theme", value] : args.map(arg => arg === "mode/day" ? value : arg);
    const { error } = run(input, 1);
    assert.equal(error.code, code);
    assert.equal(error.writeState, "not-applied");
    assert.equal((await readAccepted(path)).revision, base.revision);
  }
  const corrected = run(args);
  assert.equal(corrected.replayed, false);
  assert.equal(corrected.previousRevision, base.revision);
  assert.equal(run(args).replayed, true);
});

test("the intended rendered theme is resolved on the candidate version before restoring any edits", async t => {
  const { path, home } = await fixture(t);
  run(["check", path, "--json"]);
  await writeFile(join(path, "tokens.css"), ':root[data-mode="new"] { --color-bg: #ffffff; }');
  const args = ["check", path, "--render", "--theme", "mode/new", "--json"];
  assert.equal(run(args).ok, true);
  const invalid = '<script>invalid</script>';
  await writeFile(home, invalid);
  const rollback = run(["check", path, "--json"], 1).gate.revert.argv;
  const invalidRequest = [...rollback, "--render", "--theme", "mode/missing"];
  const { error } = run(invalidRequest, 1);
  assert.equal(error.code, "unknown_token_theme");
  assert.equal(error.writeState, "not-applied");
  assert.deepEqual(error.details.validThemes, ["mode/new"]);
  assert.equal(await readFile(home, "utf8"), invalid);
  const corrected = run([...rollback, "--render", "--theme", "mode/new"]);
  assert.equal(corrected.gate.revertStatus, "reverted");
  assert.equal(await readFile(home, "utf8"), page);
});

test("failed rendering reports files already reverted", async t => {
  const { path } = await fixture(t);
  run(["check", path, "--json"]);
  await writeFile(join(path, "pages/Bad.html"), "<script>bad</script>");
  const { error } = run(["check", path, "--revert", "--render", "--page", "Missing", "--json"], 1);
  assert.equal(error.code, "unknown_page");
  assert.equal(error.writeState, "committed");
  assert.deepEqual(error.details.reverted, [{ path: "pages/Bad.html", action: "removed" }]);
  assert.ok(!(await readdir(join(path, "pages"))).includes("Bad.html"));
});

test("failed rendering distinguishes an accepted edit from a repeated check", async t => {
  const { path, home } = await fixture(t);
  run(["check", path, "--json"]);
  await writeFile(home, page.replace("Hello", "Changed"));
  const args = ["check", path, "--render", "--page", "Missing", "--json"];
  const { error } = run(args, 1);
  assert.equal(error.writeState, "committed");
  assert.equal(error.details.acceptedRevision, (await readAccepted(path)).revision);
  assert.equal(run(args, 1).error.writeState, "not-applied");
});

test("text check discloses skipped contrast checks", async t => {
  const { path } = await fixture(t);
  assert.match(run(["check", path, "--render"]), /skipped.*text-contrast/);
  assert.match(run(["check", path, "--render", "--target-timeout", "1"]), /render incomplete.*1 failed target/);
});

test("compact specs distinguish italic typography from normal text", async t => {
  const { path } = await fixture(t, {
    "pages/Home.html": pageHtml('<body><p class="type-title">Italic</p><p class="type-title not-italic">Normal</p></body>'),
    "tokens.css": ':root { --type-title: italic 400 22px/1.3 "Source Sans Pro"; }',
  });
  const { text } = run(["view", path, "--page", "Home", "--as", "spec", "--json"]);
  assert.match(text, /font italic 400 22px\/1\.3/);
  assert.match(text, /font 400 22px\/1\.3/);
});

test("changes and spec include secondary outcomes and their destination", async t => {
  const link = page.replace('data-name="Title"', 'data-name="Title" data-click="Home; result: Signed in; result: Locked=Blocked"');
  const { path, home } = await fixture(t, { "pages/Home.html": link, "pages/Blocked.html": page, "pages/Retry.html": page });
  let base = run(["check", path, "--json"]).revision;
  for (const [from, to] of [["Locked=Blocked", "Locked=Retry"], ["Locked=Retry", "Paused=Retry"], ["; result: Paused=Retry", ""]]) {
    await writeFile(home, (await readFile(home, "utf8")).replace(from, to));
    const diff = run(["changes", path, "--since", base, "--json"]);
    assert.ok(diff.changeCount > 0, diff.text);
    assert.ok(diff.text.includes("Retry"));
    if (to) {
      const { text } = run(["view", path, "--page", "Home", "--as", "spec", "--json"]);
      assert.match(text, /Signed in/);
      assert.ok(text.includes(to.split("=")[0]) && text.includes("Retry"));
    }
    base = diff.revision;
  }
});

test("changes includes tokens defined only in a non-default theme", async t => {
  const css = value => ':root[data-color="light"] { --color-bg: #ffffff; }\n:root[data-color="dark"] { ' + value + ' }';
  const { path } = await fixture(t, { "tokens.css": css("") });
  let base = run(["check", path, "--json"]).revision;
  for (const value of ["--color-night: #aabbcc;", "--color-night: #bbccdd;", ""]) {
    await writeFile(join(path, "tokens.css"), css(value));
    const diff = run(["changes", path, "--since", base, "--json"]);
    assert.match(diff.text, /color-night/);
    if (value) assert.match(diff.text, /color\/dark/);
    base = diff.revision;
  }
});

test("page issue checks cover both versions and changes suggests the edited version", async t => {
  const { path } = await fixture(t, { "pages/Home.mobile.html": page });
  const base = run(["check", path, "--json"]).revision;
  await writeFile(join(path, "pages/Home.mobile.html"), page.replace("Hello", "Mobile"));
  for (const args of [["--pages"], ["--page", "Home"]]) {
    const view = run(["view", path, ...args, "--as", "issues", "--json"]);
    assert.deepEqual(view.coverage.targets.sort(), ["Home (desktop)", "Home (mobile)"]);
  }
  const [next] = run(["changes", path, "--since", base, "--json"]).nextOperations;
  assert.equal(run(next.argv).target.platform, "mobile");
});

test("change previews use the actual page and component even when names end in platform or variant labels", async t => {
  const component = name => `<sp-component name="${name}"><div class="w-[120px] h-[50px]"></div></sp-component>`;
  const { path } = await fixture(t, {
    "pages/Home.mobile.html": page,
    "components/Badge.html": component("Badge"),
  });
  const base = run(["check", path, "--json"]).revision;
  await writeFile(join(path, "pages/Home (mobile).html"), page);
  await writeFile(join(path, "components/Wide.html"), component("Badge (wide)"));
  const diff = run(["changes", path, "--since", base, "--full", "--json"]);
  const views = diff.nextOperations.map(({ argv }) => run(argv).target);
  assert.ok(views.some(target => target.page === "Home (mobile)" && target.platform === "desktop"), JSON.stringify(views));
  assert.ok(views.some(target => target.component === "Badge (wide)"), JSON.stringify(views));
});

test("a single variant edit links to that variant and disjoint values do not imply a rename", async t => {
  const component = (name, values, width) => `<sp-component name="${name}" props="Size: ${values.join(" | ")}">
    <div class="w-[30px] h-[20px]"></div>
    <sp-variant when="Size: ${values[1]}" class="w-[${width}px]"></sp-variant>
  </sp-component>`;
  const { path } = await fixture(t, {
    "components/Badge.html": component("Badge", ["small", "large"], 80),
  });
  const base = run(["check", path, "--json"]).revision;
  const file = join(path, "components/Badge.html");
  await writeFile(file, component("Badge", ["small", "large"], 144));
  const diff = run(["changes", path, "--since", base, "--json"]);
  assert.ok(diff.nextOperations[0].argv.includes("--variant"), JSON.stringify(diff));
  assert.equal(run(diff.nextOperations[0].argv).width, 144);
  await rm(file);
  await writeFile(join(path, "components/Marker.html"), component("Marker", ["top", "bottom"], 120));
  const next = run(["changes", path, "--since", diff.revision, "--json"]);
  assert.match(next.text, /Badge: removed/);
  assert.match(next.text, /Marker: added/);
});

test("draft JSON keeps the CLI contract, read-only outcome and source of errors even in a summary", async t => {
  const { path, home } = await fixture(t);
  const base = run(["check", path, "--json"]);
  const args = ["check", path, "--draft", "-", "--draft-name", "Trial", "--json"];
  const valid = run(args, 0, page);
  await writeFile(home, page.replace("<p ", '<p style="color:red" '));
  const blocked = run(args, 1, page);
  const many = run(args, 1, pageHtml('<body>' + '<p style="color:red">Bad</p>'.repeat(140) + '</body>'));
  for (const reply of [valid, blocked, many]) {
    assert.equal(reply.contractRevision, base.contractRevision);
    assert.equal(reply.draft.page, "Trial");
    assert.equal(reply.writeState, "not-applied");
    assert.equal(reply.changed, false);
    assert.equal(reply.changedFileCount, 0);
    assert.equal(reply.revision, undefined);
    assert.equal(reply.errors, reply.draftErrors + reply.packageErrors);
  }
  assert.deepEqual([blocked.draftErrors, blocked.packageErrors], [0, 1]);
  assert.match(blocked.draftNote, /package.*errors/i);
  assert.ok(many.resultFile?.path);
  assert.equal(many.draftErrors, 140);
  assert.equal((await readAccepted(path)).revision, base.revision);
});

test("draft follow-ups keep the external file or request fresh stdin", async t => {
  const { path, dir } = await fixture(t);
  const draft = join(dir, "Trial.mobile.html");
  await writeFile(draft, page);
  const view = run(["view", path, "--draft", draft, "--as", "spec", "--json"]);
  assert.equal(run(view.nextOperations[0].argv).draft.file, draft);
  const stdin = run(["view", path, "--draft", "-", "--draft-name", "Trial", "--as", "spec", "--json"], 0, page);
  assert.match(stdin.nextOperations[0].note, /stdin/);
  assert.equal(run(stdin.nextOperations[0].argv, 0, page).draft.page, "Trial");
});

test("all-theme rendering refuses a version different from the checked files", async t => {
  const { renderChecks } = await import("../apps/cli/bin/commands/check.mjs");
  const { path, home } = await fixture(t);
  const { revision } = run(["check", path, "--json"]);
  await writeFile(home, page.replace("Hello", "Concurrent edit"));
  await assert.rejects(renderChecks(path, [], true, revision), error => {
    assert.equal(error.code, "check_revision_changed");
    assert.equal(error.details.expectedRevision, revision);
    assert.notEqual(error.details.actualRevision, revision);
    return true;
  });
});

test("view explains how to save a spec instead of ignoring --output", async t => {
  const { path, dir } = await fixture(t);
  const { error } = run(["view", path, "--page", "Home", "--as", "spec", "--output", join(dir, "Home.txt"), "--json"], 1);
  assert.match(error.message, /export.*--format spec/);
});

test("a requested platform with no matching pages cannot look like a clean inspection", async t => {
  const { path } = await fixture(t);
  const { error } = run(["view", path, "--pages", "--platform", "mobile", "--as", "issues", "--json"], 1);
  assert.match(error.message, /mobile/);
});

test("an empty render states why no checks ran", async t => {
  const { path, home } = await fixture(t);
  await rm(home);
  const args = ["check", path, "--render"];
  assert.match(run(args), /no targets/i);
  const repeated = run([...args, "--json"]);
  assert.equal(repeated.writeState, "unchanged");
  assert.match(repeated.render.note, /no targets/i);
  for (const reply of [repeated, run([...args, "--all-themes", "--full", "--json"])]) {
    assert.equal(reply.renderOk, false);
    assert.equal(reply.render.coverage.complete, false);
    assert.equal(reply.render.visualStatus, "not-checked");
  }
});

test("a different file revision with no semantic changes still prompts a reread", async t => {
  const { path, home } = await fixture(t);
  const { revision } = run(["check", path, "--json"]);
  await writeFile(home, page + "\n");
  const diff = run(["changes", path, "--since", revision, "--json"]);
  assert.notEqual(diff.revision, revision);
  assert.equal(diff.changeCount, 0);
  assert.match(diff.note, /revision changed/i);
});

test("a long error report still returns file status inline", async t => {
  const files = Object.fromEntries(Array.from({ length: 100 }, (_, i) => ["pages/P" + i + ".html", pageHtml('<body><div class="bg-missing-color"></div></body>')]));
  const { path } = await fixture(t, files);
  const reply = run(["check", path, "--json"], 1);
  assert.equal(reply.ok, false);
  assert.ok(reply.errors > 0);
  assert.equal(reply.writeState, "not-applied");
  assert.ok(reply.resultFile.path);
});

test("a partial revert names unmatched files without discarding other edits", async t => {
  const { path, home } = await fixture(t);
  run(["check", path, "--json"]);
  await writeFile(home, "<script>bad</script>");
  const reply = run(["check", path, "--revert", "--file", "pages/Home.html", "--file", "pages/Absent.html", "--json"]);
  assert.equal(reply.gate.revertStatus, "partial");
  assert.match(reply.gate.note, /Absent.html/);
  assert.equal(await readFile(home, "utf8"), page);
});

test("draft exports never overwrite the external draft file", async t => {
  const { dir, path } = await fixture(t);
  const draft = join(dir, "Trial.html");
  await writeFile(draft, page);
  const { error } = run(["export", path, "--draft", draft, "--format", "spec", "--output", draft, "--json"], 1);
  assert.equal(error.code, "output_overwrites_draft");
  assert.equal(await readFile(draft, "utf8"), page);
});

test("a blocked evidence destination fails before any file is written", async t => {
  const { dir, path } = await fixture(t);
  const { mkdir } = await import("node:fs/promises");
  await mkdir(join(dir, "Shot.spec.txt"));
  const image = join(dir, "Shot.png");
  const { error } = run(["export", path, "--page", "Home", "--format", "png", "--evidence", "--output", image, "--json"], 1);
  assert.equal(error.code, "invalid_output_file");
  assert.equal(error.writeState, "not-applied");
  assert.equal(error.details.written, undefined);
  await assert.rejects(readFile(image), { code: "ENOENT" });
});

test("token definition filters take effect and unsupported combinations fail explicitly", async t => {
  const { path } = await fixture(t, { "tokens.css": ":root { --color-brand: #112233; --spacing-gap: 8px; }" });
  const args = ["token", "list", path, "--definitions", "--json"];
  const reply = run([...args, "--type", "color"]);
  assert.deepEqual(reply.items.map(item => item.token.name), ["color-brand"]);
  const { error } = run([...args, "--unused"], 1);
  assert.match(error.message, /--unused/);
});

test("repeated successful checks preserve the rollback baseline for mixed edits", async t => {
  const { path, home } = await fixture(t);
  run(["check", path, "--json"]);
  await writeFile(home, page.replace("Hello", "First edit"));
  await writeFile(join(path, "pages/Bad.html"), "<script>bad</script>");
  const args = ["check", path, "--json"];
  const first = run(args, 1);
  const again = run(args, 1);
  assert.equal(first.writeState, "committed");
  assert.deepEqual(first.gate.accepted, ["pages/Home.html"]);
  assert.equal(again.writeState, "not-applied");
  assert.equal(first.acceptedRevision, again.acceptedRevision);
  assert.equal(again.gate.accepted, undefined);
});

test("plain checks distinguish a repeated check from newly accepted files", async t => {
  const { path } = await fixture(t);
  const args = ["check", path];
  assert.doesNotMatch(run(args), /baseline unchanged/i);
  assert.match(run(args), /baseline unchanged/i);
});

test("brief help explains which output confirms a write and which exports replace files", () => {
  assert.match(run(["help", "check"]), /--json.*writeState/);
  assert.match(run(["help", "export"]), /PNG.*replace/);
});

test("init returns a top-level revision and write confirmation usable on a retry", async t => {
  const { dir } = await fixture(t);
  const args = ["init", join(dir, "Fresh"), "--json"];
  const first = run(args);
  assert.equal(first.writeState, "committed");
  assert.equal(first.revision, first.packages.package.revision);
  assert.equal(run(args, 1).error.details.currentRevision, first.revision);
});

test("a retained export confirms which files changed and which retries did no work", async t => {
  const { dir, path } = await fixture(t);
  for (const args of [
    ["export", path, "--page", "Home", "--format", "spec", "--output", join(dir, "Home.txt")],
    ["view", path, "--page", "Home", "--as", "png", "--output", join(dir, "Home.png")],
    ["token", "export", path, "--output", join(dir, "tokens")],
  ]) {
    const first = run([...args, "--json"]);
    assert.equal(first.writeState, "committed");
    assert.equal(first.changedFileCount, 1);
    assert.equal(first.changedFiles.length, 1);
    const second = run([...args, "--json"]);
    assert.equal(second.writeState, "unchanged");
    assert.equal(second.changedFileCount, 0);
    assert.deepEqual(second.changedFiles, []);
    assert.equal(second.revision, first.revision);
  }
});

test("brief help describes the safe rollback instructions, token directories and count queries", () => {
  assert.match(run(["help", "check"]), /gate.revert.argv/);
  assert.match(run(["help", "token", "export"]), /--output DIR/);
  assert.match(run(["help", "changes"]), /--limit 0/);
});

test("text Token views distinguish empty values in the selected and alternate themes", async t => {
  const { path } = await fixture(t, {
    "tokens.css": ':root[data-mode="on"] { --string-caption: "Hello"; }\n:root[data-mode="off"] { --string-caption: ""; }',
  });
  const view = option => run(["view", path, "--token", "string-caption", "--as", "text", "--theme", "mode/" + option, "--json"]).text;
  assert.match(view("off"), /string-caption\s+""\s+mode\/on Hello/);
  assert.match(view("on"), /string-caption\s+Hello\s+mode\/off ""/);
});

test("temporary Token exports identify each fresh write and how to keep a stable destination", async t => {
  const { path } = await fixture(t, { "tokens.css": ":root { --color-ink: #abcdef; }" });
  const args = ["token", "export", path, "--json"];
  const first = run(args);
  const again = run(args);
  assert.notEqual(again.directory, first.directory);
  for (const reply of [first, again]) {
    assert.equal(reply.temporary, true);
    assert.match(reply.outputNote, /--output/);
    assert.equal(reply.writeState, "committed");
    assert.equal(reply.changedFileCount, 1);
    assert.deepEqual(reply.changedFiles, reply.files.map(f => f.file));
  }
});

for (const action of ["view", "export"]) {
  test(action + " uses the same files for name lookup, content and the reported revision", async t => {
    const { dir, path, home } = await fixture(t);
    const { revision } = run(["check", path, "--json"]);
    const preload = join(dir, "peer-edit.mjs");
    const later = page.replaceAll("Title", "Peer").replace("Hello", "Updated");
    // An external editor saves immediately after the first read of this page.
    await writeFile(preload, `
      import fs from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      const target = await fs.realpath(${JSON.stringify(home)});
      const readFile = fs.readFile;
      fs.readFile = async (path, ...rest) => {
        const bytes = await readFile(path, ...rest);
        if (path === target && String(bytes) === ${JSON.stringify(page)})
          await fs.writeFile(target, ${JSON.stringify(later)});
        return bytes;
      };
      syncBuiltinESMExports();
    `);
    const args = action === "view" ? [action, path] :
      [action, path, "--page", "Home", "--format", "spec", "--output", join(dir, "snapshot.txt")];
    const result = spawnSync(process.execPath, ["--import", preload, cli, ...args, "--json"], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const reply = JSON.parse(result.stdout);
    assert.equal(await readFile(home, "utf8"), later);
    assert.equal(reply.revision, revision);
    const body = action === "view" ? reply.text : await readFile(reply.output, "utf8");
    assert.match(body, /Title/);
    assert.doesNotMatch(body, /Peer/);
  });
}

test("blank paths and selectors stop before any reads, acceptance or output", async t => {
  const { path, home, dir } = await fixture(t);
  const before = await readdir(dir);
  for (const args of [
    ["init", "   "], ["view", " "], ["check", path, "--revert", "--file", ""],
    ["init", "test", "--name", " "], ["view", path, "--page", "   "],
    ["export", path, "--page", "Home", "--format", "spec", "--output", ""],
    ["token", "export", path, "--output", "\t  "], ["changes", path, "--since", ""],
  ]) {
    const result = spawnSync(process.execPath, [cli, ...args, "--json"], { encoding: "utf8", cwd: dir });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    const { error } = JSON.parse(result.stdout);
    assert.equal(error.writeState, "not-applied");
    assert.match(error.code, /missing_|invalid_option_value/);
  }
  assert.deepEqual(await readdir(dir), before);
  assert.equal(await readFile(home, "utf8"), page);
  assert.equal(await readAccepted(path), undefined);
});

test("counting a full page view retains the line count without writing a detailed inspection report", async t => {
  const items = Array.from({ length: 23 }, (_, i) => `<p data-name="Label ${i}" class="top-[${i * 35}px]">Hello</p>`);
  const { path } = await fixture(t, { "pages/Home.html": pageHtml(`<body>${items.join("")}</body>`) });
  for (const as of ["text", "spec"]) {
    const args = ["view", path, "--page", "Home", "--as", as, "--full", "--json"];
    const full = run([...args, "--stdout"]);
    assert.ok(full.inspection.nodes);
    const count = run([...args, "--limit", "0"]);
    assert.equal(count.page.total, full.page.total);
    assert.equal(count.revision, full.revision);
    assert.equal(count.text, "");
    assert.equal(count.resultFile, undefined);
    assert.equal(count.inspection, undefined);
  }
});

test("text collections count the requested objects and keep later issue views unpaged", async t => {
  const { path } = await fixture(t, {
    "pages/Second.html": page, "tokens.css": ":root { --color-brand: #ababab; --color-ink: #111111; }",
  });
  for (const collection of ["--pages", "--tokens"]) {
    const args = ["view", path, collection, "--limit", "0", "--json"];
    const counted = run(args);
    assert.equal(counted.page.total, 2);
    assert.equal(counted.page.hasMore, false);
    assert.equal(counted.text, "");
    const selected = run(["view", path, collection, "--limit", "1", "--offset", "1", "--json"]);
    assert.equal(selected.page.offset, 1);
    assert.equal(selected.page.hasMore, false);
    assert.doesNotMatch(selected.text, /Home|color-brand/);
    const next = selected.nextOperations[0].argv;
    assert.ok(!next.includes("--offset") && !next.includes("--limit"));
  }
});

test("image pages preserve output numbering across offsets and count without writing", async t => {
  const { path, dir } = await fixture(t, { "pages/Second.html": page });
  const out = join(dir, "images");
  const args = ["view", path, "--pages", "--as", "png", "--output", out, "--json"];
  const count = run([...args, "--limit", "0"]);
  assert.equal(count.page.total, 2);
  assert.equal(count.changedFileCount, 0);
  await assert.rejects(readdir(out), { code: "ENOENT" });
  const part = run([...args, "--limit", "1", "--offset", "1"]);
  assert.equal(part.items.length, 1);
  assert.deepEqual(await readdir(out), ["page-0002.png"]);
  assert.deepEqual(part.changedFiles, [join(out, "page-0002.png")]);
  const follow = run(part.nextOperations[0].argv);
  assert.equal(follow.target.page, "Second");
  assert.equal(follow.target.platform, "desktop");
  assert.deepEqual(follow.coverage.targets, ["Second (desktop)"]);
});

test("token image suggestions are executable and drop image-specific flags", async t => {
  const { path } = await fixture(t, { "tokens.css": ":root { --color-ink: #111111; }" });
  for (const as of ["png", "wireframe"]) {
    const args = ["view", path, "--tokens", "--as", as, "--json"];
    const reply = run(as === "png" ? [...args, "--scale", "0.5"] : args);
    const next = reply.nextOperations[0].argv;
    assert.ok(!next.includes("--scale"));
    assert.equal(run(next).tokenCount, 1);
  }
});

test("unsupported pagination and non-raster scaling fail before writing", async t => {
  const { path, dir } = await fixture(t);
  for (const as of ["png", "wireframe"]) {
    const { error } = run(["view", path, "--page", "Home", "--as", as, "--offset", "1", "--json"], 1);
    assert.equal(error.code, "unsupported_view_pagination");
  }
  for (const [command, format] of [["view", "--as"], ["export", "--format"]]) {
    const { error } = run([command, path, "--page", "Home", format, "spec", "--scale", "2", "--json"], 1);
    assert.equal(error.code, "unsupported_scale");
    assert.equal(error.writeState, "not-applied");
  }
  assert.deepEqual(await readdir(dir), ["Test.smallpen"]);
});

test("help flags honor JSON for flat commands, groups and the root entry point", () => {
  for (const argv of [[], ["check"], ["view"], ["init"], ["changes"], ["export"], ["token", "list"], ["token", "export"], ["version"], ["schema"]]) {
    const json = run([...argv, "--help", "--json"]);
    const normal = run(["help", ...argv, "--json"]);
    assert.deepEqual(json, normal);
  }
  assert.equal(run(["check", "-h", "--json"]).command, "check");
});

test("compatibility locale flags disclose when a result has no translated labels", async t => {
  const { path } = await fixture(t);
  const preview = run(["view", path, "--locale", "zh", "--json"]);
  assert.match(preview.localeNote, /--locale/);
  const tokens = run(["token", "list", path, "--locale", "zh", "--json"]);
  assert.ok(tokens.labels);
  assert.equal(tokens.localeNote, undefined);
});

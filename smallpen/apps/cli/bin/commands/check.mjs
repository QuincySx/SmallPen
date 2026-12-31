import { constants as bufferConstants } from "node:buffer";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { checkPackageFiles, formatIssues, SmallPenError } from "@smallpen/core";
import {
  changedPaths,
  filesRevision,
  gateFiles,
  inspectMedia as inspectMediaBytes,
  inspectRenderableFont,
  overlayDraft,
  packageIdOf,
  readAccepted,
  readPackageFiles,
  rememberPackageFiles,
  resolveWorkspace,
  revertFiles,
  withPackageWriteLock,
  writeAccepted,
} from "@smallpen/local-package";
import {
  beginCheck, finishCheck, identifyRejection, prepareCheckWrite, renderComplete,
  renderWithReceipt, reserveRollback, rollbackFiles, staleContent,
} from "../lib/check-replay.mjs";
import { cliContractRevision } from "./discovery.mjs";
import { commandContract, validateCommandArguments } from "../command-contract.mjs";
import { themeSettings } from "../design-output.mjs";
import { flag, option, withoutOptions } from "../lib/args.mjs";
import { currentWriteState, printJson, protectDraft, trackedWrite } from "../lib/output.mjs";
import { issuePage, renderReport } from "../lib/validate.mjs";
import { ignoredDesignWarning, tokenWorkspace, withIgnoredDesignError, workspaceRevisions } from "../lib/workspace.mjs";

const CHECK_HELP = `SmallPen check
Check a package's HTML, tokens.css and rules; accept what passes, reject what fails
Usage: smallpen check <package> [--if-revision REV] [--if-content HASH] [--request-id ID] [--revert [--file PATH]...] [--render [--page P [--platform X] | --component C [--variant V]] [--element E] [--theme G/O]...] [--draft FILE|- [--draft-name NAME]] [--json] [--help]
Prints one line per problem: file:line:column severity code message, with the fix.
Every passing check (and every App save) is the accepted version. When files
have errors, the changed files that keep the package valid are accepted and
the files that caused errors are listed as "rejected PATH". If check cannot
locate the cause, it keeps the unresolved edits for you to inspect. --revert puts
the rejected files back to the accepted version and removes rejected new
files; --file PATH limits that to the files you changed (several agents can
edit at once). --render then lays out and draws the pages and components and
adds text overflow, bounds, overlap and contrast problems, by element name.
A copied package has no accepted version until its first passing check.
--if-revision guards the last accepted version. --if-content guards the files
on disk using revision from view without a draft, or contentRevision from check.
--render checks the default theme options (or --theme); --all-themes checks
every combination of options. Copy paths from view PACKAGE, e.g. --theme
color/dark. Choose one option per group per call. Errors exit with code 1.
Use --render with target and theme options. Choose --theme or --all-themes.
--element checks one page version or component variant. Choose it with
--platform or --variant. Render selectors do not limit source acceptance.
Use --json to check writeState even on error. A render failure can follow a committed edit.
Use gate.revert.argv to pin both the accepted revision and the rejected contents.
Add --file PATH to restrict the rollback. A repeat reports gate.revertStatus unchanged.
On stale_content (new edits), stale_revision (new baseline) or stale_revert
(expired request), run check without --revert and review the rejected files.
Keep --request-id when paging or raising --target-timeout. The local history cache
keeps 64 detailed receipts per package. It remembers spent custom rollback
IDs after eviction. A different version or content stops the retry.
For guarded rollbacks, bare UUIDs and revert/ IDs are reserved for gate.revert.argv.
Use the same CLI build and keep the issued revert/v2/ prefix. Older builds refuse it.
Replacing a rejected file even with identical bytes can require a fresh check.
Use --limit 0 to count render issues. --full keeps all issues even with a positive limit.
Read renderOk for completion and render.visualStatus, render.issueCount and
render.coverage for findings, even on exit 0 or with --limit 0. renderReplayed
identifies a reused report. renderCacheNote explains when a complete report
cannot be cached. In a read-only location, check reports file
problems and leaves the rollback baseline unchanged.
--draft FILE checks a page kept outside the package (a drafts/ folder beside
it, or - for standard input) with the package's Tokens and components.
Image paths are relative to pages/, e.g. ../assets/logo.png.
Use --draft-name Trial.mobile.html for stdin, or --platform mobile for an
unsuffixed name. A platform must agree with the name. Drafts never update
the accepted version. Only draft issues are listed. Package errors are counted.`;

// check is also the gate for an agent's direct edits: a passing check
// accepts the files; with errors, the changed files that keep the package
// valid are accepted and the ones with errors are rejected. --revert puts the
// rejected files (or only those named by --file) back to the accepted version.
// The rendering checks of check --render: under the default theme options,
// --theme ones, or every combination (--all-themes), issues saying which.
export async function renderChecks(root, pass, allThemes, expectedRevision) {
  return (await requestedRender(root, pass, allThemes, expectedRevision)).render;
}

function timeoutNote(args) {
  const spec = commandContract("check").parameters.targetTimeout;
  const current = Number(option(args, spec.option) ?? spec.default);
  const next = Math.min(spec.maximum, Math.max(spec.default, current * 2));
  const advice = current === spec.maximum
    ? `Rendering timed out at the maximum --target-timeout ${current}. Inspect the affected targets before retrying.`
    : `Rendering timed out. Retry with --target-timeout ${next}.`;
  if (flag(args, "--request-id")) return `${advice} Keep the same --request-id and other check options.`;
  if (flag(args, "--revert")) return `${advice} Review the current files first and run check --render without --revert or --file.`;
  return advice;
}

async function requestedRender(root, pass, allThemes, expectedRevision, renderKey, args = pass) {
  // Pin name lookup, theme enumeration and every worker to the same files.
  const resolution = await resolveWorkspace(root);
  const actualRevision = resolution.workspace.product.revision;
  if (expectedRevision && expectedRevision !== actualRevision)
    throw new SmallPenError("check_revision_changed",
      "The package changed between checking and rendering. Read the current edits and check again.",
      { expectedRevision, actualRevision });
  const { product, foundation, libraries } = resolution.workspace;
  // A count-only request and its later pages describe the same render.
  const selection = withoutOptions(pass, [], ["--limit", "--offset"]);
  const { render, ...receipt } = await renderWithReceipt(root, renderKey, {
    revisions: workspaceRevisions(product, foundation, libraries), allThemes, full: flag(pass, "--full"),
  }, () => renderSelection(root, selection, allThemes, resolution));
  // Look for real timeouts before a count-only or later page hides the issue.
  const page = { ...render, ...issuePage(render.issues, ["validate", root, ...pass]) };
  if (render.coverage?.failedTargetCount && render.issues.some(issue => issue.code === "validation_target_timeout"))
    page.timeoutNote = timeoutNote(args);
  return { render: page, ...receipt };
}

// Mixed-radix indexing visits the last group fastest. Keep only the current
// selection in memory so a cancellation need not enumerate the rest.
function themeCombination(groups, index) {
  const paths = new Array(groups.length);
  for (let i = groups.length - 1; i >= 0; i--) {
    const { options } = groups[i];
    paths[i] = options[index % options.length];
    index = Math.floor(index / options.length);
  }
  return paths;
}

async function renderSelection(root, pass, allThemes, resolution) {
  // Detailed single-target reports can still use an external reportPath.
  if (!allThemes) return renderReport(root, ["validate", root, ...pass], { resolution, unpaged: !flag(pass, "--full") });
  const groups = themeSettings(await tokenWorkspace(root, ["check", root], resolution.workspace)).groups ?? [];
  const count = groups.reduce((n, group) => n * group.options.length, 1);
  // Even the labels alone must fit in the serialized report.
  const minimumLabelSize = groups.reduce((size, { options }) =>
    size + 3 + options.reduce((shortest, path) => Math.min(shortest, path.length), Infinity), 0);
  if (count * minimumLabelSize > bufferConstants.MAX_STRING_LENGTH)
    throw new SmallPenError("theme_matrix_too_large",
      "The theme combinations exceed the size of a single report. Select a combination with --theme GROUP/OPTION instead of --all-themes.",
      { groupCount: groups.length, combinationCount: Number.isSafeInteger(count) ? count : undefined });
  const args = ["validate", root, ...withoutOptions(pass, [], ["--theme"])];
  const runs = [];
  for (let index = 0; index < count; index++) {
    const combo = themeCombination(groups, index);
    const report = await renderReport(root, [...args, ...combo.flatMap(theme => ["--theme", theme])], { unpaged: true, resolution });
    runs.push({ themes: combo.join(" + ") || "defaults", report });
    if (report.coverage.interrupted) break;
  }
  const allIssues = runs.flatMap(({ themes, report }) => report.issues.map(issue => ({ ...issue, themes })));
  const status = ["interrupted", "invalid", "partial", "valid"].find(status => runs.some(({ report }) => report.status === status));
  const first = runs[0].report;
  const coverage = themeCoverage(runs);
  const { themes: _themes, ...target } = first.selection ?? {};
  const details = {};
  for (const key of ["diagnostics", "hints"])
    if (runs.some(({ report }) => report[key]?.length))
      details[key] = runs.flatMap(({ themes, report }) => (report[key] ?? []).map(item => ({ ...item, themes })));
  const previewNotes = runs.filter(({ report }) => report.previewNote).map(({ themes, report }) => `[${themes}] ${report.previewNote}`);
  if (previewNotes.length) details.previewNote = previewNotes.join(" ");
  if (first.interactionStatus) {
    details.interactionIssueCount = runs.reduce((sum, { report }) => sum + report.interactionIssueCount, 0);
    details.interactionStatus = details.interactionIssueCount ? "issues"
      : runs.every(({ report }) => report.interactionStatus === "no-issues-found") ? "no-issues-found" : "not-checked";
  }
  return {
    packageId: first.packageId, foundationRevision: first.foundationRevision, libraryRevisions: first.libraryRevisions,
    note: first.note, warnings: first.warnings,
    ...(first.scopeNote ? { scopeNote: first.scopeNote } : {}),
    ...(first.target ? { target: first.target } : {}),
    status, dataStatus: runs.some(({ report }) => report.dataStatus === "invalid") ? "invalid" : "valid",
    visualStatus: status === "interrupted" || status === "partial" ? "partial" : allIssues.some((issue) => issue.severity !== "info") ? "issues"
      : coverage.complete ? "no-issues-found" : first.visualStatus === "not-checked" ? "not-checked" : "partial",
    ...(Object.keys(target).length ? { selection: target } : {}),
    combinations: runs.map(({ themes }) => themes),
    ...(runs.length < count ? {
      uncheckedCombinationCount: count - runs.length,
      uncheckedCombinations: Array.from({ length: Math.min(count - runs.length, 20) }, (_, i) =>
        themeCombination(groups, runs.length + i).join(" + ")),
      ...(count - runs.length > 20 ? { uncheckedNote: "Showing the first 20 untested combinations." } : {}),
    } : {}),
    coverage, ...details, issueCount: allIssues.length, issues: allIssues,
  };
}

function themeCoverage(runs) {
  const coverage = {
    complete: runs.every(({ report }) => report.coverage.complete && !report.coverage.interrupted),
    interrupted: runs.some(({ report }) => report.coverage.interrupted),
  };
  for (const key of ["targetCount", "totalTargetCount", "completedTargetCount", "failedTargetCount", "remainingCount",
    "skippedCount", "nodeCount", "visibleNodeCount", "connectionCount"]) {
    if (runs.some(({ report }) => key in report.coverage))
      coverage[key] = runs.reduce((sum, { report }) => sum + (report.coverage[key] ?? 0), 0);
  }
  for (const key of ["targets", "remaining", "skipped"])
    coverage[key] = runs.flatMap(({ themes, report }) => report.coverage[key].map(item =>
      typeof item === "string" ? `[${themes}] ${item}` : { ...item, themes: item.themes ?? themes }));
  if (runs.some(({ report }) => report.coverage.checks))
    coverage.checks = [...new Set(runs.flatMap(({ report }) => report.coverage.checks ?? []))];
  return coverage;
}

// Each line names the page version or variant, then the element.
function renderIssueLines(render) {
  return [
    ...(render?.scopeNote ? [render.scopeNote] : []),
    ...(render?.issues ?? []).map((issue) => {
      const place = [issue.themes ? `[${issue.themes}] ${issue.target ?? ""}`.trim() : issue.target, issue.where].filter(Boolean).join(": ");
      const examples = issue.examples?.length ? ` For example ${issue.examples.join("; ")}.` : "";
      // Repeats folded into this line, by name.
      const also = issue.alsoAt?.length ? ` Also at: ${issue.alsoAt.join("; ")}.` : "";
      return `render ${place ? `${place} ` : ""}${issue.code} ${issue.message ?? ""}${examples}${also}`.replace(/\s+/g, " ").trim();
    }),
    ...(render?.timeoutNote ? [render.timeoutNote] : []),
    ...(render?.paginationNote ? [render.paginationNote] : []),
    ...(render?.page?.hasMore
      ? [`${render.issues.length} of ${render.page.total} rendering problems shown; repeat this check with --offset ${render.page.offset + render.page.limit} --limit 100`]
      : []),
  ].join("\n");
}

// ", 2 rendering problems under light (defaults; …)" for the summary line.
function renderCountText(render, args) {
  if (!render || render.skipped) return "";
  if (render.coverage?.totalTargetCount === 0) return ", no targets to render";
  const problems = render.issueCount ?? 0;
  if (render.coverage?.interrupted) {
    const remaining = render.coverage.remainingCount ?? 0;
    const unstarted = render.uncheckedCombinationCount ?? 0;
    return `, render interrupted, ${remaining} pending target${remaining === 1 ? "" : "s"}` +
      (unstarted ? `, ${unstarted} theme combination${unstarted === 1 ? "" : "s"} not started` : "") +
      `, ${problems} finding${problems === 1 ? "" : "s"} so far`;
  }
  // Which theme options the render used: the defaults unless --theme or
  // --all-themes says otherwise.
  const checkedUnder = render.combinations
    ? ` under ${render.combinations.length} theme combination${render.combinations.length === 1 ? "" : "s"}`
    : render.selection?.themes?.length ? ` under ${render.selection.themes.join(" + ")}${flag(args, "--theme") ? "" : " (defaults; --all-themes checks every combination)"}` : "";
  const skipped = render.coverage?.skippedCount ?? 0;
  const checks = [...new Set((render.coverage?.skipped ?? []).map(item => item.check ?? item.code))];
  const note = skipped ? `, skipped ${skipped} (${checks.join(", ")})` : "";
  const failed = render.coverage?.failedTargetCount ?? 0;
  const incomplete = renderComplete(render) ? "" : ", render incomplete" +
    (failed ? `, ${failed} failed target${failed === 1 ? "" : "s"}` : "");
  const target = render.target;
  const version = target?.platform ?? target?.variant;
  const scope = target ? ` for ${target.page ?? target.component}` +
    (version ? ` (${version})` : "") + (target.element ? ` / ${target.element}` : "") : "";
  return `, ${problems} rendering problem${problems === 1 ? "" : "s"}${checkedUnder}${scope}${note}${incomplete}`;
}

// --- Drafts ----------------------------------------------------------------

// A draft is a page kept outside the package for review: a file such as
// drafts/Login.html beside the package, or text on standard input (--draft -).
// view, export and check draw it with the package's Tokens and components as
// one more page; the package never holds it: no revision, no changes, no
// accepted version. A draft that reads well becomes a page by moving its file
// into pages/.
const DRAFT_NAME = /^([^./\\]+)(?:\.(desktop|mobile|tablet))?$/;

async function readStandardInput() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function prepareDraft(packagePath, args) {
  const source = option(args, "--draft");
  if (source === undefined) return undefined;
  let text;
  let name;
  if (source === "-") {
    text = await readStandardInput();
    name = (option(args, "--draft-name") ?? "Draft").replace(/\.html$/i, "");
  } else {
    if (option(args, "--draft-name") !== undefined) {
      throw new SmallPenError("conflicting_draft_name", "--draft-name names a draft read from standard input; a draft file is named by its file name");
    }
    if (!/\.html$/i.test(source)) {
      throw new SmallPenError("invalid_draft", "A draft is a page file: NAME.html, or NAME.mobile.html for its mobile version");
    }
    try {
      text = await readFile(resolve(source), "utf8");
    } catch (error) {
      throw new SmallPenError("missing_draft", `Unable to read the draft: ${error.message}`);
    }
    name = basename(source).replace(/\.html$/i, "");
  }
  const match = DRAFT_NAME.exec(name);
  if (!match?.[1].trim())
    throw new SmallPenError("invalid_draft_name", "Use one page name, optionally with .desktop, .mobile or .tablet, for example Trial.mobile.html.");
  const [, page, suffix] = match;
  const platform = option(args, "--platform")?.toLowerCase() ?? suffix;
  if (platform && !["desktop", "mobile", "tablet"].includes(platform))
    throw new SmallPenError("unknown_platform", "A draft platform must be desktop, mobile or tablet.", { field: "platform" });
  if (suffix && platform !== suffix)
    throw new SmallPenError("conflicting_draft_platform", `This draft selects ${suffix}. Remove --platform ${platform} or change the draft name.`, { field: "platform" });
  let root;
  try {
    root = await realpath(resolve(packagePath));
  } catch (error) {
    throw new SmallPenError("invalid_package_path", `Unable to open Package: ${error.message}`);
  }
  const path = `pages/${page}${platform ? "." + platform : ""}.html`;
  const candidates = !platform || platform === "desktop" ? [`pages/${page}.html`, `pages/${page}.desktop.html`] : [path];
  for (const candidate of candidates) {
    try {
      await lstat(join(root, candidate));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw new SmallPenError("invalid_draft_name", `Cannot check ${candidate}: ${error.message}`);
    }
    throw new SmallPenError("draft_name_taken", `${candidate} is a page of the package; give the draft another name`);
  }
  return {
    root,
    path,
    file: source === "-" ? "<stdin>" : source,
    page,
    platform,
    // Its stylesheet is the package's tokens.css, wherever the draft is kept.
    bytes: Buffer.from(text.replace(/(<link\b[^>]*\bhref\s*=\s*["'])[^"']*tokens\.css(["'])/gi, "$1../tokens.css$2")),
  };
}

const FONT_MIME_BY_EXT = { ttf: "font/ttf", otf: "font/otf", woff: "font/woff" };
const inspectFontBytes = (bytes, path) =>
  inspectRenderableFont(bytes, FONT_MIME_BY_EXT[path?.split(".").at(-1)?.toLowerCase()]);

// The package's check with the draft as one more page; the draft's problems
// name the draft's own file.
async function checkDraft(draft) {
  const files = await readPackageFiles(draft.root);
  files.set(draft.path, draft.bytes);
  const result = await checkPackageFiles(files, {
    locator: draft.root,
    inspectFont: inspectFontBytes,
    inspectMedia: (bytes) => {
      try {
        const info = inspectMediaBytes(bytes);
        return { mimeType: info.mimeType, width: info.width, height: info.height };
      } catch {
        return undefined;
      }
    },
  });
  // The draft's own problems; the package's are counted, not listed: a draft
  // review is about the draft.
  const issues = result.issues
    .filter((issue) => issue.file === draft.path)
    .map((issue) => ({ ...issue, file: draft.file }));
  return {
    issues,
    draftErrors: issues.filter((issue) => issue.severity === "error").length,
    packageErrors: result.issues.filter((issue) => issue.file !== draft.path && issue.severity === "error").length,
    warnings: issues.filter((issue) => issue.severity !== "error").length,
  };
}

function draftLabel(draft) {
  return { file: draft.file, page: draft.page, ...(draft.platform ? { platform: draft.platform } : {}) };
}

async function printDraftCheck(draft, checked, render, args) {
  const ok = checked.draftErrors === 0 && checked.packageErrors === 0;
  if (flag(args, "--json")) {
    printJson({
      ok,
      draft: draftLabel(draft),
      contractRevision: await cliContractRevision(),
      writeState: "not-applied",
      changed: false, changedFiles: [], changedFileCount: 0,
      draftErrors: checked.draftErrors, packageErrors: checked.packageErrors,
      draftNote: checked.packageErrors
        ? "The package has errors. Check its source separately. Only draft issues are listed here. No package changes were applied."
        : "Draft checks leave the package and its rollback baseline untouched.",
      ...(render ? { renderOk: renderComplete(render) } : {}),
      errors: checked.draftErrors + checked.packageErrors,
      warnings: checked.warnings,
      issues: checked.issues,
      ...(render ? { render: render.skipped ? render : Object.fromEntries(Object.entries(render).filter(([key]) => !["revision", "productRevision", "outputBytes"].includes(key))) } : {}),
    }, args);
  } else {
    const lines = checked.issues.length ? `${formatIssues(checked.issues)}\n` : "";
    const renderLines = renderIssueLines(render);
    const counts = `${checked.draftErrors + checked.packageErrors} error${checked.draftErrors + checked.packageErrors === 1 ? "" : "s"}, ${checked.warnings} warning${checked.warnings === 1 ? "" : "s"}`;
    const packageNote = checked.packageErrors ? `The package itself has ${checked.packageErrors} error${checked.packageErrors === 1 ? "" : "s"}: fix them first (smallpen check ${draft.root}).\n` : "";
    process.stdout.write(`${lines}${renderLines ? `${renderLines}\n` : ""}${render?.skipped ? `render skipped: ${render.skipped}\n` : ""}${packageNote}${ok ? "ok" : "failed"}: draft ${draft.page}${draft.platform ? ` (${draft.platform})` : ""}: ${counts}${renderCountText(render, args)}; nothing was written to the package\n`);
  }
  if (!ok) process.exitCode = 1;
  return ok;
}

// A draft always represents one version. Leaving off --platform would
// include saved siblings in issue reports, renders and HTML exports.
function draftTarget(draft) {
  return ["--page", draft.page, "--platform", draft.platform ?? "desktop"];
}

// view and export of a draft: check it, lay it over the package, and name
// it as the page to look at.
export async function draftArgs(packagePath, args) {
  const draft = await prepareDraft(packagePath, args);
  if (!draft) return { args };
  const output = option(args, "--output");
  if (draft.file !== "<stdin>" && output) protectDraft(draft.file, output);
  const checked = await checkDraft(draft);
  if (checked.draftErrors || checked.packageErrors) {
    await printDraftCheck(draft, checked, undefined, args);
    return { stop: true };
  }
  await overlayDraft(draft.root, draft);
  return {
    draft,
    args: [
      ...withoutOptions(args, [], ["--draft", "--draft-name", "--platform"]),
      ...draftTarget(draft),
    ],
  };
}

// A draft is not a revision of the package: replies say which draft they show.
export function withDraft(value, draft) {
  if (!draft || !value || typeof value !== "object") return value;
  const { revision: _revision, productRevision: _productRevision, ...rest } = value;
  if (rest.nextOperations) {
    const stdin = draft.file === "<stdin>";
    const source = stdin ? ["--draft", "-", "--draft-name", basename(draft.path, ".html")]
      : ["--draft", draft.file, ...(draft.platform ? ["--platform", draft.platform] : [])];
    rest.nextOperations = rest.nextOperations.map(operation => ({
      ...operation,
      argv: [...withoutOptions(operation.argv, [], ["--page", "--platform"]), ...source],
      ...(stdin ? { note: "Provide the same draft on stdin again." } : {}),
    }));
  }
  return { draft: draftLabel(draft), ...rest };
}

// Bound each path summary to 1 KiB of encoded JSON. Count all matches
// even when their names do not fit.
function retainedPaths(...groups) {
  let remaining = 1024 - Buffer.byteLength(JSON.stringify(groups.map(() => [])));
  return groups.map(paths => paths.filter(path => {
    const bytes = Buffer.byteLength(JSON.stringify(path)) + 1;
    if (bytes > remaining) return false;
    remaining -= bytes;
    return true;
  }));
}

function originalChanges(paths) {
  if (!paths.length) return {};
  const [changedFiles] = retainedPaths(paths);
  const omittedChangedFileCount = paths.length - changedFiles.length;
  return { changedFiles, ...(omittedChangedFileCount ? { omittedChangedFileCount } : {}) };
}

function rollbackSelection(only, reverted = []) {
  const matched = new Set(reverted.map(entry => entry.path));
  const unmatched = only.filter(path => !matched.has(path));
  const [revertedFiles, unmatchedFiles] = retainedPaths([...matched].sort(), unmatched);
  const omittedFileCount = only.length - revertedFiles.length - unmatchedFiles.length;
  return { revertedFiles, unmatchedFiles, unmatchedFileCount: unmatched.length, ...(omittedFileCount ? { omittedFileCount } : {}) };
}

// Read the files and publish what passed under the same lock as an App save.
// Rendering runs after the lock. A read-only check only reports its snapshot.
async function checkEdits(root, args, { readOnly = false } = {}) {
  const checkFiles = (files) => checkPackageFiles(files, {
    locator: root,
    inspectFont: inspectFontBytes,
    inspectMedia: (bytes) => {
      try {
        const { mimeType, width, height } = inspectMediaBytes(bytes);
        return { mimeType, width, height };
      } catch {
        return undefined;
      }
    },
  });
  let files = await readPackageFiles(root);
  let result = await checkFiles(files);
  const stored = await readAccepted(root);
  const packageId = stored && packageIdOf(files);
  const replaced = Boolean(packageId && packageId !== packageIdOf(stored.text));
  const accepted = replaced ? undefined : stored;
  if (replaced && flag(args, "--revert"))
    throw new SmallPenError("stale_baseline",
      "The accepted files belong to a different package at this path. Inspect the current files and run a passing check without --revert.",
      { acceptedRevision: stored.revision, issues: result.issues });
  let contentRevision = filesRevision(files);
  const session = await beginCheck(root, args, accepted, contentRevision, result);
  const { requestId, previousRevision, receipt } = session;
  const replayed = Boolean(receipt);
  if (readOnly) {
    if (requestId) throw new SmallPenError("package_not_writable", "A read-only check cannot record --request-id. Omit it to inspect the package.");
    const revision = result.ok ? await rememberPackageFiles(root, files) : undefined;
    return { root, files, result, revision, acceptedChanges: [], readOnly, previousRevision, contentRevision, replaced };
  }
  const only = await rollbackFiles(root, args, files, accepted);
  const assess = async () => {
    if (result.ok || !accepted) return undefined;
    const gate = await gateFiles(root, accepted, files, checkFiles);
    await identifyRejection(session, root, gate.rejected, contentRevision);
    return gate;
  };
  let gate = await assess();
  // Validate the selection on the prospective version. The edit itself can
  // introduce a theme or remove one, including during a scoped restoration.
  const product = result.snapshot ?? gate?.snapshot;
  if (!replayed && product && flag(args, "--theme"))
    await tokenWorkspace(root, args, { product, libraries: [] });
  if (!replayed) {
    const accept = result.ok
      ? (accepted?.revision !== contentRevision || session.refreshBaseline ? files : undefined)
      : gate?.accepted?.length ? gate.candidate : undefined;
    await prepareCheckWrite(session, root, { accept, rejected: Boolean(gate?.rejected.length), revert: flag(args, "--revert") });
  }
  let reverted;
  if (!replayed && flag(args, "--revert") && gate) {
    const paths = gate.rejected.map(({ path }) => path).filter((path) => !only.length || only.includes(path));
    if (paths.length) {
      const current = filesRevision(await readPackageFiles(root));
      if (current !== contentRevision) throw staleContent(contentRevision, current, requestId);
      reverted = await trackedWrite(start => revertFiles(root, accepted, paths, files, async () => {
        await reserveRollback(session, { restoring: true });
        start();
      }, session.identities), { deferStart: true });
      files = await readPackageFiles(root);
      contentRevision = filesRevision(files);
      result = await checkFiles(files);
      gate = await assess();
    }
  }
  // A no-op also consumes a custom rollback ID. Otherwise a delayed retry
  // in another cache could unexpectedly revert a later edit.
  if (session.sharedRollback && !session.reserved) await reserveRollback(session);
  // The revision of these files, as every other command reports it, and
  // remembered so `changes --since` can start from what was checked.
  const revision = result.ok ? await rememberPackageFiles(root, files) : undefined;
  // What passes is accepted: the whole package, or the changes that keep it
  // valid when other files have errors.
  const acceptedChanges = replayed ? [] : result.ok ? (accepted ? changedPaths(accepted, files) : []) : gate?.accepted ?? [];
  if (!replayed && ((result.ok && (!accepted || session.refreshBaseline)) || acceptedChanges.length)) {
    try {
      await trackedWrite(() => writeAccepted(root, result.ok ? files : gate.candidate));
    } catch (error) {
      if (error.code === "check_cache_unavailable")
        throw new SmallPenError(error.code, error.message, { ...error.details, reverted, revision });
      throw new SmallPenError("accept_failed",
        "Could not save the rollback baseline. Verify the files before retrying check.",
        { reason: error.message, reverted, revision });
    }
  }
  // With rejected files, the accepted version (the good changes kept) has a
  // revision of its own: changes --since can start from it.
  const acceptedRevision = !result.ok && gate?.candidate ? await rememberPackageFiles(root, gate.candidate) : undefined;
  const changedFiles = [...new Set([...acceptedChanges, ...(reverted ?? []).map(entry => entry.path)])].sort();
  const selection = !replayed && only.length ? rollbackSelection(only, reverted) : undefined;
  const revertId = await finishCheck(session, {
    originalResult: {
      writeState: result.ok && currentWriteState() === "not-applied" ? "unchanged" : currentWriteState(),
      changedFileCount: changedFiles.length,
      ...(requestId ? originalChanges(changedFiles) : {}),
      revertedFileCount: reverted?.length ?? 0,
      ...selection,
    },
    acceptedRevision: revision ?? acceptedRevision ?? accepted?.revision,
    contentRevision,
    rejected: Boolean(gate?.rejected.length),
    revert: flag(args, "--revert"),
  });
  return { root, files, result, accepted, gate, reverted, selection, revision, acceptedChanges, acceptedRevision, replaced,
    previousRevision, contentRevision, requestId, replayed, revertId, renderKey: session.renderIdentity, changedFiles, originalResult: receipt?.originalResult };
}

function shellArgument(value) {
  if (/^[a-zA-Z0-9_.:/-]+$/.test(value)) return value;
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export async function checkCommand(args) {
  if (flag(args, "--help")) {
    process.stdout.write(`${CHECK_HELP}\n`);
    return;
  }
  const packagePath = args[1];
  if (!packagePath || packagePath.startsWith("--")) throw new SmallPenError("missing_package", "check needs a package path", { usage: "smallpen check <package> [--revert] [--render] [--json]" });
  args = validateCommandArguments("check", args);
  if (flag(args, "--element") && !["--page", "--component", "--draft"].some(name => flag(args, name)))
    throw new SmallPenError("incomplete_view_target", "--element needs --page, --component or --draft");
  const draft = await prepareDraft(packagePath, args);
  if (draft) {
    // A draft is checked, never accepted: the gate and the history are the
    // package's.
    const checked = await checkDraft(draft);
    let render;
    if (flag(args, "--render")) {
      if (checked.draftErrors || checked.packageErrors) render = { skipped: "The files have errors; fix them before rendering" };
      else {
        await overlayDraft(draft.root, draft);
        const pass = [
          ...withoutOptions(args.slice(2), ["--render", "--json", "--all-themes"], ["--draft", "--draft-name", "--page", "--platform"]),
          ...draftTarget(draft),
        ];
        render = await renderChecks(draft.root, pass, flag(args, "--all-themes"));
      }
    }
    await printDraftCheck(draft, checked, render, args);
    return;
  }
  const { root, files, result, accepted, gate, reverted, selection, revision, acceptedChanges, acceptedRevision, readOnly, replaced,
    previousRevision, contentRevision, requestId, replayed, revertId, renderKey, changedFiles = [], originalResult } =
    await withPackageWriteLock(packagePath, path => checkEdits(path, args), {
      onReadOnly: flag(args, "--revert") ? undefined : path => checkEdits(path, args, { readOnly: true }),
    });
  const rejected = gate?.rejected ?? [];
  const misses = selection?.unmatchedFileCount
    ? { unmatchedFiles: selection.unmatchedFiles, unmatchedFileCount: selection.unmatchedFileCount }
    : undefined;
  // --render draws what the files describe; it needs files that read.
  let render, renderReplayed, renderCacheNote;
  if (flag(args, "--render")) {
    const pass = withoutOptions(args.slice(2), ["--render", "--json", "--revert", "--all-themes"], ["--file", "--if-revision", "--if-content", "--request-id"]);
    if (!result.ok) render = { skipped: "The files have errors; fix them before rendering" };
    else {
      try {
        ({ render, renderReplayed, renderCacheNote } = await requestedRender(root, pass, flag(args, "--all-themes"), revision, renderKey, args));
      } catch (error) {
        error = withIgnoredDesignError(error, result.issues);
        if (currentWriteState() !== "committed" && !requestId) throw error;
        const note = replayed ? "This request already completed its file checks. Inspect originalResult before retrying."
          : "File checks already completed. Inspect the accepted revision and reverted files before retrying.";
        throw new SmallPenError(error instanceof SmallPenError ? error.code : "render_failed",
          `${error.message.replace(/\.$/, "")}. ${note}`,
          { ...error.details, acceptedRevision: revision, accepted: acceptedChanges, reverted, ...misses,
            ...(requestId ? { requestId, replayed, originalResult, previousRevision, contentRevision } : {}) });
      }
    }
  }
  // Rendering problems are reported for the agent to look at; only file
  // and rule errors fail the check.
  const ok = result.ok;
  const writeState = (ok || replayed) && !readOnly && currentWriteState() === "not-applied" ? "unchanged" : currentWriteState();
  const revertArgv = ["check", root, "--if-revision", acceptedRevision ?? accepted?.revision,
    "--if-content", contentRevision, "--request-id", revertId, ...(flag(args, "--json") ? ["--json"] : []), "--revert"];
  const gateReply = {
    ...(acceptedChanges.length ? { accepted: acceptedChanges } : {}),
    ...(gate?.unresolved ? {
      unresolved: gate.unresolved,
      note: "Check could not attribute the remaining errors to a single edit. Fix the reported errors and check the retained edits again.",
    } : {}),
    ...(rejected.length
      ? {
          rejected: rejected.map(({ path, change, issues }) => ({
            path,
            change,
            errors: issues.length,
            issues: issues.map(({ causedBy: _causedBy, details: _details, ...issue }) => issue),
            ...(issues.some((issue) => issue.causedBy) ? { breaks: [...new Set(issues.map((issue) => issue.file).filter(Boolean))] } : {}),
          })),
          revert: {
            argv: revertArgv,
            note: "Restores only this checked version. Add --file PATH to restrict it to your own rejected edits.",
          },
        }
      : {}),
    ...(reverted?.length ? { reverted } : {}),
    ...misses,
    ...(replaced && !result.ok ? { note: "The previous baseline belongs to a different package. Fix the errors and run a passing check before reverting edits." }
      : readOnly ? { note: "Read-only package location: checked the files without updating the rollback baseline." }
      : !result.ok && !accepted ? { note: "No accepted version yet: nothing to revert to. Fix the errors; the first passing check is accepted." } : {}),
  };
  if (flag(args, "--revert")) {
    const { unmatchedFiles = [], unmatchedFileCount = 0, omittedFileCount } = originalResult ?? selection ?? {};
    const revertedFiles = originalResult?.revertedFiles ?? selection?.revertedFiles ??
      (originalResult?.changedFileCount === originalResult?.revertedFileCount ? originalResult?.changedFiles : undefined) ?? [];
    gateReply.revertStatus = reverted?.length ? (unmatchedFileCount ? "partial" : "reverted") : "unchanged";
    const names = paths => paths.length ? ` (${paths.join(", ")})` : "";
    const notes = [gateReply.note];
    const count = originalResult?.revertedFileCount;
    if (count) notes.push(`This request already restored ${count} file${count === 1 ? "" : "s"}${names(revertedFiles)}. No files were restored again.`);
    else if (!reverted?.length) notes.push("Nothing to revert.");
    if (unmatchedFileCount) notes.push(`${unmatchedFileCount} requested file${unmatchedFileCount === 1 ? "" : "s"} did not match a rejected edit${names(unmatchedFiles)}.`);
    else if (!count && !reverted?.length) notes.push("No rejected files matched.");
    const omitted = replayed ? omittedFileCount : unmatchedFileCount - unmatchedFiles.length;
    if (omitted) notes.push(`${omitted} file path${omitted === 1 ? "" : "s"} omitted.`);
    if (notes.length > 1) gateReply.note = notes.filter(Boolean).join(" ");
  }
  if (flag(args, "--json")) {
    printJson({
      ok,
      writeState,
      contractRevision: await cliContractRevision(),
      requestId,
      ...(requestId ? { replayed, originalResult } : {}),
      previousRevision: previousRevision ?? null,
      ...(!accepted && ok && !readOnly && !replayed ? { baselineCreated: true } : {}),
      contentRevision,
      changed: writeState === "committed",
      changedFiles,
      changedFileCount: changedFiles.length,
      errors: result.errors,
      warnings: result.warnings,
      // With rejected files, the counts are of the accepted version, as the
      // text says.
      summary: rejected.length && gate?.summary ? gate.summary : result.summary,
      ...(revision ? { revision } : {}),
      ...(acceptedRevision ? { acceptedRevision } : {}),
      issues: result.issues,
      ...(Object.keys(gateReply).length ? { gate: { ...gateReply, ...(rejected.length && gate?.summary ? { acceptedSummary: gate.summary } : {}) } } : {}),
      ...(render
        ? {
            renderOk: renderComplete(render),
            renderReplayed,
            renderCacheNote,
            render: render.skipped
              ? render
              : Object.fromEntries(Object.entries(render).filter(([key]) => !["revision", "productRevision", "outputBytes"].includes(key))),
          }
        : {}),
    }, args);
  } else {
    const issueKey = (issue) => `${issue.file}\0${issue.line}\0${issue.column}\0${issue.code}\0${issue.message}`;
    // An error that another file's change causes says so on its own line,
    // without a "did you mean" that would send the fix to the wrong file.
    const causes = new Map();
    for (const entry of rejected)
      for (const issue of entry.issues)
        if (issue.causedBy && issue.file !== issue.causedBy) causes.set(issueKey(issue), entry);
    const shown = result.issues.map((issue) => {
      const cause = causes.get(issueKey(issue));
      if (!cause) return issue;
      const message = issue.message.replace(/; (did you mean|Tokens like it|parts:).*$/, "");
      return { ...issue, message: `${message} ← caused by the change to ${cause.path} (${cause.change}), which this check rejected; see the guarded revert command below` };
    });
    const lines = shown.length ? `${formatIssues(shown)}\n` : "";
    const shownIssues = new Set(result.issues.map(issueKey));
    const gateLines = [
      ...(reverted ?? []).map(({ path, action }) => `reverted ${path} (${action === "removed" ? "removed: it was new" : "restored the accepted version"})`),
      ...rejected.flatMap(({ path, change, issues }) => {
        const elsewhere = issues.some((issue) => issue.causedBy)
          ? ` in ${[...new Set(issues.map((issue) => issue.file).filter(Boolean))].join(", ")}`
          : "";
        // Errors that show only once the other rejected files go back
        // (a page using a Token from a rejected tokens.css) are listed here.
        const unseen = issues.filter((issue) => !shownIssues.has(issueKey(issue)));
        // A component file whose component got another name: say so, since
        // the copies still use the old one.
        const names = (text) => [...String(text ?? "").matchAll(/<sp-component\s[^>]*name="([^"]+)"/g)].map((match) => match[1]);
        const before = path.startsWith("components/") && accepted ? names(accepted.text.get(path)) : [];
        const after = path.startsWith("components/") ? names(files.get(path)) : [];
        const gone = before.filter((name) => !after.includes(name));
        const came = after.filter((name) => !before.includes(name));
        const elsewhereNamed = (name) => [...files.keys()].find((other) => other !== path && other.startsWith("components/") && names(files.get(other)).includes(name));
        const taken = came.length === 1 ? elsewhereNamed(came[0]) : undefined;
        const renamed = gone.length === 1 && came.length === 1
          ? taken
            ? `; it renames ${gone[0]} to ${came[0]}, which ${taken} already defines: pick another name`
            : `; it renames ${gone[0]} to ${came[0]}: write component="${came[0]}" in the copies, or keep the name`
          : gone.length && change !== "deleted" ? `; it no longer defines ${gone.join(", ")}, which copies still use` : "";
        return [
          `rejected ${path} (${change}): causes ${issues.length} error${issues.length === 1 ? "" : "s"}${elsewhere}${renamed}${unseen.length ? ", with the other rejected files put back:" : ""}`,
          ...(unseen.length ? formatIssues(unseen).split("\n").map((line) => `  ${line}`) : []),
        ];
      }),
      ...acceptedChanges.map((path) => `accepted ${path}${files.has(path) ? accepted?.text.has(path) || accepted?.assets.has(path) ? "" : " (added)" : " (deleted)"}`),
      ...(rejected.length ? [`Run smallpen ${revertArgv.map(shellArgument).join(" ")} to restore this version. Add --file PATH to restore only that file.`] : []),
      ...(replayed ? [`Request ${requestId} already completed its file checks. No changes were repeated.`] : []),
      ...(!originalResult?.revertedFileCount
        ? (originalResult?.changedFiles ?? []).map(path => `previously accepted ${path}`) : []),
      ...(originalResult?.omittedChangedFileCount
        ? [`${originalResult.omittedChangedFileCount} earlier changed file paths omitted.`] : []),
      ...(renderReplayed ? ["Reused the complete rendering report for this request."] : []),
      ...(renderCacheNote ? [renderCacheNote] : []),
      ...(gateReply.note ? [gateReply.note] : []),
    ].join("\n");
    const renderLines = renderIssueLines(render);
    const counts = `${result.errors} error${result.errors === 1 ? "" : "s"}, ${result.warnings} warning${result.warnings === 1 ? "" : "s"}`;
    const renderCount = renderCountText(render, args);
    // With rejected files, the counts are of what was accepted.
    const counted = rejected.length && gate?.summary ? gate.summary : result.summary;
    const unused = ignoredDesignWarning(result.issues) ? " (usage excludes ignored files)"
      : counted.unusedTokens ? ` (${counted.unusedTokens} not used by any page or component; token list --unused names them)` : "";
    const scope = `${rejected.length && gate?.summary ? "accepted version: " : ""}${counted.pages} pages (${counted.pageVersions} versions), ${counted.components} components (${counted.variants} variants), ${counted.tokens} Tokens${unused}`;
    // The revision changes --since starts from.
    const unchanged = writeState === "unchanged" ? "; rollback baseline unchanged" : "";
    const revisionLine = revision ? `revision ${revision}\n` : acceptedRevision ? `accepted revision ${acceptedRevision}\n` : "";
    process.stdout.write(`${lines}${gateLines ? `${gateLines}\n` : ""}${renderLines ? `${renderLines}\n` : ""}${render?.skipped ? `render skipped: ${render.skipped}\n` : ""}${ok ? "ok" : "failed"}: ${counts}${renderCount}; ${scope}${unchanged}\n${revisionLine}`);
  }
  if (!ok) process.exitCode = 1;
}

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { chmod, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import cli from "../../package.json" with { type: "json" };
import { SmallPenError } from "@smallpen/core";
import { publicGuidance } from "../command-tree.mjs";
import { contractRevision } from "../daemon-build.cjs";
import { outputPackageRoot, withOutputDirectoryLock } from "@smallpen/local-package";
import { guardDeliveryFiles, sameOutput } from "./delivery-files.mjs";
import { packageOwners } from "./design-helpers.mjs";
import { textPrefix } from "./text.mjs";
import { artifactDirectory, checkOutputError, OUTPUT_LIMIT_BYTES, realDestination, saveResult } from "../result-files.mjs";

let writeState = "not-applied";
let written = [];
let draftSource;
export const writtenOutputs = () => written;

// HTML reviews publish their index last. Until then a failed export may
// have left files on disk, even when rendering never completed.
export function recordReviewWrite(file) {
  writeState = "unknown";
  if (file) written.push(file);
}

export function outputConfirmation() {
  const changed = written.length > 0;
  return { writeState: changed ? "committed" : "unchanged", changed, changedFileCount: written.length, changedFiles: written };
}
export const currentWriteState = () => writeState;
export function resetWriteState() {
  writeState = "not-applied";
  written = [];
  draftSource = undefined;
}

// Check both the caller's spelling and every final filename. The draft
// may be a link to an implicitly generated companion such as Proof.spec.txt.
export function protectDraft(file, output) {
  draftSource = realDestination(resolve(file));
  guardDraft(realDestination(resolve(output)));
}
function guardDraft(path) {
  if (path === draftSource)
    throw new SmallPenError("output_overwrites_draft", "Choose an --output path different from the draft file.", { path });
}
// Refusals that come before anything is written.
const REFUSED_BEFORE_WRITING = new Set([
  "workspace_already_exists", "invalid_workspace_path", "invalid_package_path", "package_already_exists",
  "init_inside_package", "invalid_package_name", "invalid_init_layout", "check_cache_unavailable",
]);
export async function trackedWrite(action, { deferStart = false } = {}) {
  const previous = writeState;
  const start = () => { writeState = "unknown"; };
  if (!deferStart) start();
  try {
    const result = await action(start);
    writeState = "committed";
    return result;
  } catch (error) {
    if (REFUSED_BEFORE_WRITING.has(error?.code)) writeState = previous;
    throw error;
  }
}

// Locale-independent order for JSON output: localeCompare follows the host
// LANG (Danish sorts "aa" after "ab"), which would reorder lists and pages.
function compareText(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function pageItems(items, { limit = 20, offset = 0 } = {}) {
  return {
    items: items.slice(offset, offset + limit),
    page: {
      hasMore: limit > 0 && offset + limit < items.length,
      limit,
      offset,
      total: items.length,
    },
  };
}

export function previewNote(count) {
  return `The local preview cannot compute some automatic sizes in ${count} place${count === 1 ? "" : "s"}; geometry there may differ in the App.`;
}

// IDs are the package's and the App's, not the agent's: every command names
// things, so replies leave IDs out unless --full asks for the stored data.
// schema documents stored fields by their names.
const ID_KEY = /^(id|[a-z][A-Za-z]*Ids?)$/;
const emptied = (before, after) =>
  after && typeof after === "object" && !Array.isArray(after) && Object.keys(after).length === 0 &&
  before && typeof before === "object" && Object.keys(before).length > 0;
function withoutIds(value) {
  // An entry that held only IDs says nothing once they go: leave it out.
  if (Array.isArray(value))
    return value.map((child) => [child, withoutIds(child)]).filter(([before, after]) => !emptied(before, after)).map(([, after]) => after);
  if (!value || typeof value !== "object" || value instanceof Map || value instanceof Uint8Array) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key === "batchId" || key === "requestId" || !ID_KEY.test(key))
      .map(([key, child]) => [key, child, key === "argv" ? child : withoutIds(child)])
      .filter(([, before, after]) => !emptied(before, after))
      .map(([key, , after]) => [key, after]),
  );
}
function keepsIds(args) {
  return (
    args.includes("--full") ||
    ["schema", "help", "version", "--help", "-h", "--version"].includes(args[0]) ||
    args.includes("--help")
  );
}

const pick = (source, keys) =>
  Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

// What a reply too large for stdout keeps: confirmations and recovery.
const CONFIRMATION_KEYS = [
  "renderCacheNote",
  "temporary", "outputNote", "draftErrors", "packageErrors", "draftNote",
  "mode", "since", "cliVersion", "contractRevision", "requestId", "previousRevision", "contentRevision", "changed", "changedFileCount", "baselineCreated", "replayed", "originalResult", "renderOk", "renderReplayed",
];
const BRIEF_KEYS = [
  ...CONFIRMATION_KEYS,
  "scopeNote",
  "labels",
  "draft",
  "ok", "errors", "acceptedRevision", "writeState", "changeCount", "packageId", "revision", "productRevision", "foundationRevision", "libraryRevisions", "historyWindow", "summary",
  "target", "selection", "page", "paginationNote", "localeNote", "renderHash", "width", "height", "mimeType", "output", "imagePath", "specPath",
  "wireframePath", "layout", "evidencePath", "manifestPath", "status", "dataStatus", "visualStatus", "interactionStatus",
  "interactionIssueCount", "issueCount", "issueSummary", "checked", "checkedGroups", "coverage", "reportPath", "textLayout", "packagePath", "packages",
];
// Dropped in this order until the brief fits.
const DROPPABLE_KEYS = [
  "nextOperations", "libraryRevisions", "selection", "target", "page", "summary", "output", "imagePath", "specPath",
  "wireframePath", "layout", "evidencePath", "manifestPath", "issueSummary",
];
const FALLBACK_KEYS = new Set([
  ...CONFIRMATION_KEYS,
  "ok", "errors", "warnings", "gate", "render", "acceptedRevision", "writeState", "changeCount", "resultFile", "outputDetail", "error", "revision", "status", "dataStatus", "visualStatus", "interactionStatus",
  "issueCount", "diagnosticCount", "partialRender", "interactionIssueCount", "warningCount",
]);
const ERROR_DETAIL_KEYS = [
  "originalResult", "replayed", "previousRevision", "existingRevision", "requestId", "expectedContent", "contentRevision", "observedRevision", "errors", "warnings",
  "acceptedRevision", "expectedRevision", "batchId", "baseRevision", "actualRevision", "currentRevision", "committedRevision", "correction", "recovery",
  "field", "path", "expected", "received", "suggestion", "operationIndex", "operationType", "schemaCommand",
];
const REVISION_DETAIL_KEYS = ["requestId", "expectedRevision", "acceptedRevision", "expectedContent", "contentRevision", "observedRevision", "batchId", "baseRevision", "actualRevision", "currentRevision", "committedRevision"];

const diagnosticSummary = (diagnostics = []) => ({
  diagnosticCount: diagnostics.length,
  ...(diagnostics.some(({ code }) => /partial|unsupported|fallback|unresolved|missing|placeholder/.test(code))
    ? { partialRender: true }
    : {}),
});

function brief(value, resultFile, json, limitBytes, encode) {
  const reply = pick(value, BRIEF_KEYS);
  if (typeof value.warnings === "number") reply.warnings = value.warnings;
  if (value.gate) {
    const gate = value.gate;
    reply.gate = {
      ...pick(gate, ["revertStatus", "unmatchedFileCount"]),
      ...(gate.accepted ? { acceptedFileCount: gate.accepted.length } : {}),
      ...(gate.rejected ? { rejectedFileCount: gate.rejected.length } : {}),
      ...(gate.reverted ? { revertedFileCount: gate.reverted.length } : {}),
      ...(gate.unresolved ? { unresolvedFileCount: gate.unresolved.length } : {}),
      ...(gate.note && Buffer.byteLength(gate.note) <= 512 ? { note: gate.note } : {}),
      ...(gate.revert && Buffer.byteLength(encode(gate.revert)) <= 2048 ? { revert: gate.revert } : {}),
    };
  }
  if (value.render) {
    reply.render = pick(value.render, ["status", "dataStatus", "visualStatus", "skipped", "issueCount", "scopeNote", "paginationNote", "timeoutNote", "page", "reportPath", "uncheckedCombinationCount", "uncheckedNote"]);
    if (value.render.target && Buffer.byteLength(encode(value.render.target)) <= 512) reply.render.target = value.render.target;
    if (value.render.coverage)
      reply.render.coverage = pick(value.render.coverage, ["complete", "targetCount", "skippedCount", "failedTargetCount", "remainingCount"]);
  }
  if (value.diagnostics) Object.assign(reply, diagnosticSummary(value.diagnostics));
  if (value.image) {
    reply.image = {
      ...diagnosticSummary(value.image.diagnostics),
      ...pick(value.image, ["output", "renderHash", "width", "height", "mimeType"]),
    };
    Object.assign(reply, diagnosticSummary(value.image.diagnostics));
  }
  if (value.nextOperations) reply.nextOperations = value.nextOperations;
  if (value.start) {
    const { presentationId, rootNode, screenId } = value.start;
    reply.start = { presentationId, rootNode, screenId };
  }
  if (value.error) {
    const details = value.error.details ?? {};
    reply.error = {
      code: value.error.code,
      writeState: value.error.writeState,
      message: textPrefix(value.error.message, 1024),
      details: {
        ...pick(details, ERROR_DETAIL_KEYS),
        ...(details.commands && JSON.stringify(details.commands).length < 4096
          ? { commands: details.commands }
          : {}),
        nextOperations: (details.nextOperations ?? [])
          .slice(0, 3)
          .map(({ args: operationArgs, ...operation }) => ({
            ...operation,
            ...(operationArgs
              ? {
                  args: Object.fromEntries(
                    Object.entries(operationArgs).filter(
                      ([key, value]) =>
                        key !== "operations" &&
                        (JSON.stringify(value) ?? "").length < 1024,
                    ),
                  ),
                }
              : {}),
          })),
      },
    };
  }
  if (Array.isArray(value.warnings)) {
    reply.warningCount = value.warnings.length;
    const warnings = Buffer.byteLength(encode(value.warnings)) <= 2048 ? value.warnings
      : value.warnings.filter(item => ["baseline_confirmation_required", "check_cache_unavailable", "unknown_file"].includes(item?.code));
    if (warnings.length && Buffer.byteLength(encode(warnings)) <= 2048) reply.warnings = warnings;
  }
  reply.resultFile = resultFile;
  reply.outputDetail = {
    omitted: true,
    bytes: Buffer.byteLength(json) + 1,
    limitBytes,
    // Callers that always want one path can ask for the whole reply.
    inline: "--stdout prints the whole result instead",
  };
  if (value.target?.pages !== undefined && ["png", "wireframe"].includes(value.as) && reply.nextOperations?.length) {
    reply.outputDetail.nextOperations = "Read nextOperations in resultFile.path for the complete list of page checks.";
    reply.nextOperations = reply.nextOperations.slice(0, 1);
  }
  let encoded = encode(reply);
  const fits = () => Buffer.byteLength(encoded) + 1 <= limitBytes;
  for (const key of DROPPABLE_KEYS) {
    if (fits()) break;
    delete reply[key];
    encoded = encode(reply);
  }
  if (!fits() && reply.error) {
    const { code, message, details } = reply.error;
    reply.error = {
      code,
      writeState: value.error.writeState,
      message,
      details: Object.fromEntries(
        REVISION_DETAIL_KEYS.filter((key) => details[key] !== undefined).map((key) => [
          key,
          typeof details[key] === "string" ? textPrefix(details[key], 256) : details[key],
        ]),
      ),
    };
    encoded = encode(reply);
  }
  if (!fits()) {
    const fallback = Object.fromEntries(Object.entries(reply).filter(([key]) => FALLBACK_KEYS.has(key)));
    if (reply.coverage)
      fallback.coverage = {
        complete: reply.coverage.complete,
        skippedCount: reply.coverage.skippedCount ?? reply.coverage.skipped?.length,
        ...Object.fromEntries(
          Object.entries(reply.coverage).filter(
            ([key, value]) =>
              key !== "complete" &&
              key !== "skippedCount" &&
              (typeof value === "number" || typeof value === "boolean"),
          ),
        ),
      };
    encoded = encode(fallback);
  }
  return encoded;
}

export function printJson(value, args) {
  // Every command that runs is public now: guidance names grouped paths.
  value = publicGuidance(value);
  if (!value.error && ["check", "init", "changes", "view", "export", "token", "tokens", "token-export"].includes(args[0]) && !args.includes("--help"))
    value = { cliVersion: cli.version, ...(args.includes("--json") ? { contractRevision: contractRevision() } : {}), ...value };
  if (!keepsIds(args)) value = withoutIds(value);
  const measuredOutput = ["help", "view", "export", "check"].includes(args[0]);
  const inline = args.includes("--stdout") || args.includes("--base64");
  const encode = (reply) =>
    JSON.stringify(reply, (_key, child) =>
      child instanceof Map
        ? Object.fromEntries(
            [...child.entries()].sort(([left], [right]) =>
              compareText(String(left), String(right)),
            ),
          )
        : child,
    );
  let json = encode(value);
  // Reserve room for the self-reported byte count on the primary AI surface.
  const limitBytes = OUTPUT_LIMIT_BYTES - (measuredOutput ? 64 : 0);
  if (!inline && Buffer.byteLength(json) + 1 > limitBytes) {
    // A large individual node, warning, or diagnostic must not defeat the
    // default budget. Preserve confirmations and recovery, never cut JSON text.
    const resultFile = saveResult(`${JSON.stringify(JSON.parse(json), null, 2)}\n`);
    // The readable part (outline, spec or wireframe) also as plain text,
    // so it can be searched without parsing the JSON.
    const text = value.text ?? value.outline ?? value.wireframe;
    if (typeof text === "string") resultFile.text = saveResult(text, "txt");
    json = brief(value, resultFile, json, limitBytes, encode);
  }
  if (measuredOutput) {
    const measured = JSON.parse(json);
    measured.outputBytes = 0;
    for (let index = 0; index < 3; index++) {
      json = encode(measured);
      measured.outputBytes = Buffer.byteLength(json) + 1;
    }
    json = encode(measured);
  }
  process.stdout.write(`${json}\n`);
}

// The nearest existing parent must be a directory. Follow a directory alias
// here, then check the physical destination against the source packages.
function guardOutputDirectory(path) {
  try {
    let parent = path;
    while (!lstatSync(parent, { throwIfNoEntry: false }) && parent !== dirname(parent))
      parent = dirname(parent);
    if (statSync(parent, { throwIfNoEntry: false })?.isDirectory()) return;
  } catch (error) {
    if (!["ELOOP", "ENOTDIR"].includes(error.code)) throw error;
  }
  throw new SmallPenError("invalid_output_directory", "Choose a directory for these output files.", { path });
}

function outputFile(path) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink > 1))
    throw new SmallPenError("invalid_output_file", "Choose a regular output file without links, or a new filename.", { path });
  // Atomic rename alone would replace a read-only file. Check every
  // sibling before comparing sizes or writing any part of the batch.
  if (file) accessSync(path, constants.R_OK | constants.W_OK);
  return file;
}

// Check the entire bundle before its first write, including directory aliases.
export function guardOutputs(workspace, files, code = "output_inside_package") {
  try {
    return checkOutputPaths(workspace, files, code);
  } catch (error) {
    checkOutputError(error, files[0]);
    if (error.code !== "ENAMETOOLONG") throw error;
    throw new SmallPenError("invalid_output_path",
      "A generated output path is too long. Shorten the theme option name or the --output path.", { file: error.path });
  }
}

function checkOutputPaths(workspace, files, code) {
  const sources = new Map();
  for (const { locator } of packageOwners(workspace)) {
    if (locator && isAbsolute(locator)) sources.set(realDestination(locator), true);
  }
  const directories = new Set();
  const destinations = new Set();
  for (const file of files) {
    const path = resolve(file);
    const directory = dirname(path);
    if (!directories.has(directory)) {
      guardOutputDirectory(directory);
      directories.add(directory);
    }
    const target = realDestination(path);
    guardDraft(target);
    const packagePath = outputPackageRoot(target, sources);
    if (packagePath)
      throw new SmallPenError(code, "This path is reserved for SmallPen source files or assets. Choose a different output directory.", { file, packagePath });
    outputFile(path);
    if (destinations.has(target))
      throw new SmallPenError("duplicate_output", "Each output needs a separate file.", { path });
    destinations.add(target);
  }
  return destinations;
}

// A paged view writes individual PNGs inside the same batch. Lock once for
// all siblings and compare their bytes only after previous writers finish.
const publishing = new AsyncLocalStorage();
export async function publishOutputs(workspace, files, work, kind, jsonOutputs) {
  const code = kind === "token" ? "token_output_inside_package" : undefined;
  guardOutputs(workspace, files, code);
  if (!files.length) return work();
  const directory = dirname(resolve(files[0]));
  if (!files.every(file => dirname(resolve(file)) === directory))
    throw new SmallPenError("invalid_output_directory", "Output files in a batch must share a directory.");
  if (directory === artifactDirectory() || publishing.getStore() === directory) return work();
  return withOutputDirectoryLock(directory, async () => {
    const destinations = guardOutputs(workspace, files, code);
    await guardDeliveryFiles(destinations, kind, jsonOutputs, directory);
    return publishing.run(directory, work);
  });
}

// A later failure must not hide earlier files in a multi-file export.
export async function writeOutput(path, value, options) {
  const file = resolve(path);
  const existing = outputFile(file);
  if (existing && await sameOutput(file, value, existing.size)) return file;
  const output = await trackedWrite(() => writeAtomic(path, value, existing ? { ...options, preserveMode: true } : options));
  written.push(output);
  return output;
}

export async function writeAtomic(path, value, { preserveMode = false } = {}) {
  const output = resolve(path);
  const parent = dirname(output);
  const artifacts = artifactDirectory();
  await mkdir(parent, {
    recursive: true,
    ...(parent === artifacts ? { mode: 0o700 } : {}),
  });
  if (parent === artifacts) {
    const directory = await lstat(parent);
    if (
      !directory.isDirectory() ||
      (process.getuid &&
        (directory.uid !== process.getuid() || (directory.mode & 0o077) !== 0))
    ) {
      throw new SmallPenError(
        "invalid_artifact_directory",
        "Temporary artifact directory must be an owned private directory",
      );
    }
  }
  let previousMode;
  if (preserveMode) {
    try {
      const existing = await lstat(output);
      if (existing.isFile()) previousMode = existing.mode & 0o777;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  // Managed artifacts keep their recognizable prefix for expiry. Retained
  // filenames may already use all the space allowed by the file system.
  const suffix = `.smallpen-${process.pid}-${randomUUID()}.tmp`;
  const temporary = output.startsWith(artifacts + sep) ? output + suffix : join(parent, suffix);
  try {
    const mode = preserveMode && previousMode === undefined ? 0o666 : 0o600;
    await writeFile(temporary, value, { flag: "wx", mode });
    if (previousMode !== undefined) await chmod(temporary, previousMode);
    await rename(temporary, output);
    return output;
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// Progress for a person at a terminal: one line rewritten in place. An
// agent reading the output gets the result only.
export function terminalProgress(verb) {
  if (!process.stderr.isTTY) return () => {};
  return (event) => {
    if ((event.event === "target" || event.event === "page") && event.target)
      process.stderr.write(`\r\x1b[2K${verb} ${event.completed + 1}/${event.total} ${event.target}`);
    else if (event.event === "finished") process.stderr.write("\r\x1b[2K");
  };
}

import { createHash, randomUUID } from "node:crypto";
import { lstat, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { gzip, gunzip } from "node:zlib";
import { SmallPenError } from "@smallpen/core";
import {
  editIdentity, gateDirectory, prepareAcceptedWrite, prepareGateWrite, readAccepted, readGateRecord,
  sharedAcceptedRevision, sharedRollbackDirectory, withOutputDirectoryLock, writeGateRecord,
} from "@smallpen/local-package";
import { buildRevision } from "../daemon-build.cjs";
import { flag, option, options } from "./args.mjs";

// Keep the previous on-disk guard spelling for readers of existing history.
// Only issue v2 commands: older clients cannot verify file identities and
// reject the second slash before they can run a rollback.
const ROLLBACK_ID = /^(revert[:/]|revert\/v2\/)?([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/;
const rollbackKey = id => ROLLBACK_ID.exec(id)?.[2];
const issuedRollback = id => id ? "revert/v2/" + rollbackKey(id) : undefined;
const revision = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const validGuard = guard => guard === undefined || (revision(guard?.contentRevision) &&
  (guard.acceptedRevision === undefined || revision(guard.acceptedRevision)) &&
  (guard.editKey === undefined || revision(guard.editKey)) &&
  (guard.revertId === undefined || (typeof guard.revertId === "string" && Boolean(rollbackKey(guard.revertId)))));
const validObservation = record => revision(record?.observedRevision) && revision(record.acceptedRevision) &&
  typeof record.acceptedAt === "string" && Number.isFinite(Date.parse(record.acceptedAt));

// Validate the fields that protect edits before treating a receipt as a hit
// or creating a new one. Earlier builds had no operationSignature or renderKey.
function validChecks(record) {
  if (!Array.isArray(record?.receipts) || !validGuard(record.guard) || !validGuard(record.bareRevert) ||
      (record.interruptedRevert !== undefined && record.interruptedRevert !== true)) return false;
  if (record.spentReverts !== undefined &&
      (!record.spentReverts || typeof record.spentReverts !== "object" || Array.isArray(record.spentReverts) ||
      !Object.entries(record.spentReverts).every(([key, hash]) => /^[0-9a-f]{2}$/.test(key) && revision(hash)))) return false;
  const ids = new Set();
  for (const receipt of record.receipts) {
    if (typeof receipt?.requestId !== "string" || !receipt.requestId || ids.has(receipt.requestId) ||
        (receipt.revert !== undefined && typeof receipt.revert !== "boolean")) return false;
    ids.add(receipt.requestId);
    if (receipt.interrupted === true) continue;
    if (!revision(receipt.signature) || !revision(receipt.contentRevision) ||
        (receipt.operationSignature !== undefined && !revision(receipt.operationSignature)) ||
        (receipt.revertId !== undefined && (typeof receipt.revertId !== "string" || !rollbackKey(receipt.revertId))) ||
        (receipt.acceptedRevision !== undefined && !revision(receipt.acceptedRevision))) return false;
    for (const files of [receipt.originalResult?.changedFiles, receipt.originalResult?.revertedFiles, receipt.originalResult?.unmatchedFiles])
      if (files !== undefined && (!Array.isArray(files) || !files.every(file => typeof file === "string"))) return false;
  }
  return true;
}

// These files live beside the rollback baseline, never in a design package.
// Store only version information and bounded receipts, never the design bytes.
async function readRecord(path, validate) {
  try {
    const bytes = await readGateRecord(path);
    if (!bytes) return undefined;
    const record = JSON.parse(bytes.toString("utf8"));
    if (validate && !validate(record)) throw new Error("Invalid check record");
    return record;
  } catch (error) {
    throw new SmallPenError("check_cache_unavailable",
      `Cannot verify ${basename(path)}. Inspect the history cache or select a clean SMALLPEN_HISTORY_CACHE_DIR and check without --revert.`,
      { reason: error.message });
  }
}

async function saveRecord(path, value) {
  await writeGateRecord(path, JSON.stringify(value));
}

// A view can come from a newer save in a different history cache. A later
// error must not silently roll back past that version. An App save replaces
// acceptedAt, so an observation about an older baseline cannot block it.
export async function observeRevision(root, revision) {
  try {
    const accepted = await readAccepted(root);
    if (!accepted) return;
    const path = join(await gateDirectory(root), "observed.json");
    const previous = await readRecord(path, validObservation);
    const sameBaseline = previous?.acceptedAt === accepted.acceptedAt && previous.acceptedRevision === accepted.revision;
    if (accepted.revision === revision) {
      // An older read may finish last. Only a passing check under the package
      // lock can clear the observation, and only for the files just read.
      if (!sameBaseline || previous.observedRevision === revision) return;
      return {
        code: "baseline_confirmation_required",
        message: "These files match the accepted version again. A previous read saw a different version. Run check successfully before editing again.",
        acceptedRevision: accepted.revision,
        observedRevision: previous.observedRevision,
        argv: ["check", root, "--if-content", revision, "--json"],
      };
    }
    if (!sameBaseline || previous.observedRevision !== revision)
      await saveRecord(path, { acceptedAt: accepted.acceptedAt, acceptedRevision: accepted.revision, observedRevision: revision });
  } catch (error) {
    return { code: "check_cache_unavailable", message: "Could not record the observed revision. " + error.message };
  }
}

// Match only package-relative paths. Never resolve parent segments against
// the caller's working directory or turn an absolute path into a selector.
function invalidRollbackFile(file) {
  return new SmallPenError("invalid_revert_file",
    "Use --file with a package-relative file from gate.rejected, such as pages/Home.html. Use forward slashes and omit directories and parent segments.",
    { field: "file", received: file });
}

function rollbackFile(file) {
  const parts = file.split("/");
  const path = parts.filter(part => part && part !== ".").join("/");
  if (file.startsWith("/") || file.includes("\\") || /^[a-z]:/i.test(path) ||
      !parts.at(-1).trim() || parts.at(-1) === "." || parts.includes("..")) {
    throw invalidRollbackFile(file);
  }
  return path;
}

// A directory can be present in the accepted version even when the edit
// removed its last file. A misspelled ordinary filename remains a miss.
export async function rollbackFiles(root, args, files, accepted) {
  const requested = options(args, "--file");
  if (!requested.length) return [];
  const directories = new Set();
  for (const entries of [accepted?.text, accepted?.assets]) {
    for (const path of entries?.keys() ?? []) {
      for (let at = path.indexOf("/"); at !== -1; at = path.indexOf("/", at + 1))
        directories.add(path.slice(0, at));
    }
  }
  const only = new Set();
  for (const file of requested) {
    const path = rollbackFile(file);
    if (directories.has(path)) throw invalidRollbackFile(file);
    if (!files.has(path) && !only.has(path)) {
      try {
        if ((await lstat(join(root, path))).isDirectory()) throw invalidRollbackFile(file);
      } catch (error) {
        if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG"].includes(error.code)) throw error;
      }
    }
    only.add(path);
  }
  return [...only].sort();
}

// Use the same separators as findVariants. Bare values depend on the set's
// domains. Preserve their spelling, as well as incomplete or repeated axes.
function variantSignature(text) {
  const parts = text.trim().split(/[,;]\s*|\s+(?=[^=:\s]+\s*[=:])/);
  if (parts.length < 2) return text;
  const named = new Map();
  for (const part of parts) {
    const pair = part.split(/[=:]/);
    if (pair.length !== 2) return text;
    const axis = pair[0].trim().toLowerCase();
    const value = pair[1].trim();
    if (!axis || !value || named.has(axis)) return text;
    named.set(axis, value);
  }
  return [...named].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0);
}

// Option order and output presentation do not change the identity of a write.
function requestSignature(args, { legacy = false, rawVariant = false } = {}) {
  const fields = [];
  const files = new Set();
  for (let index = 2; index < args.length; index++) {
    const name = args[index];
    if (["--json", "--stdout", "--full"].includes(name)) continue;
    if (name === "--request-id" || (!legacy && ["--limit", "--offset", "--target-timeout"].includes(name))) {
      index++;
      continue;
    }
    const value = args[index + 1];
    if (!legacy && name === "--file" && value !== undefined) {
      files.add(rollbackFile(args[++index]));
      continue;
    }
    if (!legacy && !rawVariant && name === "--variant" && value !== undefined) {
      fields.push([name, variantSignature(args[++index])]);
      continue;
    }
    fields.push([name, value === undefined || value.startsWith("--") ? true : args[++index]]);
  }
  for (const file of files) fields.push(["--file", file]);
  return createHash("sha256").update(JSON.stringify(fields.sort())).digest("hex");
}

export function staleContent(expectedContent, contentRevision, requestId, revert = true) {
  return new SmallPenError("stale_content",
    revert ? "The package contents changed. Inspect the edits and run check without --revert before deciding what to restore."
      : requestId ? "The files changed. Inspect the new edits and use a new --request-id for a new check."
        : "The files changed. Inspect the new edits before checking this version.",
    { expectedContent, contentRevision, requestId });
}

const sha256 = text => createHash("sha256").update(text).digest("hex");
const checksum = ids => sha256(JSON.stringify(ids));

function evictedRollback(prior) {
  const first = prior?.receipts.length >= 64 && prior.receipts[0];
  if (first && !ROLLBACK_ID.exec(first.requestId)?.[1] &&
      (first.revert || first.interrupted || first.originalResult?.revertedFileCount || first.originalResult?.unmatchedFileCount))
    return first.requestId;
}

// The local check record pins the contents of each spent-ID shard. A crash
// can leave one extra entry on disk, but only for the still-present oldest
// receipt, since we publish the shard before dropping that receipt.
async function spentRollbacks(directory, id, prior) {
  const digest = sha256(id);
  const key = digest.slice(0, 2);
  const file = join(directory, key + ".json");
  const ids = await readRecord(file, value => Array.isArray(value) && new Set(value).size === value.length &&
    value.every(item => revision(item) && item.startsWith(key))) ?? [];
  const expected = prior?.spentReverts?.[key];
  if (expected && checksum(ids) !== expected) {
    const pending = evictedRollback(prior);
    if (!pending || ids.at(-1) !== sha256(pending) || checksum(ids.slice(0, -1)) !== expected)
      throw new SmallPenError("check_cache_unavailable",
        "A spent rollback ID record is missing or inconsistent. Inspect the history cache before retrying.", { file });
  }
  return { key, file, ids, digest };
}

async function rememberSpent({ file, ids, digest }) {
  if (ids.includes(digest)) return ids;
  const next = [...ids, digest];
  await saveRecord(file, next);
  return next;
}

async function appendReceipt(session, entry) {
  const { prior, eviction } = session;
  if (eviction && !session.reserved) {
    const ids = await rememberSpent(eviction);
    session.spentReverts = { ...prior.spentReverts, [eviction.key]: checksum(ids) };
  }
  return [...prior.receipts.slice(-63), entry];
}

// Called under the same lock as the write, before any files are accepted.
export async function beginCheck(root, args, accepted, contentRevision, result) {
  const directory = await gateDirectory(root);
  const path = join(directory, "checks.json");
  const prior = await readRecord(path, validChecks) ?? { receipts: [] };
  const requestId = option(args, "--request-id");
  const rollback = ROLLBACK_ID.exec(requestId);
  if (requestId !== undefined && !rollback && !/^[A-Za-z0-9_.:-]{1,128}$/.test(requestId))
    throw new SmallPenError("invalid_request_id", "Use 1 to 128 letters, digits, dots, underscores, colons or hyphens for --request-id.", { field: "requestId" });
  const operationSignature = requestId ? requestSignature(args) : undefined;
  const signature = requestId ? requestSignature(args, { legacy: true }) : undefined;
  const receipt = requestId && prior.receipts.find(item => item.requestId === requestId);
  if (receipt?.interrupted || (prior.interruptedRevert && flag(args, "--revert")))
    throw new SmallPenError("stale_revert",
      "A previous rollback stopped before recording the outcome. Inspect the files and run check without --revert for a fresh decision.",
      { requestId, contentRevision, acceptedRevision: accepted?.revision ?? null });
  // Preserve the old signature for cross-version retries. Only an exact
  // match can teach us a legacy paged request's operation signature.
  const oldVariant = receipt?.operationSignature && receipt.operationSignature !== operationSignature &&
    flag(args, "--variant") && receipt.operationSignature === requestSignature(args, { rawVariant: true });
  if (receipt && !oldVariant && (receipt.operationSignature ?? receipt.signature) !== operationSignature && receipt.signature !== signature) {
    if (rollback && flag(args, "--revert"))
      throw new SmallPenError("request_conflict",
        "This rollback ID was used with different arguments. Run check without --revert and review the new gate.revert.argv before adding --file. Keep the issued ID.",
        { requestId, nextOperations: [{ operation: "smallpen.check", argv: ["check", root, "--json"] }] });
    const hint = !receipt.operationSignature || flag(args, "--variant")
      ? " For older receipts, retry the original arguments once before changing pages, timeout or variant order." : "";
    throw new SmallPenError("request_conflict", "This request ID already identifies a different check. Use a new ID for a new operation." + hint, { requestId });
  }
  const expectedRevision = receipt ? receipt.acceptedRevision : option(args, "--if-revision");
  const expectedContent = receipt ? receipt.contentRevision : option(args, "--if-content");
  const observedPath = join(directory, "observed.json");
  const peer = accepted && await sharedAcceptedRevision(root);
  const stale = Boolean(peer && peer !== accepted.revision);
  const seen = await readRecord(observedPath, validObservation);
  const sameBaseline = seen && accepted && seen.acceptedAt === accepted.acceptedAt && seen.acceptedRevision === accepted.revision;
  const observedRevision = stale ? peer : sameBaseline ? seen.observedRevision : undefined;
  const details = { acceptedRevision: accepted?.revision ?? null, observedRevision, contentRevision, requestId };
  if ((receipt || expectedRevision !== undefined) && expectedRevision !== accepted?.revision) {
    let hint;
    if (flag(args, "--revert")) hint = "Run check without --revert and review the new gate.revert.argv.";
    else if (receipt) hint = "Inspect the current version and use a new --request-id for a new check.";
    else if (!accepted) hint = "This cache has no accepted revision. Inspect the files, omit --if-revision and use --if-content with the reviewed contentRevision.";
    else if (stale) hint = "Another cache accepted a different version. Inspect observedRevision and use the cache that accepted it.";
    else hint = "Review the changes first. --if-revision guards error.details.acceptedRevision. Use --if-content to pin the files you reviewed with view (current hash in error.details.contentRevision).";
    throw new SmallPenError("stale_revision", "The local rollback baseline differs from the requested revision. " + hint,
      { ...details, expectedRevision, currentRevision: details.acceptedRevision });
  }
  if (expectedContent !== undefined && expectedContent !== contentRevision)
    throw staleContent(expectedContent, contentRevision, requestId, flag(args, "--revert"));
  // A revision and a content hash identify bytes, not a particular edit.
  // The receipt is bounded. Once it expires, a generated request can run
  // only if this cache still has the matching pending rejection.
  const revert = flag(args, "--revert");
  const generated = rollback && (rollback[1] || (revert && expectedRevision !== undefined && expectedContent !== undefined));
  const local = join(directory, "spent-reverts");
  let sharedRollback;
  if (revert && requestId && !generated && !receipt) {
    const { ids, digest } = await spentRollbacks(local, requestId, prior);
    sharedRollback = await spentRollbacks(await sharedRollbackDirectory(root), requestId);
    if (ids.includes(digest) || sharedRollback.ids.includes(digest))
      throw new SmallPenError("stale_revert",
        "This rollback ID was already used in this or another local history cache. Run check without --revert and review the new gate.revert.argv.",
        details);
  }
  if (generated && !receipt && (!revert || rollbackKey(prior.guard?.revertId) !== rollback[2] ||
      prior.guard.acceptedRevision !== expectedRevision || prior.guard.contentRevision !== expectedContent))
    throw new SmallPenError("stale_revert",
      "This rollback is not pending in this history cache. Run check without --revert and review the new gate.revert.argv." +
        (rollback[1] ? "" : " Bare UUIDs are reserved for earlier rollback commands."),
      details);
  if (observedRevision && observedRevision !== accepted.revision &&
      (!result.ok || (stale && (expectedRevision !== undefined || revert))))
    throw new SmallPenError("stale_baseline",
      "A newer save or observed version differs from this rollback baseline. Use the history cache that accepted that version, or fix the files and run a passing check.",
      { ...details, errors: result.errors, warnings: result.warnings, issues: result.issues });
  // A bare --revert remains usable directly after an edit. Once a rejection
  // has been inspected or reverted, bind retries to that exact file set.
  const guard = !requestId && prior.bareRevert?.acceptedRevision === accepted?.revision
    ? prior.bareRevert : prior.guard;
  if (revert && !receipt && expectedContent === undefined &&
      guard && guard.acceptedRevision === accepted?.revision && guard.contentRevision !== contentRevision)
    throw staleContent(guard.contentRevision, contentRevision, requestId);
  const storedKey = receipt?.renderKey;
  const renderKey = requestId && flag(args, "--render")
    ? (typeof storedKey === "string" && rollbackKey(storedKey) === storedKey ? storedKey : randomUUID()) : undefined;
  // A copied render nonce cannot redirect a retry to another operation.
  const renderIdentity = renderKey && checksum([requestId, operationSignature, renderKey]);
  // Validate an eviction before an ordinary check can advance the baseline.
  const oldest = requestId && !receipt && evictedRollback(prior);
  const eviction = oldest ? await spentRollbacks(local, oldest, prior) : undefined;
  return { path, prior, requestId, signature, operationSignature, receipt, renderKey, renderIdentity, sharedRollback, eviction, revert,
    spentReverts: prior.spentReverts, refreshBaseline: stale, observedPath: seen && observedPath,
    previousRevision: receipt ? receipt.previousRevision : accepted?.revision };
}

// Different local history caches can issue independent authorizations for
// the same rejected edit. The package lock serializes checks of this shared
// marker with its rotation immediately before the first source write.
export async function identifyRejection(session, root, rejected, contentRevision) {
  if (!rejected?.length) return;
  const marker = join(await sharedRollbackDirectory(root), "generation.json");
  const generation = await readRecord(marker, revision);
  const paths = rejected.map(entry => entry.path).sort();
  const identities = await Promise.all(paths.map(path => editIdentity(root, path)));
  const editKey = checksum([generation, identities]);
  const { guard } = session.prior;
  if (session.revert && !session.receipt && !session.reserved && guard?.revertId &&
      guard.contentRevision === contentRevision && guard.editKey !== editKey)
    throw new SmallPenError("stale_revert",
      "This rollback no longer identifies the inspected edit. Run check without --revert and review the new gate.revert.argv.",
      { requestId: session.requestId, contentRevision, acceptedRevision: guard.acceptedRevision });
  session.generationPath = marker;
  session.editKey = editKey;
  session.identities = new Map(identities.map(identity => [identity[0], identity]));
}

// A check can record a receipt, rotate a spent ID, and accept a subset of
// the files together. Check all required writes before changing any of them.
export async function prepareCheckWrite(session, root, { accept, rejected, revert }) {
  const { prior, requestId, receipt, path, observedPath, eviction, sharedRollback } = session;
  if (receipt) return;
  const guardChanges = rejected ? !prior.guard?.revertId || prior.guard.editKey !== session.editKey : prior.guard?.revertId;
  const rollbackChanges = revert && (rejected || accept || !prior.bareRevert);
  if (requestId || rollbackChanges || prior.interruptedRevert || guardChanges || (accept && (prior.guard || prior.bareRevert)))
    await prepareGateWrite(path);
  for (const shard of [eviction, sharedRollback])
    if (shard && !shard.ids.includes(shard.digest)) await prepareGateWrite(shard.file);
  if (observedPath && (!rejected || revert)) await prepareGateWrite(observedPath);
  if (accept) await prepareAcceptedWrite(root, accept);
}

// Consume the pending authorization after all target checks and before the
// first source write. If the worker stops, a later edit with identical bytes
// must never authorize the old command again, even on a different CLI build.
export async function reserveRollback(session, { restoring = false } = {}) {
  const { path, requestId, prior } = session;
  if (restoring) await prepareGateWrite(session.generationPath);
  try {
    const receipts = requestId
      ? await appendReceipt(session, { requestId, interrupted: true })
      : prior.receipts;
    await saveRecord(path, { receipts, interruptedRevert: true, spentReverts: session.spentReverts });
    if (session.sharedRollback) await rememberSpent(session.sharedRollback);
    if (restoring) await saveRecord(session.generationPath, sha256(randomUUID()));
    session.reserved = true;
  } catch (error) {
    throw new SmallPenError("check_cache_unavailable",
      "Cannot reserve the rollback receipt. No files were restored. Check history cache permissions before retrying.",
      { requestId, reason: error.message });
  }
}

export async function finishCheck(session, { acceptedRevision, contentRevision, rejected, revert, originalResult }) {
  const { path, prior, requestId, signature, operationSignature, renderKey, receipt, previousRevision } = session;
  if (session.observedPath && acceptedRevision === contentRevision && !receipt) await rm(session.observedPath, { force: true });
  const last = prior.guard;
  const same = last?.acceptedRevision === acceptedRevision && last?.contentRevision === contentRevision;
  const pending = same && last.editKey === session.editKey && rollbackKey(last.revertId);
  // A replay reports the earlier outcome. It cannot replace a newer guard,
  // authorize a rollback again, or clear the record of an interrupted write.
  // Two edits may have identical bytes. Only the receipt issued for the
  // current rejection can repeat its authorization, even after a new check.
  if (receipt && rejected && (!pending || rollbackKey(receipt.revertId) !== pending))
    throw new SmallPenError("stale_revert",
      "This rejection is no longer pending. Run a fresh check without --revert and review the new gate.revert.argv.",
      { requestId, acceptedRevision, contentRevision, replayed: true, originalResult: receipt.originalResult });
  if (receipt && receipt.operationSignature === operationSignature && receipt.renderKey === renderKey)
    return rejected ? issuedRollback(last.revertId) : undefined;
  const revertId = rejected ? "revert/" + (pending && pending !== rollbackKey(requestId) ? pending : randomUUID()) : undefined;
  // Reading the restored bytes again does not retire the guard. A new
  // request records a fresh decision together with its own receipt.
  const guard = rejected || revert ? { acceptedRevision, contentRevision, revertId, editKey: rejected ? session.editKey : undefined }
    : !requestId && same && !last.revertId ? last : undefined;
  // Inspecting a peer's rejection does not authorize a delayed bare retry.
  const bareRevert = revert && !requestId ? { acceptedRevision, contentRevision }
    : prior.bareRevert?.acceptedRevision === acceptedRevision ? prior.bareRevert : undefined;
  try {
    let receipts = prior.receipts;
    if (receipt)
      receipts = receipts.map(item => item === receipt ? { ...item, operationSignature, renderKey } : item);
    else if (requestId)
      receipts = await appendReceipt(session, { requestId, signature, operationSignature, previousRevision,
        acceptedRevision, contentRevision, originalResult, renderKey, revertId, ...(revert ? { revert } : {}) });
    const next = receipt ? { ...prior, receipts } : { receipts, guard, bareRevert, spentReverts: session.spentReverts };
    if (session.reserved || JSON.stringify(next) !== JSON.stringify(prior))
      await saveRecord(path, next);
  } catch (error) {
    // A verified legacy replay only updates optional signature metadata.
    // The original confirmation remains valid in a read-only cache.
    if (receipt && error.code === "check_cache_unavailable") return rejected ? issuedRollback(last.revertId) : undefined;
    throw new SmallPenError("check_cache_unavailable",
      "Cannot save the check receipt. Inspect the package before retrying.",
      { requestId, acceptedRevision, contentRevision, reason: error.message });
  }
  return issuedRollback(receipt && rejected ? last.revertId : revertId);
}

export function renderComplete(report) {
  return report?.status === "valid" && report.coverage?.complete === true;
}

const cacheBytes = 256 * 1024;
const maxReportBytes = 8 * 1024 * 1024;
const compress = promisify(gzip), decompress = promisify(gunzip);

// Large reports repeat the same fields and labels across issues. Compress
// once on write, then expand only the requested entry under a separate cap.
async function reportEntry(key, render) {
  const json = JSON.stringify(render);
  const size = Buffer.byteLength(json);
  if (size > maxReportBytes) return undefined;
  const entry = size < 16 * 1024 ? { key, render }
    : { key, gzip: (await compress(json, { level: 1 })).toString("base64") };
  return { ...entry, checksum: checksum(entry) };
}

async function cachedReport(entries, key) {
  const candidate = entries.find(item => item.key === key);
  if (!candidate) return undefined;
  try {
    // Even valid JSON or gzip can belong to a different target. Bind the
    // stored bytes to their key before trusting a positive or empty report.
    const { checksum: expected, ...entry } = candidate;
    if (checksum(entry) !== expected) return undefined;
    const render = entry.gzip === undefined ? entry.render
      : JSON.parse(await decompress(Buffer.from(entry.gzip, "base64"), { maxOutputLength: maxReportBytes }));
    if (renderComplete(render) && Array.isArray(render.issues) && !render.reportPath) return render;
  } catch {
    // A missing or damaged render cache must never prevent a fresh check.
  }
}

// Keep recent complete reports under one shared byte budget. Alternating
// pages should not evict each other or cause cache writes on a hit.
function recentReports(latest, previous) {
  const entries = [];
  let size = 2; // JSON array brackets
  for (const entry of [latest, ...previous]) {
    size += Buffer.byteLength(JSON.stringify(entry)) + (entries.length ? 1 : 0);
    if (size > cacheBytes || entries.length === 64) break;
    entries.push(entry);
  }
  return entries;
}

// The receipt key changes when an ID is evicted, even for identical bytes.
let build;
export async function renderWithReceipt(root, renderKey, inputs, draw) {
  if (!renderKey) return { render: await draw() };
  const directory = await gateDirectory(root);
  const file = join(directory, "last-render.json");
  const key = createHash("sha256").update(JSON.stringify([
    renderKey, inputs, build ??= buildRevision(), process.env.SMALLPEN_FONT_CACHE_DIR,
  ])).digest("hex");
  const readReports = async () => {
    const data = await readRecord(file).catch(() => undefined);
    return (Array.isArray(data) ? data : [data]).filter(entry => revision(entry?.key) &&
      (typeof entry.gzip === "string" || renderComplete(entry.render)));
  };
  const previous = await cachedReport(await readReports(), key);
  if (previous) return { render: previous, renderReplayed: true };
  // This lock never holds up a design save. Concurrent retries wait for the
  // first render, then read its result without starting another worker.
  return withOutputDirectoryLock(directory, async () => {
    const entries = await readReports();
    const ready = await cachedReport(entries, key);
    if (ready) return { render: ready, renderReplayed: true };
    const render = await draw();
    const result = { render, renderReplayed: false };
    if (!renderComplete(render)) return result;
    if (render.reportPath) return { ...result, renderCacheNote:
      "External reports are not cached. Read reportPath to avoid rendering again." };
    try {
      const entry = await reportEntry(key, render);
      const reports = entry && recentReports(entry, entries.filter(item => item.key !== key));
      if (!reports?.length) return { ...result, renderCacheNote:
        "This report exceeds the cache limit. Further pages will render again. Use --full to request all issues at once." };
      await saveRecord(file, reports);
    } catch {
      return { ...result, renderCacheNote: "Could not save the rendering report. A retry will render again." };
    }
    return result;
  });
}

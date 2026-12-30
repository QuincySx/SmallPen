// INPUT:  a package's files on disk and its last accepted version
// OUTPUT: which changed files check accepts, which it rejects, and the
//         rollback of the rejected ones
// POS:    the gate between an agent's direct file edits and the package.
//
// Agents edit the HTML files directly, possibly many at once. Every version
// that passes check (or that the App saved) is the "accepted" version. When a
// later check finds errors, the changed files that keep the package valid are
// accepted and the files with errors are rejected; `check --revert` puts the
// rejected files back to their accepted content. The accepted version lives
// in the system cache beside the history, never in the project.
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, lstat, mkdir, open, rename, rm, unlink } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative, sep } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import { SmallPenError } from "@smallpen/core";
import { isWithinRoot, readRegularFile } from "./fs-utils.mjs";
import { isTextPath, packageCacheDirectory, packageRevision, readPackageFiles, validAssetFacts } from "./html-store.mjs";

// The files that make a package: its text and its assets. A README or notes
// beside them are not checked, accepted or reverted.
export function isPackagePath(path) {
  return isTextPath(path) || path.startsWith("assets/");
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function gateDirectory(packagePath) {
  return join(await packageCacheDirectory(packagePath, "accepted"), "gate");
}

async function writeAtomic(path, bytes, mode, beforePublish) {
  await mkdir(dirname(path), { recursive: true });
  const temporary = join(dirname(path), `.smallpen-${randomUUID()}.tmp`);
  const handle = await open(temporary, "wx", mode);
  try {
    try {
      await handle.writeFile(bytes);
      if (mode !== undefined) await handle.chmod(mode);
    } finally {
      await handle.close();
    }
    await beforePublish?.();
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// Different sessions can use different history caches for the same package.
// Share the last accepted hash and spent rollback ID digests under the
// user's temporary directory. No design content is shared between caches.
// The caller holds the package lock for both publishing and checking it.
async function revisionMarker(directory, create) {
  const owner = process.getuid?.() ?? sha256(userInfo().username).slice(0, 16);
  const folder = join(tmpdir(), `smallpen-accepted-${owner}`);
  if (create) await mkdir(folder, { recursive: true, mode: 0o700 });
  const info = await lstat(folder);
  if (!info.isDirectory() || (process.getuid && (info.uid !== owner || (info.mode & 0o077) !== 0)))
    throw new SmallPenError("invalid_gate_directory", "The shared revision directory must be private to the current user.");
  // The cache key hashes the canonical path and is independent of its parent.
  return join(folder, basename(dirname(directory)));
}

export async function sharedAcceptedRevision(packagePath) {
  try {
    const path = await revisionMarker(await gateDirectory(packagePath), false);
    const value = await readRegularFile(path, "utf8", { maxBytes: 64 });
    if (/^[a-f0-9]{64}$/.test(value)) return value;
    throw new Error("Invalid revision marker");
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw new SmallPenError("check_cache_unavailable", "Cannot verify the shared rollback revision.", { reason: error.message });
  }
}

export async function sharedRollbackDirectory(packagePath) {
  try {
    return (await revisionMarker(await gateDirectory(packagePath), true)) + ".reverts";
  } catch (error) {
    throw new SmallPenError("check_cache_unavailable", "Cannot verify rollback IDs across local history caches.", { reason: error.message });
  }
}

function cacheUnavailable(path, reason) {
  return new SmallPenError("check_cache_unavailable",
    `Cannot verify the rollback cache for ${path}. Inspect the history cache or set SMALLPEN_HISTORY_CACHE_DIR to a clean directory and run check without --revert.`,
    { path, reason });
}

// Never open a pipe, directory or symbolic link as a cache record. Check
// the opened descriptor as well in case another process changed the path.
export async function readGateRecord(path) {
  const info = await existingEntry(path);
  if (!info) return undefined;
  if (!info.isFile() || !(info.mode & 0o444)) throw cacheUnavailable(basename(path), "Expected a readable regular file");
  return readRegularFile(path);
}

// A rename alone could replace a read-only file. Check the existing entry
// and its parent before a change, and preserve its mode on replacement.
export async function prepareGateWrite(path) {
  try {
    await mkdir(dirname(path), { recursive: true });
    await access(dirname(path), constants.W_OK | constants.X_OK);
    const info = await existingEntry(path);
    if (!info) return 0o600;
    if (!info.isFile() || !(info.mode & 0o222) || !(info.mode & 0o444))
      throw new Error("Expected a readable, writable regular file");
    await access(path, constants.R_OK | constants.W_OK);
    return info.mode & 0o777;
  } catch (error) {
    throw new SmallPenError("check_cache_unavailable",
      `Cannot update ${basename(path)}. Check the history cache file and directory permissions before retrying.`,
      { path, reason: error.message });
  }
}

export async function writeGateRecord(path, bytes) {
  await writeAtomic(path, bytes, await prepareGateWrite(path));
}

async function cachedBlobExists(blob, path, size) {
  let info;
  try {
    info = await existingEntry(blob);
  } catch (error) {
    throw cacheUnavailable(path, error.message);
  }
  if (!info) return false;
  if (!info.isFile() || info.size !== size) throw cacheUnavailable(path, "Invalid cached asset file or length");
  return true;
}

export async function prepareAcceptedWrite(packagePath, files) {
  const directory = await gateDirectory(packagePath);
  await prepareGateWrite(join(directory, "accepted.gz"));
  let marker;
  try {
    marker = await revisionMarker(directory, true);
  } catch (error) {
    throw cacheUnavailable("shared revision", error.message);
  }
  await prepareGateWrite(marker);
  for (const [path, bytes] of files ?? []) {
    if (!path.startsWith("assets/")) continue;
    const target = join(directory, "blobs", sha256(bytes));
    if (!await cachedBlobExists(target, path, bytes.byteLength)) await prepareGateWrite(target);
  }
  return marker;
}

function acceptedEntries(entries, valid) {
  if (!Array.isArray(entries)) throw cacheUnavailable("accepted.gz", "Invalid file list");
  const result = new Map();
  for (const entry of entries) {
    if (!Array.isArray(entry) || entry.length !== 2) throw cacheUnavailable("accepted.gz", "Invalid file entry");
    const [path, value] = entry;
    if (typeof path !== "string" || result.has(path) || path.includes("\0") ||
        path.split("/").some(part => !part || part === "." || part === "..") || !valid(path, value))
      throw cacheUnavailable("accepted.gz", "Invalid or duplicate file entry");
    result.set(path, value);
  }
  return result;
}

// Validate the text and asset metadata together. Read the asset bytes only
// when a proposed or requested rollback actually needs them.
export async function readAccepted(packagePath) {
  let record;
  try {
    const path = join(await gateDirectory(packagePath), "accepted.gz");
    const bytes = await readGateRecord(path);
    if (!bytes) return undefined;
    record = JSON.parse(gunzipSync(bytes).toString("utf8"));
  } catch (error) {
    if (error instanceof SmallPenError) throw error;
    throw cacheUnavailable("accepted.gz", error.code ?? "Invalid baseline data");
  }
  if (typeof record?.acceptedAt !== "string" || !Number.isFinite(Date.parse(record.acceptedAt)))
    throw cacheUnavailable("accepted.gz", "Invalid acceptance time");
  const text = acceptedEntries(record.text, (path, value) => isTextPath(path) && typeof value === "string");
  const assets = acceptedEntries(record.assets, (path, facts) => path.startsWith("assets/") && validAssetFacts(facts));
  if (packageRevision(text, assets) !== record.revision)
    throw cacheUnavailable("accepted.gz", "The cached files do not match the recorded revision");
  return { revision: record.revision, acceptedAt: record.acceptedAt, text, assets };
}

async function readAcceptedBlob(packagePath, path, facts) {
  let bytes;
  try {
    const blob = join(await gateDirectory(packagePath), "blobs", facts.sha256);
    bytes = await readRegularFile(blob, undefined, { maxBytes: facts.byteLength });
  } catch (error) {
    throw cacheUnavailable(path, error.code ?? "Cannot read the cached asset");
  }
  if (bytes.byteLength !== facts.byteLength || sha256(bytes) !== facts.sha256)
    throw cacheUnavailable(path, "The cached asset does not match its recorded length and hash");
  return bytes;
}

// Records `files` (path -> bytes, package paths only) as the accepted version.
export async function writeAccepted(packagePath, files) {
  // An App save can reach this writer without a prior check. Never replace a
  // damaged baseline with a new one before the caller can inspect it.
  await readAccepted(packagePath);
  const directory = await gateDirectory(packagePath);
  const marker = await prepareAcceptedWrite(packagePath);
  const text = [];
  const assets = [];
  const keep = new Set();
  for (const [path, bytes] of [...files].sort(([left], [right]) => (left < right ? -1 : 1))) {
    if (!isPackagePath(path)) continue;
    if (isTextPath(path)) {
      text.push([path, Buffer.from(bytes).toString("utf8")]);
      continue;
    }
    const hash = sha256(bytes);
    assets.push([path, { sha256: hash, byteLength: bytes.byteLength }]);
    keep.add(hash);
    const blob = join(directory, "blobs", hash);
    if (!await cachedBlobExists(blob, path, bytes.byteLength)) await writeGateRecord(blob, bytes);
  }
  const revision = packageRevision(new Map(text), new Map(assets));
  await writeGateRecord(
    join(directory, "accepted.gz"),
    gzipSync(Buffer.from(JSON.stringify({ revision, acceptedAt: new Date().toISOString(), text, assets }))),
  );
  await writeGateRecord(marker, revision);
  // Blobs no accepted asset uses any more are dropped.
  try {
    const { readdir } = await import("node:fs/promises");
    for (const name of await readdir(join(directory, "blobs"))) {
      if (!keep.has(name)) await rm(join(directory, "blobs", name), { force: true });
    }
  } catch {
    // No blobs yet.
  }
  return revision;
}

// Package files that differ between the accepted version and `files`.
export function changedPaths(accepted, files) {
  const paths = new Set();
  const current = new Map([...files].filter(([path]) => isPackagePath(path)));
  for (const [path, bytes] of current) {
    if (isTextPath(path)) {
      if (accepted.text.get(path) !== Buffer.from(bytes).toString("utf8")) paths.add(path);
    } else if (accepted.assets.get(path)?.sha256 !== sha256(bytes)) {
      paths.add(path);
    }
  }
  for (const path of [...accepted.text.keys(), ...accepted.assets.keys()]) {
    if (!current.has(path)) paths.add(path);
  }
  return [...paths].sort();
}

// The accepted content of one path, or undefined when the path is new.
async function acceptedBytes(packagePath, accepted, path) {
  if (accepted.text.has(path)) return Buffer.from(accepted.text.get(path));
  const facts = accepted.assets.get(path);
  if (!facts) return undefined;
  return readAcceptedBlob(packagePath, path, facts);
}

// Files other files depend on come first when an error cannot be pinned on
// the file it is reported in.
const said = (issue) => `${issue.file}\0${issue.code}\0${issue.message}`;

// The errors of `before` that `after` no longer has (by what they say; lines
// move between versions), as a multiset.
function minus(before, after) {
  const left = new Map();
  for (const issue of after) left.set(said(issue), (left.get(said(issue)) ?? 0) + 1);
  return before.filter((issue) => {
    const count = left.get(said(issue)) ?? 0;
    if (count === 0) return true;
    left.set(said(issue), count - 1);
    return false;
  });
}

function sharedFirst(path) {
  if (path === "tokens.css") return 0;
  if (path === "index.html") return 1;
  if (path.startsWith("components/")) return 2;
  if (path.startsWith("assets/")) return 3;
  return 4;
}

// Finds which changed files can stay. Starting from every change, files the
// check reports errors in go back to their accepted content until the
// package passes. An error in a file that did not change (or in no file)
// comes from another change: shared files (tokens.css, index.html,
// components, assets) go back one at a time until it is gone.
// `check(files)` returns { issues } like checkPackageFiles.
export async function gateFiles(packagePath, accepted, files, check) {
  const changed = changedPaths(accepted, files);
  const candidate = new Map([...files].filter(([path]) => isPackagePath(path)));
  const rejected = new Map();
  const restore = async (map, path) => {
    const bytes = await acceptedBytes(packagePath, accepted, path);
    if (bytes === undefined) map.delete(path);
    else map.set(path, bytes);
  };
  const errorsOf = async (map) => (await check(map)).issues.filter((issue) => issue.severity === "error");
  let last = await check(candidate);
  let errors = last.issues.filter((issue) => issue.severity === "error");
  for (let round = 0; errors.length && round <= changed.length; round += 1) {
    // Probe the remaining edits against the same candidate. A diagnostic
    // can disappear from a page when the page goes back, or when a shared
    // Token/component it uses goes back. Prefer the upstream edit. If two
    // peers explain the same error, it cannot establish blame for either.
    const open = changed.filter((path) => !rejected.has(path));
    // For a large edit, test the named files and their likely dependencies
    // first. All other changes form one trial: if restoring that group
    // also clears an error, attribution of that error stays unresolved.
    const named = new Set(errors.map((issue) => issue.file));
    const probes = open.length <= 24 ? open : open
      .filter((path) => named.has(path) || sharedFirst(path) < 4 || !candidate.has(path))
      .sort((left, right) => Number(named.has(right)) - Number(named.has(left)) || sharedFirst(left) - sharedFirst(right))
      .slice(0, 24);
    const trials = new Map();
    const causes = new Map();
    for (const path of probes) {
      const reverted = new Map(candidate);
      await restore(reverted, path);
      const trial = await errorsOf(reverted);
      const gone = minus(errors, trial);
      if (!gone.length) continue;
      trials.set(path, { gone, remaining: trial.length });
      const rank = sharedFirst(path);
      for (const issue of gone) {
        const key = said(issue);
        const cause = causes.get(key);
        if (!cause || rank < cause.rank) causes.set(key, { rank, path });
        else if (rank === cause.rank && cause.path !== path) cause.path = undefined;
      }
    }
    if (probes.length < open.length && trials.size) {
      const reverted = new Map(candidate);
      for (const path of open) {
        if (!probes.includes(path)) await restore(reverted, path);
      }
      for (const issue of minus(errors, await errorsOf(reverted))) causes.delete(said(issue));
    }

    const blamed = [];
    let indirect;
    let fewest = errors.length;
    for (const [path, { gone, remaining }] of trials) {
      const attributable = gone.filter((issue) => causes.get(said(issue))?.path === path);
      if (attributable.some((issue) => issue.file === path)) blamed.push(path);
      else if (attributable.length && remaining < fewest) {
        indirect = path;
        fewest = remaining;
      }
    }
    if (!blamed.length && indirect) blamed.push(indirect);
    if (!blamed.length) break;
    for (const path of blamed) {
      const issues = trials.get(path).gone.map((issue) => issue.file === path ? issue : { ...issue, causedBy: path });
      rejected.set(path, issues);
      await restore(candidate, path);
    }
    last = await check(candidate);
    errors = last.issues.filter((issue) => issue.severity === "error");
  }
  const kind = (path) =>
    !accepted.text.has(path) && !accepted.assets.has(path)
      ? "added"
      : !files.has(path)
        ? "deleted"
        : "modified";
  const remaining = changed.filter((path) => !rejected.has(path));
  return {
    changed,
    rejected: [...rejected].map(([path, issues]) => ({ path, change: kind(path), issues })),
    ...(errors.length
      ? { accepted: [], unresolved: remaining }
      : { accepted: remaining, candidate, snapshot: last.snapshot, summary: last.summary }),
  };
}

async function existingEntry(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}

function notWritable(path, reverted) {
  return new SmallPenError("package_not_writable",
    `Cannot roll back ${path}. Check the file type and write permissions on the file and its directory.`, { path, reverted });
}

// Content hashes cannot distinguish a file from a later copy with the same
// bytes. For deletions, use the closest existing parent or blocking file.
// Permission changes alone should allow retrying after access is restored.
export async function editIdentity(root, path) {
  let target = join(root, path);
  if (!isWithinRoot(root, target)) throw notWritable(path, []);
  for (;;) {
    try {
      const info = await lstat(target, { bigint: true });
      return [path, target, String(info.dev), String(info.ino), String(info.birthtimeNs), String(info.mtimeNs)];
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes(error.code) || target === root || target === dirname(target)) throw error;
      target = dirname(target);
    }
  }
}

function changedTarget(path, reverted) {
  return new SmallPenError("stale_content",
    "A rollback target changed during check. Inspect the files before retrying.", { path, reverted });
}

async function verifyIdentity(root, path, expected, reverted) {
  const current = await editIdentity(root, path);
  if (expected && !expected.every((part, i) => part === current[i])) throw changedTarget(path, reverted);
  return current;
}

// A rename only needs a writable directory. Honor the file's own permissions
// as well, and check the nearest existing parent when a directory was deleted.
async function rollbackTarget(root, path, inspected, reverted) {
  const target = join(root, path);
  if (!isWithinRoot(root, target)) throw notWritable(path, reverted);
  let directory = root;
  for (const segment of relative(root, dirname(target)).split(sep).filter(Boolean)) {
    const next = join(directory, segment);
    const entry = await existingEntry(next);
    if (!entry) break;
    if (!entry.isDirectory()) throw notWritable(path, reverted);
    directory = next;
  }
  await access(directory, constants.W_OK | constants.X_OK);
  const info = await existingEntry(target);
  if (info) {
    if (!info.isFile() || !(info.mode & 0o222)) throw notWritable(path, reverted);
    await access(target, constants.W_OK);
  }
  if (inspected) {
    const expected = inspected.get(path);
    const matches = info ? expected !== undefined && (await readRegularFile(target)).equals(expected) : expected === undefined;
    if (!matches) throw changedTarget(path, reverted);
  }
  return info;
}

function rollbackFailure(error, path, reverted) {
  if (error instanceof SmallPenError) return error;
  if (["EACCES", "EPERM", "EROFS", "ENOTDIR", "EISDIR", "ENOTREGULAR"].includes(error.code))
    return notWritable(path, reverted);
  return new SmallPenError("revert_failed",
    `Could not roll back ${path}. Inspect the files before retrying.`, { path, reverted, reason: error.message });
}

// Caller holds the package write lock. Check every target before reserving
// the request, then recheck each file in case an outside editor changed it.
export async function revertFiles(packagePath, accepted, paths, inspected, beforeWrite, identities) {
  const reverted = [];
  const pending = [];
  for (const path of paths) {
    try {
      const info = await rollbackTarget(packagePath, path, inspected, reverted);
      const identity = await verifyIdentity(packagePath, path, identities?.get(path), reverted);
      pending.push({ path, identity: info && identity, bytes: await acceptedBytes(packagePath, accepted, path) });
    } catch (error) {
      throw rollbackFailure(error, path, reverted);
    }
  }
  if (pending.length) await beforeWrite?.();
  for (const { path, bytes, identity } of pending) {
    try {
      const target = join(packagePath, path);
      const info = await rollbackTarget(packagePath, path, inspected, reverted);
      const verify = async () => {
        if (identity) await verifyIdentity(packagePath, path, identity, reverted);
        // Restoring siblings and creating a temporary file can both change
        // a directory's timestamp. Only the target itself must stay absent.
        else if (await existingEntry(target)) throw changedTarget(path, reverted);
      };
      if (bytes === undefined) {
        if (info) {
          await verify();
          await unlink(target);
        }
        reverted.push({ path, action: "removed" });
      } else {
        await writeAtomic(target, bytes, info ? info.mode & 0o777 : undefined, verify);
        reverted.push({ path, action: "restored" });
      }
    } catch (error) {
      throw rollbackFailure(error, path, reverted);
    }
  }
  return reverted;
}

// Accepts the package as it is on disk (after an App save or init).
export async function acceptPackageFiles(packagePath) {
  return writeAccepted(packagePath, await readPackageFiles(packagePath));
}

// INPUT:  a .smallpen directory on disk
// OUTPUT: package snapshots, with text in memory and assets by reference
// POS:    Filesystem side of the HTML package format. Pages, components,
//         index.html and tokens.css are read whole (a few MB at most); fonts
//         and images are only stat-ed, identified through a stat-keyed
//         cache, and read when something renders them. A process cache keeps
//         the last decoded state, so an unchanged package is not read again.

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { constants, readFileSync } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";

import {
  decodePackageFiles,
  fail,
  formatIssues,
  loadPackageFromValues,
  packageIdFromIndex,
} from "@smallpen/core";

import { defaultHistoryCacheRoot, HISTORY_CACHE_IDLE_MS } from "./history-cache.mjs";
import { inspectRenderableFont } from "./font-convert.mjs";
import { readRegularFile } from "./fs-utils.mjs";
import { inspectMedia } from "./media-inspect.mjs";

const IGNORED_NAMES = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const MAX_FILES = 20000;
const MAX_TEXT_BYTES = 64 * 1024 * 1024;
const MAX_SNAPSHOTS = 200;

export function isTextPath(path) {
  return !path.startsWith("assets/") && /\.(?:html|css)$/i.test(path);
}

function sortedEntries(map) {
  return [...map].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
}

// Stats of every regular file: path -> { absolute, size, mtimeMs, ctimeMs, ino }.
export async function statPackageFiles(packagePath, directories) {
  const stats = new Map();
  const walk = async (directory, prefix) => {
    directories?.add(directory);
    const entries = await readdir(directory, { withFileTypes: true });
    await Promise.all(entries.map(async (entry) => {
      if (IGNORED_NAMES.has(entry.name)) return undefined;
      const absolute = join(directory, entry.name);
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        fail("invalid_entry_path", `Package files cannot be symlinks: ${relative}`, { entry: relative });
      }
      if (entry.isDirectory()) return walk(absolute, relative);
      // A FIFO, socket or device could block a read or stand for nothing a
      // package holds; it is refused before anything is read.
      if (!entry.isFile()) fail("invalid_entry_path", `Package files must be regular files: ${relative}`, { entry: relative });
      if (stats.size >= MAX_FILES) fail("package_too_large", `A package holds at most ${MAX_FILES} files`);
      const info = await lstat(absolute);
      stats.set(relative, { absolute, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino });
      return undefined;
    }));
  };
  await walk(packagePath, "");
  return new Map(sortedEntries(stats));
}

function statSignature(stats) {
  const hash = createHash("sha256");
  for (const [path, info] of stats) hash.update(`${path}\0${info.size}\0${info.mtimeMs}\0${info.ctimeMs}\0${info.ino}\n`);
  return hash.digest("hex");
}

// Text files read whole; used by tests and tools that want every byte.
export async function readPackageFiles(packagePath) {
  const stats = await statPackageFiles(packagePath);
  const files = new Map();
  await Promise.all([...stats].map(async ([path, info]) => {
    files.set(path, await readFile(info.absolute));
  }));
  return new Map(sortedEntries(files));
}

export function packageIdOf(files) {
  return packageIdFromIndex(files.get("index.html"));
}

// The revision hashes every text file and every asset's content hash, so
// any edit by the App, the CLI or an editor makes a new revision.
export function packageRevision(textFiles, assets) {
  const hash = createHash("sha256");
  const rows = new Map(textFiles);
  for (const [path, facts] of assets ?? []) rows.set(path, `sha256:${facts.sha256}`);
  for (const [path, value] of sortedEntries(rows)) {
    hash.update(path);
    hash.update("\0");
    hash.update(typeof value === "string" ? Buffer.from(value) : value);
    hash.update("\0");
  }
  return hash.digest("hex");
}

// Kept for callers that hold every byte in one map.
export function filesRevision(files) {
  const text = new Map();
  const assets = new Map();
  for (const [path, bytes] of files) {
    if (isTextPath(path)) text.set(path, bytes);
    else if (path.startsWith("assets/")) assets.set(path, { sha256: createHash("sha256").update(bytes).digest("hex") });
  }
  return packageRevision(text, assets);
}

export async function packageCacheDirectory(packagePath, packageId) {
  const path = await realpath(resolve(packagePath));
  const key = createHash("sha256").update(path).update("\0").update(packageId).digest("hex");
  return join(defaultHistoryCacheRoot(), key);
}

async function cacheFileInfo(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile()) throw new Error(`Expected a regular cache file: ${path}`);
    return info;
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeCacheFile(path, bytes) {
  await mkdir(join(path, ".."), { recursive: true });
  const prior = await cacheFileInfo(path);
  if (prior) {
    // A rename alone would replace even a read-only file.
    if (!(prior.mode & 0o444) || !(prior.mode & 0o222)) throw new Error(`Cache is not writable: ${path}`);
    await access(path, constants.R_OK | constants.W_OK);
  }
  const temporary = `${path}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(temporary, bytes, { flag: "wx", mode: prior ? prior.mode & 0o777 : 0o600 });
    await rename(temporary, path);
  } catch (error) {
    if (error.code !== "EEXIST") await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

async function readGzipJson(path, info) {
  try {
    info ??= await cacheFileInfo(path);
    if (!info || Date.now() - info.mtimeMs > HISTORY_CACHE_IDLE_MS) return undefined;
    return JSON.parse(gunzipSync(await readRegularFile(path)).toString("utf8"));
  } catch {
    return undefined;
  }
}

// identity key -> id, remembered from the last write so that ids survive
// a package being written and read again.
export async function readIdentity(packagePath, packageId) {
  if (!packageId) return undefined;
  const rows = await readGzipJson(join(await packageCacheDirectory(packagePath, packageId), "identity.gz"));
  if (!Array.isArray(rows) || !rows.every(row => Array.isArray(row) && row.length === 2 &&
    typeof row[0] === "string" && typeof row[1] === "string")) return undefined;
  const ids = new Map(rows);
  return ids.size === rows.length ? ids : undefined;
}

export async function writeIdentity(packagePath, packageId, identity) {
  if (!packageId || !identity) return;
  const path = join(await packageCacheDirectory(packagePath, packageId), "identity.gz");
  await writeCacheFile(path, gzipSync(Buffer.from(JSON.stringify([...identity]))));
}

// --- Assets ---------------------------------------------------------------

function inspectMediaBytes(bytes) {
  try {
    const info = inspectMedia(bytes);
    return { mimeType: info.mimeType, width: info.width, height: info.height };
  } catch {
    return undefined;
  }
}

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|svg)$/i;
const FONT_PATH = /^assets\/fonts\/.+\.(?:ttf|otf|woff)$/i;
const FONT_MIME = { ttf: "font/ttf", otf: "font/otf", woff: "font/woff" };

export function validAssetFacts(facts) {
  return typeof facts?.sha256 === "string" && /^[a-f0-9]{64}$/.test(facts.sha256) &&
    Number.isSafeInteger(facts.byteLength) && facts.byteLength >= 0;
}

// Keep the first two columns compatible with older Map readers. Recompute
// legacy or damaged rows from the file instead of trusting a plausible hash.
function assetChecksum(path, facts) {
  return createHash("sha256").update(JSON.stringify([path, facts])).digest("hex");
}

async function readAssetMemo(path) {
  const rows = path && await readGzipJson(path);
  if (!Array.isArray(rows) || rows.length > MAX_FILES) return new Map();
  return new Map(rows.filter(row => Array.isArray(row) && row.length === 3 &&
    typeof row[0] === "string" && validAssetFacts(row[1]) && row[2] === assetChecksum(row[0], row[1])));
}

// Asset facts (hash, size, image type and size) by path. A fact is reused
// while the file's stat is unchanged; otherwise the file is read once.
async function assetFacts(packagePath, packageId, stats, memo) {
  const cachePath = packageId ? join(await packageCacheDirectory(packagePath, packageId), "assets.gz") : undefined;
  const stored = memo ?? await readAssetMemo(cachePath);
  const facts = new Map();
  let changed = false;
  await Promise.all([...stats].map(async ([path, info]) => {
    // Only assets/ holds package assets; other files (notes, a README) are
    // not part of the package and never enter its revision or exports.
    if (isTextPath(path) || !path.startsWith("assets/")) return;
    const known = stored.get(path);
    const fontFresh = !FONT_PATH.test(path) || known?.fontChecked === true;
    if (validAssetFacts(known) && fontFresh && known.size === info.size && known.byteLength === info.size &&
        known.mtimeMs === info.mtimeMs && known.ctimeMs === info.ctimeMs && known.ino === info.ino) {
      facts.set(path, known);
      return;
    }
    const bytes = await readFile(info.absolute);
    const entry = {
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      ino: info.ino,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      byteLength: bytes.byteLength,
    };
    if (IMAGE_PATH.test(path)) Object.assign(entry, inspectMediaBytes(bytes) ?? {});
    if (FONT_PATH.test(path)) {
      entry.fontChecked = true;
      const fontError = inspectRenderableFont(bytes, FONT_MIME[path.split(".").at(-1).toLowerCase()]);
      if (fontError) entry.fontError = fontError;
    }
    facts.set(path, entry);
    changed = true;
  }));
  if (changed && cachePath) {
    try {
      const rows = sortedEntries(facts).map(([path, entry]) => [path, entry, assetChecksum(path, entry)]);
      await writeCacheFile(cachePath, gzipSync(Buffer.from(JSON.stringify(rows))));
    } catch {
      // A missing fact cache only costs a re-read next time.
    }
  }
  return facts;
}

// Blob bytes load from their file on first use and stay in memory after.
export class LazyBlobMap extends Map {
  #paths = new Map();

  constructor(paths = new Map(), loaded = []) {
    super();
    for (const [key, path] of paths) this.#paths.set(key, path);
    for (const [key, value] of loaded) super.set(key, value);
  }

  has(key) {
    return super.has(key) || this.#paths.has(key);
  }

  get(key) {
    if (super.has(key)) return super.get(key);
    const path = this.#paths.get(key);
    if (path === undefined) return undefined;
    const bytes = new Uint8Array(readFileSync(path));
    super.set(key, bytes);
    return bytes;
  }

  set(key, value) {
    return super.set(key, value);
  }

  delete(key) {
    this.#paths.delete(key);
    return super.delete(key);
  }

  get size() {
    return new Set([...super.keys(), ...this.#paths.keys()]).size;
  }

  *keys() {
    yield* new Set([...super.keys(), ...this.#paths.keys()]);
  }

  *entries() {
    for (const key of this.keys()) yield [key, this.get(key)];
  }

  *values() {
    for (const key of this.keys()) yield this.get(key);
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  forEach(callback, thisArg) {
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
  }

  // A copy that shares the paths and the bytes loaded so far.
  clone() {
    const copy = new LazyBlobMap(this.#paths, super.entries());
    return copy;
  }

  pathOf(key) {
    return this.#paths.get(key);
  }
}

// --- Snapshots ----------------------------------------------------------

const processCache = new Map();

// The error carries the first problem's code, so a package with one problem
// fails with that problem; details list them all.
function reportIssues(errors, packagePath) {
  fail(
    errors[0]?.code ?? "invalid_package_files",
    `The package has ${errors.length} problem${errors.length === 1 ? "" : "s"}; run smallpen check for all of them:\n${formatIssues(errors.slice(0, 5))}`,
    {
      issues: errors.slice(0, 100),
      errorCount: errors.length,
      packagePath,
      nextOperations: [{ argv: ["check", packagePath, "--json"], operation: "smallpen.check", when: "after-fixing-the-files" }],
    },
  );
}

// Decodes text files plus asset facts into a snapshot. Content problems fail
// with every located issue attached; `smallpen check` prints them all.
export async function decodeSnapshot(packagePath, textFiles, assets, options = {}) {
  const packageId = packageIdOf(textFiles);
  const identity = options.identity ?? await readIdentity(packagePath, packageId);
  const absolute = options.assetPaths ?? new Map();
  const decoded = await decodePackageFiles(textFiles, { identity, assets, inspectMedia: inspectMediaBytes });
  const errors = decoded.issues.filter((issue) => issue.severity === "error");
  if (errors.length) reportIssues(errors, packagePath);
  const blobs = new LazyBlobMap(
    [...decoded.blobPaths].map(([key, path]) => [key, absolute.get(path) ?? join(packagePath, path)]),
    options.loadedBlobs ?? [],
  );
  const revision = options.revision ?? packageRevision(textFiles, assets);
  const state = {
    values: decoded.values,
    blobs,
    revision,
    warnings: decoded.issues.filter((issue) => issue.severity !== "error"),
  };
  return { state, snapshot: await snapshotOfState(packagePath, state, textFiles, assets) };
}

async function snapshotOfState(packagePath, state, textFiles, assets) {
  const snapshot = await loadPackageFromValues(packagePath, state.values, {
    revision: state.revision,
    blobs: state.blobs.clone(),
  });
  Object.defineProperty(snapshot, "files", { value: textFiles, enumerable: false });
  Object.defineProperty(snapshot, "assets", { value: assets, enumerable: false });
  Object.defineProperty(snapshot, "warnings", { value: state.warnings, enumerable: false });
  return snapshot;
}

// --- Drafts ---------------------------------------------------------------

// A draft is a page kept outside the package for review (view, export or
// check with --draft). Keep overlays local to the current read, including
// nested async calls. Standalone consumers can still install a process overlay.
const draftOverlays = new AsyncLocalStorage({ defaultValue: new Map() });

export async function withDraftScope(read) {
  const overlays = new Map();
  try {
    return await draftOverlays.run(overlays, read);
  } finally {
    // A worker or timer created by this read can outlive the request.
    overlays.clear();
  }
}

export async function overlayDraft(locator, draft) {
  const key = await realpath(resolve(locator));
  draftOverlays.getStore().set(key, { path: draft.path, bytes: Buffer.from(draft.bytes) });
  return key;
}

export function draftOverlay(packagePath) {
  return draftOverlays.getStore().get(packagePath);
}

function cloneCachedSnapshot(cached) {
  const base = cached.snapshot;
  const copy = {
    ...base,
    entries: structuredClone(base.entries),
    manifest: structuredClone(base.manifest),
    blobs: cached.state.blobs.clone(),
  };
  Object.defineProperty(copy, "files", { value: cached.textFiles, enumerable: false });
  Object.defineProperty(copy, "assets", { value: cached.assets, enumerable: false });
  Object.defineProperty(copy, "warnings", { value: cached.state.warnings, enumerable: false });
  return copy;
}

// Opens a package. Unchanged files (same stats) reuse the decoded state
// from memory; only changed packages are read and decoded again.
export async function openSnapshot(packagePath, options = {}) {
  const draft = draftOverlay(packagePath);
  const directories = options.onScan ? new Set() : undefined;
  const stats = await statPackageFiles(packagePath, directories);
  options.onScan?.(stats, directories);
  const signature = statSignature(stats);
  // The same daemon can serve callers with distinct persisted identity maps.
  const historyRoot = defaultHistoryCacheRoot();
  const prior = !options.identity && !draft && processCache.get(packagePath);
  let cached = prior;
  if (prior && prior.historyRoot !== historyRoot) {
    // If tracking becomes unavailable, an open App still needs its current
    // IDs to save. A new or different usable cache gets its own identity map.
    const usable = await stat(historyRoot).then(info => info.isDirectory(), error => error.code === "ENOENT");
    if (usable) cached = undefined;
  }
  if (cached && cached.signature === signature) {
    cached.snapshot ??= await snapshotOfState(packagePath, cached.state, cached.textFiles, cached.assets);
    return cloneCachedSnapshot(cached);
  }
  const textFiles = new Map();
  let textBytes = 0;
  await Promise.all([...stats].filter(([path]) => isTextPath(path)).map(async ([path, info]) => {
    textBytes += info.size;
    if (textBytes > MAX_TEXT_BYTES) fail("package_too_large", "Pages, components and tokens hold at most 64 MiB of text");
    textFiles.set(path, await readFile(info.absolute));
  }));
  if (draft) textFiles.set(draft.path, draft.bytes);
  const sortedText = new Map(sortedEntries(textFiles));
  const packageId = packageIdOf(sortedText);
  const assets = await assetFacts(packagePath, packageId, stats, cached?.assetMemo);
  const assetPaths = new Map([...stats].map(([path, info]) => [path, info.absolute]));
  const { state, snapshot } = await decodeSnapshot(packagePath, sortedText, assets, { identity: options.identity, assetPaths });
  if (!options.identity && !draft) {
    const entry = { signature, historyRoot, state, snapshot, textFiles: sortedText, assets, assetMemo: assets };
    processCache.set(packagePath, entry);
    return cloneCachedSnapshot(entry);
  }
  return snapshot;
}

// After a commit the writer already holds the new state: put it in the
// process cache under the files' new stats, so the next read is free.
export async function rememberCommittedState(packagePath, state, textFiles, assets) {
  const stats = await statPackageFiles(packagePath);
  processCache.set(packagePath, { signature: statSignature(stats), historyRoot: defaultHistoryCacheRoot(), state, textFiles, assets, assetMemo: assets });
}

export function forgetPackage(packagePath) {
  processCache.delete(packagePath);
}

// --- Revision snapshots -------------------------------------------------

// The revision of files a caller read whole (smallpen check), remembered
// like any other read so `changes --since` can start from it.
export async function rememberPackageFiles(packagePath, files) {
  const text = new Map();
  const assets = new Map();
  for (const [path, bytes] of files) {
    if (isTextPath(path)) text.set(path, bytes);
    else if (path.startsWith("assets/")) {
      assets.set(path, {
        sha256: createHash("sha256").update(bytes).digest("hex"),
        byteLength: bytes.byteLength,
        ...(IMAGE_PATH.test(path) ? inspectMediaBytes(bytes) ?? {} : {}),
      });
    }
  }
  const revision = packageRevision(new Map(sortedEntries(text)), assets);
  try {
    await rememberRevision(packagePath, packageIdOf(text), revision, text, assets);
  } catch (error) {
    process.emitWarning(`Revision cache unavailable: ${error.message}`, { code: "SMALLPEN_HISTORY_CACHE_UNAVAILABLE" });
  }
  return revision;
}

// Repeated daemon reads share one text map. Revalidate a snapshot if it
// changes on disk, or if the caller switches history directories.
const verifiedRevisions = new WeakMap();

// `changes --since` compares the files of a revision a caller saw with the
// current ones. Text files are stored; assets by content hash.
export async function rememberRevision(packagePath, packageId, revision, textFiles, assets = new Map()) {
  if (!packageId) return;
  const directory = join(await packageCacheDirectory(packagePath, packageId), "revisions");
  const target = join(directory, `${revision}.gz`);
  const info = await cacheFileInfo(target);
  if (info && Date.now() - info.mtimeMs <= HISTORY_CACHE_IDLE_MS) {
    const signature = `${target}\0${info.ino}\0${info.size}\0${info.ctimeMs}\0${info.mtimeMs}`;
    if (verifiedRevisions.get(textFiles) === signature) return;
    if (revisionFiles(await readGzipJson(target, info), packageId, revision)) {
      verifiedRevisions.set(textFiles, signature);
      return;
    }
  }
  const record = [];
  for (const [path, bytes] of textFiles) record.push([path, Buffer.from(bytes).toString("utf8")]);
  for (const [path, facts] of assets) record.push([path, { ...facts }]);
  await writeCacheFile(target, gzipSync(Buffer.from(JSON.stringify(record))));
  await pruneRevisions(directory);
}

async function pruneRevisions(directory) {
  let names;
  try {
    names = (await readdir(directory)).filter((name) => name.endsWith(".gz"));
  } catch {
    return;
  }
  if (names.length <= MAX_SNAPSHOTS) return;
  const dated = await Promise.all(names.map(async (name) => [name, (await stat(join(directory, name))).mtimeMs]));
  dated.sort((left, right) => left[1] - right[1]);
  await Promise.all(dated.slice(0, dated.length - MAX_SNAPSHOTS).map(([name]) => rm(join(directory, name), { force: true })));
}

function revisionFiles(rows, packageId, revision) {
  if (!Array.isArray(rows) || rows.length > MAX_FILES) return undefined;
  const textFiles = new Map();
  const assets = new Map();
  for (const entry of rows) {
    if (!Array.isArray(entry) || entry.length !== 2) return undefined;
    const [path, value] = entry;
    if (typeof path !== "string" || path.includes("\0") || path.split("/").some(part => !part || part === "." || part === "..") ||
        textFiles.has(path) || assets.has(path)) return undefined;
    if (isTextPath(path) && typeof value === "string") textFiles.set(path, Buffer.from(value));
    else if (path.startsWith("assets/") && validAssetFacts(value)) assets.set(path, value);
    else return undefined;
  }
  if (packageIdOf(textFiles) !== packageId || packageRevision(textFiles, assets) !== revision) return undefined;
  return { textFiles, assets };
}

// Verify the entire recorded revision before using it as a diff baseline.
// Keep the metadata of removed assets so an old page can still be decoded.
export async function openRevisionSnapshot(current, revision) {
  const packageId = current.manifest.packageId;
  if (!packageId || !/^[0-9a-f]{64}$/.test(revision)) return undefined;
  const directory = join(await packageCacheDirectory(current.locator, packageId), "revisions");
  const rows = await readGzipJson(join(directory, `${revision}.gz`));
  const files = revisionFiles(rows, packageId, revision);
  if (!files) return undefined;
  const { textFiles, assets } = files;
  const byHash = new Map([...(current.assets ?? [])].map(([path, facts]) => [facts.sha256, path]));
  const assetPaths = new Map();
  for (const [path, facts] of assets) {
    const now = byHash.get(facts.sha256);
    if (now) assetPaths.set(path, join(current.locator, now));
  }
  const { snapshot } = await decodeSnapshot(current.locator, textFiles, assets, { revision, assetPaths });
  // The decoder validates descriptors without reading bytes. Never let its
  // lazy loader resolve a historical hash to a different file at that path.
  for (const facts of assets.values())
    if (!byHash.has(facts.sha256)) snapshot.blobs.delete(`blobs/${facts.sha256}`);
  return snapshot;
}

// Kept for tools that hold every file in memory (tests, conversions).
export async function snapshotFromFiles(packagePath, files, options = {}) {
  const text = new Map();
  const loaded = [];
  const assets = new Map();
  for (const [path, bytes] of files) {
    if (isTextPath(path)) text.set(path, bytes);
    else if (path.startsWith("assets/")) {
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const facts = { sha256, byteLength: bytes.byteLength, ...(IMAGE_PATH.test(path) ? inspectMediaBytes(bytes) ?? {} : {}) };
      assets.set(path, facts);
      loaded.push([`blobs/${sha256}`, new Uint8Array(bytes)]);
    }
  }
  const { snapshot } = await decodeSnapshot(packagePath, new Map(sortedEntries(text)), assets, { ...options, loadedBlobs: loaded });
  return snapshot;
}

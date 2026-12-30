// Inspect existing files before a batch writes its first output.
import { isUtf8 } from "node:buffer";
import { constants } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CSS_TOKEN_NAME_PATTERN, SmallPenError, tokenTypeOfName, tokenValueMatchesType } from "@smallpen/core";
import { readRegularFile } from "@smallpen/local-package";
import { outputEntryName, realDestination } from "../result-files.mjs";

const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/i.test(value);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

// Token JSON has no format header. Check every key and value, including
// exports that group names under the CSS prefix. Only the HTML reader's
// value forms can appear here (e.g. colors are hex strings).
function tokenEntry(name, value, group) {
  const info = CSS_TOKEN_NAME_PATTERN.test(name) && tokenTypeOfName(name);
  if (!info || (group && info.prefix !== group + "-")) return false;
  if (info.type === "color" && typeof value !== "string") return false;
  if (info.type === "font-weight" && !Number.isFinite(value)) return false;
  if (info.type === "shadow") {
    const layers = Array.isArray(value) ? value : [value];
    return layers.length > 0 && layers.every(layer => object(layer) &&
      [layer.offsetX, layer.offsetY, layer.blur, layer.spread].every(Number.isFinite) &&
      typeof layer.color === "string" && tokenValueMatchesType(layer.color, "color"));
  }
  return tokenValueMatchesType(value, info.type);
}

function deliveryKind(doc) {
  if (!object(doc)) return { kind: "json" };
  if (doc.format === "smallpen-html-review" && doc.formatVersion === 1 && doc.entrypoint === "index.html" &&
      digest(doc.revision) && Array.isArray(doc.pages) && doc.pages.length) {
    const files = Array.isArray(doc.files) ? doc.files.filter(f => digest(f?.sha256)).map(f => f.path) : [];
    return { kind: "review", files: new Set(files), versions: doc.pages.length };
  }
  if (digest(doc.snapshotId) && digest(doc.renderHash) && digest(doc.revision) && Array.isArray(doc.nodes))
    return { kind: "evidence", snapshotId: doc.snapshotId, renderHash: doc.renderHash, revision: doc.revision };
  const keys = Object.keys(doc);
  if (!keys.length) return { kind: "empty" };
  if (keys.every(name => tokenEntry(name, doc[name])) || keys.every(group => {
    if (!object(doc[group])) return false;
    const names = Object.keys(doc[group]);
    return names.length > 0 && names.every(name => tokenEntry(group + "-" + name, doc[group][name], group));
  })) return { kind: "token" };
  return { kind: "json" };
}

const readFlags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
async function sample(file, offset = 0) {
  const buffer = Buffer.alloc(65536);
  const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
  return buffer.toString("utf8", 0, bytesRead);
}

// A large generated document can contain an entire design tree. Inspect
// just the stable fields at the edges of the CLI's serialized output.
async function largeDeliveryKind(path, size) {
  const file = await open(path, readFlags);
  try {
    if (!(await file.stat()).isFile()) return;
    const first = await sample(file);
    if (/^\s*\{\s*"coverage"\s*:\s*\{/.test(first)) {
      const versions = /"versionCount"\s*:\s*(\d+)/.exec(first);
      if (versions && /"entrypoint"\s*:\s*"index\.html"/.test(first))
        return { kind: "review", versions: Number(versions[1]) };
      const last = await sample(file, size - 65536);
      const snapshotId = /"snapshotId"\s*:\s*"([a-f0-9]{64})"\s*,\s*"viewport"/i.exec(last)?.[1];
      if (snapshotId) {
        // Canonical evidence places the two other identifiers before the
        // semantic tree. They need not fit in either end of a large file.
        const edges = first + "\n" + last;
        const renderHash = /^  "renderHash": "([a-f0-9]{64})"/m.exec(edges)?.[1];
        const revision = /^  "revision": "([a-f0-9]{64})"/m.exec(edges)?.[1];
        return { kind: "evidence", snapshotId, renderHash, revision, size };
      }
    }
    // One matching key cannot establish that every entry is a Token.
    return { kind: "oversized", size };
  } finally {
    await file.close();
  }
}

// The offline viewer embeds the manifest. Losing the sidecar does not
// stop the viewer from loading its images and styles.
async function hasReviewIndex(directory) {
  const path = join(directory, "index.html");
  let file;
  try {
    if (!(await lstat(path)).isFile()) return false;
    file = await open(path, readFlags);
    if (!(await file.stat()).isFile()) return false;
    const head = await sample(file);
    return head.includes('<script id="review-data" type="application/json">') &&
      head.includes('"format":"smallpen-html-review"');
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw new SmallPenError("output_not_accessible",
      "Cannot verify an existing review. Check permissions or choose a different --output directory.",
      { path, reason: error.code });
  } finally {
    await file?.close();
  }
}

// Only the review root and its pages directory contain managed files.
// Check under the output lock, once per manifest, before the first write.
export async function guardDeliveryFiles(paths, kind, jsonOutputs, requestedDirectory) {
  const documents = new Map();
  const inspect = async path => {
    if (!documents.has(path)) documents.set(path, await readOutputJson(path, true));
    return documents.get(path);
  };
  const conflict = (path, existing) => {
    throw new SmallPenError("output_artifact_conflict",
      "This output would replace an existing " + existing + ". Choose a different --output name or directory.",
      { path, existing });
  };
  for (const path of paths) {
    const directory = dirname(path);
    const name = outputEntryName(directory, basename(path));
    const page = /^(\d{4,})\.(?:png|(?:spec|wireframe)\.txt|evidence\.json)$/.exec(name);
    const roots = new Set();
    if (page) {
      // A review may link pages to a renamed sibling or another volume.
      // Check both the requested parent and the resolved destination.
      for (const root of new Set([dirname(directory), dirname(requestedDirectory)])) {
        if (realDestination(join(root, "pages")) === directory) roots.add(root);
      }
    } else if (["manifest.json", "index.html", "review.js", "review.css"].includes(name)) {
      roots.add(directory);
    }
    for (const root of roots) {
      const review = await inspect(join(root, "manifest.json"));
      if (review?.kind !== "review" && await hasReviewIndex(root)) conflict(path, "HTML review");
      if (review?.kind === "review" && (name === "manifest.json" || name === "index.html" ||
          review.files?.has(page ? "pages/" + name : name) ||
          (review.versions && (!page || Number(page[1]) <= review.versions))))
        conflict(path, "HTML review");
    }
    if (!kind || !/\.json$/i.test(name)) continue;
    // The caller chose an image name or a directory, never the JSON
    // filename. For example, package.png must not replace package.json.
    const previous = await inspect(path);
    if (!previous || (previous.kind === kind && previous.size === undefined) || (kind === "token" && previous.kind === "empty")) continue;
    if (previous.size !== undefined && jsonOutputs) {
      // Sampled fields can warn about stale evidence but cannot authorize
      // overwriting a file. Only an exact retry needs no replacement.
      const expected = jsonOutputs.find(item => realDestination(item.file) === path)?.text;
      if (expected && await sameOutput(path, expected, previous.size)) continue;
    }
    const label = { evidence: "PNG evidence bundle", token: "Token export", review: "HTML review" };
    conflict(path, label[previous.kind] ?? "JSON file");
  }
}

// A sibling may belong to the user. Never follow a link or buffer an
// unbounded file while looking for an optional SmallPen receipt.
export async function readOutputJson(path, identify = false) {
  let contents;
  try {
    if (!(await lstat(path)).isFile()) {
      if (!identify) return;
      throw new SmallPenError("output_not_accessible",
        "Cannot verify a linked or nonregular file. Choose a different --output directory.", { path });
    }
    const bytes = await readRegularFile(path, undefined, { maxBytes: 64 * 1024 * 1024 });
    if (!isUtf8(bytes)) return identify ? { kind: "unverified" } : undefined;
    contents = bytes.toString("utf8");
  } catch (error) {
    if (error instanceof SmallPenError) throw error;
    if (identify && error.code === "EFILETOOBIG") return largeDeliveryKind(path, error.size);
    if (error.code === "ENOENT" || !identify) return;
    throw new SmallPenError("output_not_accessible",
      "Cannot verify an existing output. Check permissions or choose a different --output directory.",
      { path, reason: error.code });
  }
  let doc;
  try {
    doc = JSON.parse(contents.replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error instanceof SyntaxError) {
      // A partially saved JSON object or array may contain user data.
      if (identify && /^\s*[\[{]/.test(contents)) return { kind: "unverified" };
      return;
    }
    throw error;
  }
  return identify ? deliveryKind(doc) : doc;
}

// Keep the extra read buffer bounded even when a Token value expands
// through many aliases. Comparing decoded strings can hide invalid bytes.
export async function sameOutput(path, value, size) {
  if (size !== Buffer.byteLength(value)) return false;
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  if (size <= 1024 * 1024) return (await readFile(path)).equals(bytes);
  const file = await open(path, readFlags);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== size) return false;
    const buffer = Buffer.alloc(1024 * 1024);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await file.read(buffer, 0, Math.min(size - offset, buffer.length), offset);
      if (!bytesRead || !buffer.subarray(0, bytesRead).equals(bytes.subarray(offset, offset + bytesRead))) return false;
      offset += bytesRead;
    }
    return true;
  } finally {
    await file.close();
  }
}

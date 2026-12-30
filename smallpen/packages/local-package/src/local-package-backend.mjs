import { randomUUID } from "node:crypto";
import { resolve } from "node:path";

import {
  canonicalJSON,
  loadPackageFromValues,
  SmallPenError,
  SMALLPEN_RUNTIME_CAPABILITIES,
} from "@smallpen/core";

import {
  applyOperationBatch,
  deleteFontFamily as deletePackageFontFamily,
  deleteFontVariant as deletePackageFontVariant,
  importFontVariant as importPackageFontVariant,
  importMedia as importPackageMedia,
  openPackage,
  updateFontFamily as updatePackageFontFamily,
} from "./local-package.mjs";
import { PackageMonitor } from "./package-monitor.mjs";

const MAX_CHANGE_HISTORY = 200;
const DEFAULT_TOKEN_ENTRY = "tokens/tokens.json";

// Projects an in-memory default Token library into a Package that has none,
// so opening never writes. The first commit made against the projected
// revision persists the library together with the edit.
async function projectDefaultTokenLibrary(snapshot, library) {
  if (!library || snapshot.manifest.entries.tokens.length > 0) return snapshot;
  const manifest = structuredClone(snapshot.manifest);
  manifest.entries.tokens = [DEFAULT_TOKEN_ENTRY];
  const values = new Map([["manifest.json", manifest]]);
  for (const [entry, value] of Object.entries(snapshot.entries)) {
    values.set(entry, structuredClone(value));
  }
  values.set(DEFAULT_TOKEN_ENTRY, structuredClone(library));
  for (const [blob, bytes] of snapshot.blobs) values.set(blob, bytes);
  return loadPackageFromValues(snapshot.locator, values);
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameCanonical(left, right) {
  return canonicalJSON(left) === canonicalJSON(right);
}

function changedStableIds(before, after, result) {
  if (sameCanonical(before, after)) return;
  for (const candidate of [before, after]) {
    if (isRecord(candidate) && typeof candidate.id === "string") {
      result.add(candidate.id);
    }
  }
  if (Array.isArray(before) || Array.isArray(after)) {
    const left = Array.isArray(before) ? before : [];
    const right = Array.isArray(after) ? after : [];
    const keyed = [...left, ...right].every(
      (value) => isRecord(value) && typeof value.id === "string",
    );
    if (keyed) {
      const leftById = new Map(left.map((value) => [value.id, value]));
      const rightById = new Map(right.map((value) => [value.id, value]));
      for (const id of new Set([...leftById.keys(), ...rightById.keys()])) {
        changedStableIds(leftById.get(id), rightById.get(id), result);
      }
    } else {
      for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
        changedStableIds(left[index], right[index], result);
      }
    }
    return;
  }
  if (isRecord(before) || isRecord(after)) {
    const left = isRecord(before) ? before : {};
    const right = isRecord(after) ? after : {};
    for (const field of new Set([...Object.keys(left), ...Object.keys(right)])) {
      changedStableIds(left[field], right[field], result);
    }
  }
}

// What changed on disk, by file path, and which ids the change touches.
function externalChange(before, after) {
  const changedFiles = [];
  const affectedIds = new Set();
  if (!sameCanonical(before.manifest, after.manifest)) {
    changedStableIds(before.manifest, after.manifest, affectedIds);
  }
  const entries = new Set([
    ...Object.keys(before.entries),
    ...Object.keys(after.entries),
  ]);
  for (const entry of [...entries].sort()) {
    if (sameCanonical(before.entries[entry], after.entries[entry])) continue;
    changedStableIds(before.entries[entry], after.entries[entry], affectedIds);
  }
  const beforeText = before.files ?? new Map();
  const afterText = after.files ?? new Map();
  for (const path of new Set([...beforeText.keys(), ...afterText.keys()])) {
    const left = beforeText.get(path);
    const right = afterText.get(path);
    if (left === undefined || right === undefined || Buffer.compare(Buffer.from(left), Buffer.from(right)) !== 0) changedFiles.push(path);
  }
  const beforeAssets = before.assets ?? new Map();
  const afterAssets = after.assets ?? new Map();
  for (const path of new Set([...beforeAssets.keys(), ...afterAssets.keys()])) {
    if (beforeAssets.get(path)?.sha256 !== afterAssets.get(path)?.sha256) changedFiles.push(path);
  }
  return {
    affectedIds: [...affectedIds].sort(),
    batchId: null,
    changedFiles: changedFiles.sort(),
    revision: after.revision,
    source: "external",
  };
}

function errorDescriptor(error) {
  return {
    code: error instanceof SmallPenError ? error.code : "invalid_external_state",
    details: error instanceof SmallPenError ? error.details : {},
    message: error instanceof Error ? error.message : String(error),
  };
}

export class LocalPackageBackend {
  #changeSequence = 0;
  #confirmedBatches = new Map();
  #commitQueue = Promise.resolve();
  #defaultTokenLibrary;
  #monitor;
  #fingerprint;
  #listeners = new Set();
  #packagePath;
  #projection;
  #redoStack = [];
  #undoStack = [];

  changes = [];
  snapshot;
  status = { readOnly: true, state: "closed" };

  // `defaultTokenLibrary`: when set, a Package without Token entries is
  // served with this library projected in memory (see
  // projectDefaultTokenLibrary); nothing is written until the first commit.
  constructor({ defaultTokenLibrary } = {}) {
    this.#defaultTokenLibrary = defaultTokenLibrary
      ? structuredClone(defaultTokenLibrary)
      : undefined;
  }

  capabilities() {
    return structuredClone(SMALLPEN_RUNTIME_CAPABILITIES);
  }

  async open(locator) {
    await this.close();
    this.#confirmedBatches.clear();
    this.#redoStack = [];
    this.#undoStack = [];
    this.#changeSequence = 0;
    this.changes = [];
    const { disk, stats, directories } = await this.#read(resolve(locator));
    this.#packagePath = disk.locator;
    this.snapshot = await this.#project(disk);
    this.#fingerprint = stats;
    this.#markReady();
    this.#monitor = new PackageMonitor(disk.locator, (paths) =>
      this.#enqueue(() => this.#performRefresh(paths)),
    );
    await this.#monitor.sync(directories);
    return this.snapshot;
  }

  // Use the scan that preceded the read. A second scan afterwards could
  // accidentally mark a newer, unseen external write as already consumed.
  async #read(locator) {
    let stats, directories;
    const disk = await openPackage(locator, {
      onScan(files, folders) {
        stats = files;
        directories = folders;
      },
    });
    return { disk, stats, directories };
  }

  async #project(disk) {
    const snapshot = await projectDefaultTokenLibrary(
      disk,
      this.#defaultTokenLibrary,
    );
    this.#projection =
      snapshot === disk
        ? undefined
        : { diskRevision: disk.revision };
    return snapshot;
  }

  // A batch prepared against the projected revision is rebased onto the
  // Package on disk with the projected default Token library prepended, so
  // the commit persists exactly the state the client edited.
  #diskBatch(batch) {
    if (!this.#projection || batch?.baseRevision !== this.snapshot?.revision) {
      return batch;
    }
    return {
      ...batch,
      baseRevision: this.#projection.diskRevision,
      operations: Array.isArray(batch.operations)
        ? [
            {
              entry: DEFAULT_TOKEN_ENTRY,
              library: structuredClone(this.#defaultTokenLibrary),
              type: "replace-token-library",
            },
            ...batch.operations,
          ]
        : batch.operations,
    };
  }

  commit(batch, options = {}) {
    return this.#commit(batch, options.historyMode ?? "normal");
  }

  async undo() {
    const batch = this.#undoStack.pop();
    if (!batch) {
      throw new SmallPenError("nothing_to_undo", "Local Package history has no Undo");
    }
    try {
      return await this.#commit(
        { ...batch, batchId: `undo_${randomUUID()}` },
        "undo",
      );
    } catch (error) {
      this.#undoStack.push(batch);
      throw error;
    }
  }

  async redo() {
    const batch = this.#redoStack.pop();
    if (!batch) {
      throw new SmallPenError("nothing_to_redo", "Local Package history has no Redo");
    }
    try {
      return await this.#commit(
        { ...batch, batchId: `redo_${randomUUID()}` },
        "redo",
      );
    } catch (error) {
      this.#redoStack.push(batch);
      throw error;
    }
  }

  async save() {
    const refreshed = await this.refresh();
    if (!refreshed) {
      throw new SmallPenError(
        "repair_required",
        "Save cannot validate the current external Package state",
        { status: this.status },
      );
    }
    return {
      revision: refreshed.revision,
      status: "saved",
    };
  }

  importMedia(media) {
    return this.#write(async (options) => {
      const imported = await importPackageMedia(this.#packagePath, media, options);
      return { result: imported.result, value: imported };
    });
  }

  importFontVariant(font) {
    return this.#write(async (options) => {
      const imported = await importPackageFontVariant(
        this.#packagePath,
        font,
        options,
      );
      return { result: imported.result, value: imported };
    });
  }

  updateFontFamily(fontId, family) {
    return this.#write(async (options) => ({
      result: await updatePackageFontFamily(
        this.#packagePath,
        fontId,
        family,
        options,
      ),
    }));
  }

  deleteFontFamily(fontId) {
    return this.#write(async (options) => ({
      result: await deletePackageFontFamily(this.#packagePath, fontId, options),
    }));
  }

  deleteFontVariant(fontVariantId) {
    return this.#write(async (options) => ({
      result: await deletePackageFontVariant(
        this.#packagePath,
        fontVariantId,
        options,
      ),
    }));
  }

  subscribe(listener) {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // A disk read must never publish an old snapshot over a completed commit.
  #enqueue(operation) {
    const pending = this.#commitQueue.then(operation);
    this.#commitQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  refresh() {
    return this.#enqueue(() => this.#performRefresh());
  }

  async #performRefresh(paths) {
    if (!this.#packagePath) return undefined;
    try {
      if (this.status.state === "ready" && await this.#monitor.unchanged(this.#fingerprint, paths)) {
        return this.snapshot;
      }
      const { disk, stats, directories } = await this.#read(this.#packagePath);
      const next = await this.#project(disk);
      this.#fingerprint = stats;
      await this.#monitor.sync(directories);
      const recovered = this.status.state === "repair";
      if (next.revision === this.snapshot?.revision) {
        this.#markReady();
        if (recovered) {
          this.#emit({ snapshot: next, type: "external-recovered" });
        }
        return next;
      }
      const before = this.snapshot;
      const change = externalChange(before, next);
      // Every local inverse batch targets a revision that no longer exists,
      // so Undo and Redo could only fail with stale_revision from here on.
      const historyCleared =
        this.#undoStack.length > 0 || this.#redoStack.length > 0;
      this.#redoStack = [];
      this.#undoStack = [];
      this.snapshot = next;
      this.#markReady();
      this.#recordChange(change);
      this.#emit({
        change,
        historyCleared,
        snapshot: next,
        type: "external-revision",
      });
      return next;
    } catch (error) {
      const alreadyRepair = this.status.state === "repair";
      this.status = {
        error: errorDescriptor(error),
        lastValidRevision: this.snapshot?.revision,
        readOnly: true,
        state: "repair",
      };
      // The last valid snapshot stays served read-only. The transition event is
      // emitted once per failure episode; re-emitting it on every poll would
      // keep waking clients that have already entered Repair.
      if (!alreadyRepair) {
        this.#emit({ error, snapshot: this.snapshot, status: this.status, type: "invalid-external-state" });
      }
      this.#fingerprint = undefined;
      this.#monitor.retry();
      return undefined;
    }
  }

  async close() {
    this.#monitor?.close();
    await this.#commitQueue;
    this.#monitor = undefined;
    this.#packagePath = undefined;
    this.#fingerprint = undefined;
    this.#projection = undefined;
    this.snapshot = undefined;
    this.status = { readOnly: true, state: "closed" };
    this.#confirmedBatches.clear();
    this.#redoStack = [];
    this.#undoStack = [];
  }

  #commit(batch, historyMode) {
    const execute = async () => {
      this.#assertWritable();
      try {
        const identity = canonicalJSON({
          baseRevision: batch.baseRevision,
          batchId: batch.batchId,
          operations: batch.operations,
        });
        const confirmed = this.#confirmedBatches.get(batch.batchId);
        if (confirmed) {
          if (confirmed.identity !== identity) {
            throw new SmallPenError(
              "duplicate_batch_id",
              "Operation Batch identity was already used with another payload",
              { batchId: batch.batchId },
            );
          }
          return { ...confirmed.result, duplicate: true };
        }
        const result = await this.#applyCommitted((options) =>
          applyOperationBatch(this.#packagePath, this.#diskBatch(batch), options),
        );
        this.#confirmedBatches.set(batch.batchId, { identity, result });
        if (result.alreadyApplied) {
          // Replayed from the persistent ledger: nothing was written now, so
          // its (possibly stale) inverse must not enter local history.
          return result;
        }
        this.#updateUndoRedo(result, historyMode);
        this.#recordChange({
          affectedIds: result.affectedIds,
          batchId: result.batchId,
          changedFiles: result.changedFiles,
          revision: result.revision,
          source: historyMode === "normal" ? "local" : historyMode,
        });
        return result;
      } catch (error) {
        this.#monitor.schedule();
        throw error;
      }
    };
    return this.#enqueue(execute);
  }

  #write(operation) {
    const execute = async () => {
      this.#assertWritable();
      try {
        let value;
        const result = await this.#applyCommitted(async (options) => {
          const written = await operation(options);
          value = written.value;
          return written.result;
        });
        if (result.alreadyApplied) return value ?? result;
        this.#updateUndoRedo(result, "normal");
        this.#recordChange({
          affectedIds: result.affectedIds,
          batchId: result.batchId,
          changedFiles: result.changedFiles,
          revision: result.revision,
          source: "local",
        });
        return value ?? result;
      } catch (error) {
        this.#monitor.schedule();
        throw error;
      }
    };
    return this.#enqueue(execute);
  }

  // Runs one write and adopts the Package state read under its write lock.
  // Reopening after the lock is released could absorb an external revision
  // that landed in between without reporting it; instead the fingerprint is
  // dropped so the next refresh compares the disk against this snapshot and
  // emits an external-revision event for anything newer.
  async #applyCommitted(write) {
    let committed;
    const result = await write({
      onCommitted: (snapshot) => {
        committed = snapshot;
      },
    });
    this.snapshot = await this.#project(
      committed ?? (await openPackage(this.#packagePath)),
    );
    this.#fingerprint = undefined;
    this.#markReady();
    this.#monitor.schedule();
    // Clients use the reported revision as their next base revision; while a
    // default Token library is projected that is the projected revision.
    return this.#projection
      ? { ...result, revision: this.snapshot.revision }
      : result;
  }

  #assertWritable() {
    if (!this.#packagePath) {
      throw new SmallPenError("package_not_open", "Local Package Backend is not open");
    }
    if (this.status.readOnly) {
      throw new SmallPenError(
        "repair_read_only",
        "The last valid projection is read-only until external Package Repair succeeds",
        { status: this.status },
      );
    }
  }

  #markReady() {
    this.status = {
      lastValidRevision: this.snapshot?.revision,
      readOnly: false,
      state: "ready",
    };
  }

  #updateUndoRedo(result, historyMode) {
    // A save can have operations and a receipt even when its files are identical.
    if (result.changedFiles.length === 0 && result.deletedFiles.length === 0) return;
    if (historyMode === "normal") {
      this.#undoStack.push(result.inverseBatch);
      this.#redoStack = [];
    } else if (historyMode === "undo") {
      this.#redoStack.push(result.inverseBatch);
    } else if (historyMode === "redo") {
      this.#undoStack.push(result.inverseBatch);
    }
  }

  #recordChange(change) {
    this.changes.push({ ...change, index: this.#changeSequence });
    this.#changeSequence += 1;
    if (this.changes.length > MAX_CHANGE_HISTORY) this.changes.shift();
  }

  #emit(event) {
    for (const listener of this.#listeners) listener(event);
  }
}

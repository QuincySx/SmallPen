// Native events are hints. Only an openPackage read may publish a revision.
import { watch } from "node:fs";
import { lstat, statfs } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { statPackageFiles } from "./html-store.mjs";

const AUDIT_MS = 60_000;
const RETRY_MS = 1_000;
const MAX_HINTS = 512;
// A coarse timestamp can hide a same-size edit in the most recent tick.
const SETTLE_MS = 2_000;

// On macOS, replacing a directory watch can drop a pending event for a
// different package in this process. Audit peers once per membership change.
const macWatchers = new Set();

async function needsPolling(root) {
  try {
    if (process.platform === "win32") return root.startsWith("\\\\");
    const { type } = await statfs(root);
    if (process.platform === "darwin") return type !== (await statfs("/")).type;
    // ext, XFS, Btrfs, tmpfs, overlayfs, ZFS. Be conservative on unknown mounts.
    return ![0xef53, 0x58465342, 0x9123683e, 0x01021994, 0x794c7630, 0x2fc12fc1].includes(type >>> 0);
  } catch {
    return true;
  }
}

function matches(old, info, now) {
  return (
    old &&
    old.ino === info.ino &&
    old.size === info.size &&
    old.mtimeMs === info.mtimeMs &&
    old.ctimeMs === info.ctimeMs &&
    now - Math.max(info.mtimeMs, info.ctimeMs) >= SETTLE_MS
  );
}

export class PackageMonitor {
  #root;
  #refresh;
  #handles = new Map();
  #paths = new Set();
  #full = false;
  #busy = false;
  #timer;
  #poll;
  #interval;
  #fallback;
  #retryAfter = new Map();
  #closed = false;

  constructor(root, refresh) {
    this.#root = root;
    this.#refresh = refresh;
  }

  // Fixed window: continuous writes cannot keep pushing the deadline back.
  // Swap the pending set before starting so subsequent hints survive the read.
  schedule(path) {
    if (this.#closed) return;
    if (!path || this.#paths.size >= MAX_HINTS) this.#full = true;
    else if (!this.#full) this.#paths.add(path);
    this.#arm();
  }

  #arm() {
    if (this.#closed || this.#timer || this.#busy) return;
    this.#timer = setTimeout(async () => {
      this.#timer = undefined;
      const paths = this.#full ? undefined : this.#paths;
      this.#paths = new Set();
      this.#full = false;
      this.#busy = true;
      try {
        await this.#refresh(paths);
      } finally {
        this.#busy = false;
        if (this.#full || this.#paths.size) this.#arm();
      }
    }, 120);
  }

  #pollEvery(interval) {
    if (this.#closed || interval === this.#interval) return;
    clearInterval(this.#poll);
    this.#interval = interval;
    this.#poll = setInterval(() => this.schedule(), interval);
    this.#poll.unref?.();
  }

  retry() {
    this.#pollEvery(RETRY_MS);
  }

  #auditPeers() {
    for (const monitor of macWatchers) {
      if (monitor !== this) monitor.schedule();
    }
  }

  #attach(directory, identity) {
    const parent = directory === dirname(this.#root);
    const handle = watch(directory, (_type, name) => {
      if (this.#handles.get(directory)?.handle !== handle) return;
      if (parent && name && String(name) !== basename(this.#root)) return;
      // A rename can be a file replacement or a directory swap. Unknown
      // names and directory paths always take the complete audit path.
      this.schedule(!parent && name ? relative(this.#root, join(directory, String(name))) : undefined);
    });
    this.#handles.set(directory, { handle, identity });
    if (process.platform === "darwin") macWatchers.add(this);
    const lost = () => {
      if (this.#handles.get(directory)?.handle !== handle) return;
      this.#handles.delete(directory);
      handle.close();
      // Some backends accept watch() but emit an asynchronous error on
      // every attempt. Avoid a retry loop at the event batching frequency.
      this.#retryAfter.set(directory, Date.now() + RETRY_MS);
      this.retry();
      this.schedule();
      this.#auditPeers();
    };
    handle.on("error", lost);
    handle.on("close", lost);
  }

  #drop(directory) {
    const entry = this.#handles.get(directory);
    this.#handles.delete(directory);
    entry?.handle.close();
  }

  async sync(directories) {
    if (this.#fallback !== false) this.#fallback = await needsPolling(this.#root);
    const previousSize = this.#handles.size;
    const wanted = new Set([dirname(this.#root), ...directories]);
    for (const path of this.#handles.keys()) {
      if (!wanted.has(path)) this.#drop(path);
    }
    for (const [path, until] of this.#retryAfter) {
      if (!wanted.has(path) || Date.now() >= until) this.#retryAfter.delete(path);
    }
    let added = false;
    for (const directory of wanted) {
      if (this.#closed) return;
      if (this.#retryAfter.has(directory)) continue;
      try {
        const info = await lstat(directory, { bigint: true });
        if (!info.isDirectory()) throw new Error("Directory replaced");
        const identity = `${info.dev}:${info.ino}`;
        if (this.#handles.get(directory)?.identity === identity) continue;
        this.#drop(directory);
        if (this.#closed) return;
        this.#attach(directory, identity);
        added = true;
      } catch {
        this.#drop(directory);
      }
    }
    this.#pollEvery(this.#fallback || this.#handles.size !== wanted.size ? RETRY_MS : AUDIT_MS);
    // Cover the gap between enumerating a directory and subscribing to it.
    if (added) this.schedule();
    if (added || previousSize !== this.#handles.size) this.#auditPeers();
  }

  async unchanged(baseline, paths) {
    if (!baseline) return false;
    const now = Date.now();
    if (paths && [...paths].every((path) => baseline.has(path))) {
      for (const path of paths) {
        const old = baseline.get(path);
        const info = await lstat(old.absolute).catch(() => undefined);
        if (!info?.isFile() || !matches(old, info, now)) return false;
      }
      return true;
    }
    const directories = new Set();
    const stats = await statPackageFiles(this.#root, directories).catch(() => undefined);
    if (!stats || stats.size !== baseline.size) return false;
    for (const [path, info] of stats) {
      if (!matches(baseline.get(path), info, now)) return false;
    }
    await this.sync(directories);
    return true;
  }

  close() {
    this.#closed = true;
    clearTimeout(this.#timer);
    clearInterval(this.#poll);
    for (const path of this.#handles.keys()) this.#drop(path);
    if (macWatchers.delete(this)) this.#auditPeers();
  }
}

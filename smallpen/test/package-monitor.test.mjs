import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { LocalPackageBackend } from "@smallpen/local-package";
import { PackageMonitor } from "../packages/local-package/src/package-monitor.mjs";

const originalLstat = fsp.lstat;
const fixture = fileURLToPath(new URL("fixtures/roundtrip.smallpen/", import.meta.url));

async function waitFor(condition) {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "watch subscription did not converge");
    await delay(25);
  }
}

async function setup(t) {
  const parent = await fsp.realpath(await fsp.mkdtemp(join(tmpdir(), "pen-watch-")));
  const root = join(parent, "example.smallpen");
  await fsp.cp(fixture, root, { recursive: true });
  const fonts = join(root, "assets", "fonts");
  await fsp.mkdir(fonts, { recursive: true });
  const watches = new Map();
  const blocked = new Set();
  const backend = new LocalPackageBackend();
  t.after(async () => {
    await backend.close();
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await fsp.rm(parent, { recursive: true, force: true });
  });
  t.mock.method(fs, "watch", (path, notify) => {
    if (blocked.has(path)) throw new Error("Watch unavailable");
    const handle = new EventEmitter();
    handle.notify = notify;
    handle.close = () => watches.delete(path);
    watches.set(path, handle);
    return handle;
  });
  const reads = t.mock.method(fsp, "readdir");
  const stats = t.mock.method(fsp, "lstat");
  syncBuiltinESMExports();
  return { backend, root, fonts, watches, blocked, reads, stats };
}

test("native coverage includes empty asset trees and avoids idle one-second scans", async (t) => {
  const { backend, root, fonts, watches, reads } = await setup(t);
  await backend.open(root);
  assert.ok(watches.has(fonts));
  assert.ok(watches.has(dirname(fonts)));
  await delay(500);
  reads.mock.resetCalls();
  await delay(1200);
  assert.equal(reads.mock.callCount(), 0);
  await backend.close();
  assert.equal(watches.size, 0);
});

test("duplicate hints check one path, and hints during a read run in a second batch", async (t) => {
  const { backend, root, watches, reads, stats } = await setup(t);
  await backend.open(root);
  const pages = join(root, "pages");
  const name = "Round Trip.html";
  const page = join(pages, name);
  const original = await fsp.readFile(page, "utf8");
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  // Advance the file age beyond the coarse timestamp safety window.
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 5000);
  await delay(400);
  reads.mock.resetCalls();
  stats.mock.resetCalls();
  stats.mock.mockImplementationOnce(async (...args) => {
    const info = await originalLstat(...args);
    ready.resolve();
    await resume.promise;
    return info;
  });
  const watcher = watches.get(pages);
  for (let i = 0; i < 50; i++) watcher.notify("change", name);
  await ready.promise;
  const calls = stats.mock.callCount();
  const first = stats.mock.calls[0].arguments[0];
  const scans = reads.mock.callCount();
  const changed = Promise.withResolvers();
  backend.subscribe((event) => changed.resolve(event));
  await fsp.writeFile(page, original.replace("#7c3aed", "#123456"));
  watcher.notify("change", name);
  resume.resolve();
  assert.equal(calls, 1);
  assert.equal(first, page);
  assert.equal(scans, 0);
  assert.equal((await changed.promise).type, "external-revision");
  assert.equal(backend.changes.length, 1);
  assert.equal(watches.get(pages), watcher);
});

test("a failed subscription falls back, retries and survives a later watcher error", async (t) => {
  const { backend, root, fonts, watches, blocked } = await setup(t);
  blocked.add(fonts);
  await backend.open(root);
  assert.ok(!watches.has(fonts));
  await delay(450);
  blocked.clear();
  await waitFor(() => watches.has(fonts));
  const watcher = watches.get(fonts);
  assert.ok(watcher);
  watcher.emit("error", new Error("Watch lost"));
  assert.ok(!watches.has(fonts));
  await waitFor(() => watches.has(fonts));
  assert.ok(watches.has(fonts));
  assert.notEqual(watches.get(fonts), watcher);
});

test("same-content directory swaps and new empty subdirectories update coverage", async (t) => {
  const { backend, root, fonts, watches } = await setup(t);
  await backend.open(root);
  const before = watches.get(fonts);
  const parent = watches.get(dirname(root));
  await fsp.rename(root, root + ".old");
  await fsp.cp(root + ".old", root, { recursive: true });
  const nested = join(fonts, "nested");
  await fsp.mkdir(nested);
  parent.notify("rename", "example.smallpen");
  await waitFor(() => watches.has(nested));
  assert.equal(watches.get(dirname(root)), parent);
  assert.notEqual(watches.get(fonts), before);
  assert.ok(watches.has(nested));
  assert.deepEqual(backend.changes, []);
  await fsp.rmdir(nested);
  watches.get(fonts).notify("rename", "nested");
  await waitFor(() => !watches.has(nested));
});

test("replacing a macOS watch catches a missed edit in another open package", async (t) => {
  const { backend, root, fonts, watches, reads } = await setup(t);
  t.mock.property(process, "platform", "darwin");
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const other = join(dirname(root), "other", "second.smallpen");
  await fsp.cp(fixture, other, { recursive: true });
  const peer = new LocalPackageBackend();
  try {
    await backend.open(root);
    await peer.open(other);
    // Drain both initial subscription checks before simulating a lost event.
    t.mock.timers.tick(200);
    await Promise.all([backend.refresh(), peer.refresh()]);
    const events = [];
    peer.subscribe(event => events.push(event));
    const page = join(other, "pages", "Round Trip.html");
    const original = await fsp.readFile(page, "utf8");
    await fsp.writeFile(page, original.replace("#7c3aed", "#123456"));
    // Do not signal the peer. Only the first package replaces a directory.
    const previous = watches.get(fonts);
    await fsp.rename(fonts, root + ".old-fonts");
    await fsp.mkdir(fonts);
    await backend.refresh();
    assert.notEqual(watches.get(fonts), previous);
    t.mock.timers.tick(200);
    await waitFor(() => events.length > 0);
    assert.deepEqual(events.map(event => event.type), ["external-revision"]);
    assert.deepEqual(events[0].change.changedFiles, ["pages/Round Trip.html"]);

    // A scan with unchanged watch membership must not wake the other package.
    await Promise.all([backend.refresh(), peer.refresh()]);
    reads.mock.resetCalls();
    t.mock.timers.tick(2000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(reads.mock.callCount(), 0);
  } finally {
    await peer.close();
  }
});

for (const platform of ["darwin", "linux"]) {
  test(`watch membership only wakes live macOS peers (${platform})`, async (t) => {
    const { root, fonts } = await setup(t);
    t.mock.property(process, "platform", platform);
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const first = new PackageMonitor(root, () => {});
    const second = new PackageMonitor(fonts, () => {});
    try {
      await first.sync([root]);
      const audits = t.mock.method(first, "schedule");
      await second.sync([fonts]);
      assert.equal(audits.mock.callCount(), platform === "darwin" ? 1 : 0);
      audits.mock.resetCalls();
      await second.sync([fonts]);
      assert.equal(audits.mock.callCount(), 0);
      second.close();
      assert.equal(audits.mock.callCount(), platform === "darwin" ? 1 : 0);
      const closed = t.mock.method(second, "schedule");
      await first.sync([root, join(root, "pages")]);
      assert.equal(closed.mock.callCount(), 0);
    } finally {
      first.close();
      second.close();
    }
  });
}

import { randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rm, rmdir, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fail } from "@smallpen/core";
import { pathExists, readRegularFile } from "../fs-utils.mjs";
import { draftOverlay, openSnapshot, rememberRevision } from "../html-store.mjs";
import { CLAIM_HEARTBEAT_MS, MAX_CONTROL_FILE_BYTES, UNVERIFIED_CLAIM_STALE_MS, UNWRITABLE_LOCATION_CODES } from "./constants.mjs";
import { currentProcessIdentity, processIdentity } from "./process.mjs";
import { commitJournalPath, recoverInterruptedCommit } from "./journal.mjs";

export async function resolvePackageRoot(locator) {
  let packagePath;
  try {
    packagePath = await realpath(resolve(locator));
  } catch (error) {
    fail("invalid_package_path", `Unable to open Package: ${error.message}`);
  }
  const packageInfo = await stat(packagePath);
  if (!packageInfo.isDirectory() || !packagePath.toLowerCase().endsWith(".smallpen")) {
    fail(
      "invalid_package_path",
      "SmallPen Package must be a directory with the .smallpen extension",
      { packagePath },
    );
  }
  return packagePath;
}

export async function openPackageUnlocked(locator, options = {}) {
  const packagePath = await resolvePackageRoot(locator);
  return openSnapshot(packagePath, options);
}

async function claimOlderThan(claimPath, milliseconds) {
  let info;
  try {
    info = await lstat(claimPath);
  } catch (error) {
    if (error?.code === "ENOENT") return true;
    throw error;
  }
  return Date.now() - info.mtimeMs > milliseconds;
}

async function abandonedWriteClaim(claimPath) {
  let owner;
  try {
    owner = JSON.parse(
      await readRegularFile(claimPath, "utf8", {
        maxBytes: MAX_CONTROL_FILE_BYTES,
      }),
    );
  } catch {
    return claimOlderThan(claimPath, 1000);
  }
  if (!Number.isSafeInteger(owner?.pid) || owner.pid <= 0) {
    return claimOlderThan(claimPath, 1000);
  }
  try {
    process.kill(owner.pid, 0);
  } catch (error) {
    if (error?.code === "ESRCH") return true;
    // EPERM: the PID is alive but owned by another user; verify it below.
  }
  if (owner.processIdentity) {
    const currentIdentity =
      owner.pid === process.pid
        ? await currentProcessIdentity()
        : await processIdentity(owner.pid);
    if (currentIdentity) return owner.processIdentity !== currentIdentity;
  }
  return claimOlderThan(claimPath, UNVERIFIED_CLAIM_STALE_MS);
}

const OUTPUT_CLAIM = /^\d{16}-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.json$/;

function outputLockConflict(lockPath) {
  fail("invalid_output_directory", "The output lock contains unrelated files. Choose another directory.", { lockPath });
}

function orderedWriteClaims(names, outputLock) {
  // Package locks support legacy owners. Export locks have no such legacy
  // files, and the destination may contain unrelated user data.
  if (outputLock && names.some(name => name !== "active" && !OUTPUT_CLAIM.test(name)))
    outputLockConflict(outputLock);
  return names
    .filter((name) => name === "owner.json" || /^\d{16}-.+\.json$/.test(name))
    .sort((left, right) => {
      if (left === "owner.json") return -1;
      if (right === "owner.json") return 1;
      return left < right ? -1 : left > right ? 1 : 0;
    });
}

async function activeWriteClaim(activePath) {
  try {
    const value = JSON.parse(
      await readRegularFile(activePath, "utf8", {
        maxBytes: MAX_CONTROL_FILE_BYTES,
      }),
    );
    return typeof value?.claimName === "string" ? value.claimName : undefined;
  } catch (error) {
    if (error?.code === "ENOENT") return undefined;
    return undefined;
  }
}

async function releaseWriteClaim(activePath, claimName, claimPath, lockPath) {
  if (await activeWriteClaim(activePath) === claimName) {
    await rm(activePath, { force: true });
  }
  await rm(claimPath, { force: true });
  // The lock directory goes once it is empty, so nothing is left beside the
  // Package. rmdir refuses while any claim is in it, so a live waiter keeps
  // it; a writer that loses it between mkdir and writing its claim makes it
  // again (acquireWriteLock retries).
  if (lockPath) await rmdir(lockPath).catch(() => {});
}

export async function acquireWriteLock(packagePath) {
  // Library and Foundation paths come from Package manifests: never create a
  // lock directory beside a path that cannot be a Package.
  if (!packagePath.toLowerCase().endsWith(".smallpen")) {
    fail(
      "invalid_package_path",
      "SmallPen Package must be a directory with the .smallpen extension",
      { packagePath },
    );
  }
  const lockPath = join(
    dirname(packagePath),
    `.${basename(packagePath)}.write-lock`,
  );
  return acquireClaim(lockPath, packagePath);
}

// Export groups share a destination directory even when their filenames
// overlap only in part. Use the same process ownership and recovery rules
// as package writes, independently of the caller's history or temp cache.
export async function withOutputDirectoryLock(directory, work) {
  const lockPath = join(directory, ".smallpen-output.lock");
  const release = await acquireClaim(lockPath);
  try {
    return await work();
  } finally {
    await release();
  }
}

async function acquireClaim(lockPath, packagePath) {
  const ownerProcessIdentity = await currentProcessIdentity();
  const claimName = `${String(Date.now()).padStart(16, "0")}-${randomUUID()}.json`;
  const claimPath = join(lockPath, claimName);
  const activePath = join(lockPath, "active");
  let created;
  try {
    // The output filenames may fit while the longer claim path does not.
    // Let the filesystem check it before creating any output directories.
    if (!packagePath && !(await pathExists(lockPath))) await pathExists(claimPath);
    // A releasing writer removes the empty directory; if that happens between
    // mkdir and the claim, make it again.
    for (let attempt = 0; ; attempt += 1) {
      try {
        created = await mkdir(lockPath, { recursive: true });
        // Claims are read, written and removed by name inside the lock directory:
        // a symlink there (an archive can carry one) would aim that at any folder.
        if ((await lstat(lockPath)).isSymbolicLink()) {
          fail(
            "invalid_write_lock",
            "Write lock must be a directory, not a symlink",
            { lockPath, packagePath },
          );
        }
        await writeFile(
          claimPath,
          JSON.stringify({
            createdAt: new Date().toISOString(),
            pid: process.pid,
            processIdentity: ownerProcessIdentity,
          }),
          { flag: "wx" },
        );
        break;
      } catch (error) {
        if (error?.code !== "ENOENT" || attempt >= 20) throw error;
      }
    }
  } catch (error) {
    if (!packagePath && error?.code === "ENAMETOOLONG") {
      if (created) await rmdir(lockPath).catch(() => {});
      fail("invalid_output_path", "The output directory path is too long to lock. Choose a shorter --output path.", { path: dirname(lockPath) });
    }
    if (!packagePath && (UNWRITABLE_LOCATION_CODES.has(error?.code) || error?.code === "EEXIST"))
      fail("invalid_output_directory", "Cannot lock the output directory for writing.", { lockPath, reason: error.message });
    if (!UNWRITABLE_LOCATION_CODES.has(error?.code)) throw error;
    fail(
      "package_not_writable",
      `Package location is not writable: ${error.message}`,
      { lockPath, packagePath },
    );
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(claimPath, now, now).catch(() => {});
  }, CLAIM_HEARTBEAT_MS);
  heartbeat.unref?.();
  const release = () => {
    clearInterval(heartbeat);
    return releaseWriteClaim(activePath, claimName, claimPath, lockPath);
  };
  const deadline = Date.now() + 30000;
  try {
    while (true) {
      const claims = orderedWriteClaims(await readdir(lockPath), !packagePath && lockPath);
      for (const name of claims) {
        const candidate = join(lockPath, name);
        if (candidate !== claimPath && await abandonedWriteClaim(candidate)) {
          await rm(candidate, { force: true });
        }
      }
      const activeClaims = orderedWriteClaims(await readdir(lockPath), !packagePath && lockPath);
      if (activeClaims[0] === claimName) {
        try {
          await writeFile(activePath, JSON.stringify({ claimName }), { flag: "wx" });
          return release;
        } catch (error) {
          if (error?.code !== "EEXIST") throw error;
          const activeClaimName = await activeWriteClaim(activePath);
          if (!activeClaimName) {
            // An exclusive create is visible before its JSON has been written.
            const info = await lstat(activePath).catch(error => {
              if (error.code !== "ENOENT") throw error;
            });
            if (info && Date.now() - info.mtimeMs > 1000) {
              if (!packagePath) outputLockConflict(lockPath);
              if (!await activeWriteClaim(activePath)) await rm(activePath, { force: true });
            }
          } else {
            if (!packagePath && !OUTPUT_CLAIM.test(activeClaimName)) outputLockConflict(lockPath);
            // A writer may have joined the queue since the last directory read.
            const present = activeClaims.includes(activeClaimName) || (await readdir(lockPath)).includes(activeClaimName);
            if ((!present || await abandonedWriteClaim(join(lockPath, activeClaimName))) &&
                await activeWriteClaim(activePath) === activeClaimName)
              await rm(activePath, { force: true });
          }
        }
      }
      if (Date.now() >= deadline) {
        if (!packagePath)
          fail("output_locked", "Timed out waiting for another export to this directory.", { lockPath });
        fail(
          "package_write_locked",
          "Timed out waiting for another Package writer",
          { packagePath },
        );
      }
      await delay(10);
    }
  } catch (error) {
    await release();
    throw error;
  }
}

export async function lockTarget(locator) {
  const requested = resolve(locator);
  try {
    return await realpath(requested);
  } catch (error) {
    if (error?.code === "ENOENT") return requested;
    throw error;
  }
}

// Each revision a caller reads is kept, so `changes --since` can compare
// it with a later one, however the files changed in between.
async function rememberSnapshot(snapshot) {
  // rememberRevision checks the actual snapshot in this caller's cache.
  // A daemon can switch caches and the history window can evict old files.
  try {
    await rememberRevision(snapshot.locator, snapshot.manifest.packageId, snapshot.revision, snapshot.files, snapshot.assets);
  } catch (error) {
    process.emitWarning(`Revision cache unavailable: ${error.message}`, { code: "SMALLPEN_HISTORY_CACHE_UNAVAILABLE" });
  }
}

function writeLockPath(packagePath) {
  return join(dirname(packagePath), `.${basename(packagePath)}.write-lock`);
}

// Only the locked callback may publish a rollback baseline or change the package.
export async function withPackageWriteLock(locator, work, { onReadOnly } = {}) {
  const target = await lockTarget(locator);
  // A missing Package without a commit journal fails without creating a
  // lock directory (or its missing parents) for a mistyped path.
  if (
    !(await pathExists(target)) &&
    !(await pathExists(commitJournalPath(target)))
  ) {
    await resolvePackageRoot(target);
  }
  let release;
  try {
    release = await acquireWriteLock(target);
  } catch (error) {
    // An interrupted commit still needs a writable owner to recover it.
    if (!onReadOnly || error?.code !== "package_not_writable" || await pathExists(commitJournalPath(target))) {
      throw error;
    }
    return onReadOnly(await resolvePackageRoot(target));
  }
  try {
    await recoverInterruptedCommit(target);
    return await work(await resolvePackageRoot(target));
  } finally {
    await release();
  }
}

export async function openPackage(locator, { onScan } = {}) {
  const read = (root) => openSnapshot(root, { onScan });
  const target = await lockTarget(locator);
  // Fast lock-free read when no writer or crash-recovery journal is present.
  if (
    await pathExists(target) &&
    !(await pathExists(commitJournalPath(target))) &&
    !(await pathExists(writeLockPath(target)))
  ) {
    const root = await resolvePackageRoot(target);
    const snapshot = await read(root);
    if (!draftOverlay(root)) await rememberSnapshot(snapshot);
    return snapshot;
  }
  return withPackageWriteLock(locator, async (root) => {
    const snapshot = await read(root);
    // A read with a draft laid over it is not a revision of the package.
    if (!draftOverlay(root)) await rememberSnapshot(snapshot);
    return snapshot;
  }, { onReadOnly: read });
}

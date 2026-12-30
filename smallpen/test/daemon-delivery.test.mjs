import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import { daemonSocketPath } from "../apps/cli/bin/daemon.mjs";
import fingerprints from "../apps/cli/bin/daemon-build.cjs";

const launcher = fileURLToPath(new URL("../apps/cli/bin/smallpen-check.cjs", import.meta.url));

// A package upgrade can replace files in place and preserve their timestamps.
// Reproduce the installed layout without depending on the source workspace.
async function installation(t) {
  const root = await mkdtemp(join(tmpdir(), "sp-d-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const files = {
    "cli/package.json": '{"version":"1.0.0"}',
    "cli/bin/commands/view.mjs": "export const example = 1;",
    "cli/bin/inspection-text.mjs": "export const format = 1;",
    "cli/bin/validation-runner.mjs": "export const version = 1;",
    "node_modules/@smallpen/local-package/runtime/manifest.json": '{"kernelHash":"1"}',
    "node_modules/opentype.js/index.js": "module.exports = 1;",
  };
  for (const name of ["core", "local-package"]) {
    files[`node_modules/@smallpen/${name}/package.json`] = '{"exports":"./src/index.mjs"}';
    files[`node_modules/@smallpen/${name}/src/index.mjs`] = "export const example = 1;";
  }
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const bin = await realpath(join(root, "cli/bin"));
  for (const name of ["smallpen-check.cjs", "daemon-build.cjs"])
    await copyFile(join(dirname(launcher), name), join(bin, name));
  return { bin, files, root };
}

for (const path of [
  "cli/package.json",
  "cli/bin/commands/view.mjs",
  "node_modules/@smallpen/core/src/index.mjs",
  "node_modules/@smallpen/local-package/src/index.mjs",
  "node_modules/@smallpen/local-package/runtime/manifest.json",
  "node_modules/opentype.js/index.js",
]) {
  test(`the warm daemon follows an in-place upgrade of ${path}`, async t => {
    const { bin, root, files } = await installation(t);
    const file = join(root, path);
    const { atime, mtime } = await stat(file);
    const previous = daemonSocketPath(bin);
    await writeFile(file, files[path].replace("1", "2"));
    await utimes(file, atime, mtime);
    assert.notEqual(daemonSocketPath(bin), previous);
    await writeFile(file, files[path]);
    assert.equal(daemonSocketPath(bin), previous);
  });
}

test("the contract identifies all published source trees independently of the install path", async t => {
  const a = await installation(t);
  const b = await installation(t);
  const original = fingerprints.contractRevision(a.bin);
  assert.match(original, /^[a-f0-9]{64}$/);
  assert.equal(fingerprints.contractRevision(b.bin), original);
  assert.notEqual(daemonSocketPath(a.bin), daemonSocketPath(b.bin));
  for (const path of [
    "cli/bin/commands/view.mjs", "cli/bin/inspection-text.mjs", "cli/bin/validation-runner.mjs",
    "node_modules/@smallpen/local-package/src/index.mjs", "node_modules/@smallpen/core/src/index.mjs",
  ]) {
    const file = join(b.root, path);
    await writeFile(file, b.files[path].replace("1", "2"));
    assert.notEqual(fingerprints.contractRevision(b.bin), original, path);
    await writeFile(file, b.files[path]);
    assert.equal(fingerprints.contractRevision(b.bin), original, path);
  }
  // A package manager can install a second identical copy of core.
  const c = await installation(t);
  const nested = join(c.root, "node_modules/@smallpen/local-package/node_modules/@smallpen/core");
  await mkdir(join(nested, "src"), { recursive: true });
  for (const file of ["package.json", "src/index.mjs"])
    await writeFile(join(nested, file), b.files[`node_modules/@smallpen/core/${file}`]);
  assert.equal(fingerprints.contractRevision(c.bin), original);
  await writeFile(join(nested, "src/index.mjs"), "export const example = 3;");
  assert.notEqual(fingerprints.contractRevision(c.bin), original);
});

test("cold version probes leave the daemon stopped", { skip: process.platform === "win32" }, async t => {
  const { root, bin } = await installation(t);
  const probe = join(root, "record-spawn.cjs");
  await writeFile(probe, 'require("node:child_process").spawn = () => { process.stderr.write("spawned"); return { unref() {} }; };');
  await writeFile(join(bin, "smallpen.mjs"), 'export function executeCli(args) { process.stdout.write(JSON.stringify(args)); }');
  for (const command of ["version", "--version", "-V", "-v"]) {
    for (const args of [[command, "--json"], ["--json", command], ["--stdout", "--json", command]]) {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [
        "--require", probe, join(bin, basename(launcher)), ...args,
      ], { env: { ...process.env, TMPDIR: root, SMALLPEN_NO_DAEMON: "0" } });
      assert.deepEqual(JSON.parse(stdout), args);
      assert.equal(stderr, "");
    }
  }
});

test("the launcher chooses the matching warm build after replacement and rollback", { skip: process.platform === "win32" }, async t => {
  const { root, bin, files } = await installation(t);
  const path = "cli/bin/commands/view.mjs";
  // Both daemons remain available. A fallback to a cold command would fail
  // because this fixture contains the real launcher but no CLI engine.
  const serve = async stdout => {
    const socket = join(root, basename(daemonSocketPath(bin)));
    const server = createServer(client => client.once("data", () =>
      client.end(JSON.stringify({ exitCode: 0, stdout, stderr: "" }) + "\n")));
    server.listen(socket);
    await once(server, "listening");
    t.after(() => server.close());
  };
  const invoke = async () => (await promisify(execFile)(process.execPath,
    [join(bin, basename(launcher)), "version"], {
      env: { ...process.env, TMPDIR: root, SMALLPEN_NO_DAEMON: "0" },
    })).stdout;

  await serve("first");
  assert.equal(await invoke(), "first");
  await writeFile(join(root, path), files[path].replace("1", "2"));
  await serve("second");
  assert.equal(await invoke(), "second");
  await writeFile(join(root, path), files[path]);
  assert.equal(await invoke(), "first");
});

test("a daemon upgraded during startup leaves the previous build's endpoint untouched", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sp-d-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const oldSocket = join(dir, "previous.sock");
  await writeFile(oldSocket, "previous");
  await assert.rejects(promisify(execFile)(process.execPath,
    [join(dirname(launcher), "daemon.mjs"), oldSocket, "--verify-build"],
    { env: { ...process.env, TMPDIR: dir, SMALLPEN_DAEMON_IDLE_MS: "50" } }), { code: 1 });
  assert.equal(await readFile(oldSocket, "utf8"), "previous");
});

async function runningDaemon(t) {
  const root = await mkdtemp(join(tmpdir(), "sp-cwd-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const initial = join(root, "initial");
  await mkdir(initial);
  const socket = join(root, "cli.sock");
  const child = spawn(process.execPath, [join(dirname(launcher), "daemon.mjs"), socket], {
    cwd: initial,
    stdio: ["ignore", "ignore", "pipe", "ipc"],
  });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode) return;
    const done = once(child, "exit");
    child.kill();
    await done;
  });
  // The socket path can appear before listen() accepts connections.
  const [ready] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
  assert.equal(ready, "listening");
  const request = async (cwd, ...argv) => {
    const client = connect(socket);
    client.setEncoding("utf8");
    let json = "";
    client.on("data", chunk => { json += chunk; });
    client.write(JSON.stringify({ cwd, argv, env: { TMPDIR: root, HOME: root } }) + "\n");
    await once(client, "end");
    return JSON.parse(json);
  };
  return { root, initial, request, socket, child };
}

async function startContender(socket) {
  return promisify(execFile)(process.execPath, [join(dirname(launcher), "daemon.mjs"), socket], {
    env: { ...process.env, SMALLPEN_DAEMON_IDLE_MS: "100" },
  });
}

test("a second daemon leaves a live socket and unrelated files alone", { skip: process.platform === "win32" }, async t => {
  const { root, socket, request } = await runningDaemon(t);
  const first = await request(root, "version", "--json");
  const inode = (await stat(socket)).ino;
  await assert.rejects(startContender(socket), { code: 1 });
  assert.equal((await stat(socket)).ino, inode);
  assert.deepEqual(await request(root, "version", "--json"), first);
  const file = join(root, "keep.sock");
  await writeFile(file, "keep");
  await assert.rejects(startContender(file), { code: 1 });
  assert.equal(await readFile(file, "utf8"), "keep");
});

test("the daemon reclaims a stale socket left by an interrupted process", { skip: process.platform === "win32" }, async t => {
  const { socket, child } = await runningDaemon(t);
  const done = once(child, "exit");
  child.kill("SIGKILL");
  await done;
  assert.ok((await stat(socket)).isSocket());
  await startContender(socket);
  await assert.rejects(stat(socket), { code: "ENOENT" });
});

test("stopping a daemon does not remove a replacement at the old path", { skip: process.platform === "win32" }, async t => {
  const { root, socket, child, request } = await runningDaemon(t);
  await request(root, "version", "--json");
  await rename(socket, join(root, "previous.sock"));
  await writeFile(socket, "replacement");
  const done = once(child, "exit");
  child.kill();
  await done;
  assert.equal(await readFile(socket, "utf8"), "replacement");
});

test("cleaning up the first caller's directory cannot break later requests", { skip: process.platform === "win32" }, async t => {
  const { root, initial, request } = await runningDaemon(t);
  const first = await request(initial, "--version", "--json");
  assert.equal(first.exitCode, 0);
  await rm(initial, { recursive: true });
  const again = await request(root, "--version", "--json");
  assert.deepEqual(again, first);
  assert.equal((await request(root, "schema", "commands", "--json")).exitCode, 0);
});

test("a vanished request directory refuses writes without using a previous caller's folder", { skip: process.platform === "win32" }, async t => {
  const { root, initial, request } = await runningDaemon(t);
  const refused = await request(join(root, "gone"), "init", "Trial.smallpen", "--json");
  assert.equal(refused.exitCode, 1);
  const { error } = JSON.parse(refused.stdout);
  assert.equal(error.code, "invalid_working_directory");
  assert.equal(error.writeState, "not-applied");
  await assert.rejects(stat(join(initial, "Trial.smallpen")), { code: "ENOENT" });
  assert.equal((await request(root, "version", "--json")).exitCode, 0);
});

test("only a version probe runs locally once when a warm connection loses its reply", { skip: process.platform === "win32" }, async t => {
  const { root, bin } = await installation(t);
  await writeFile(join(bin, "smallpen.mjs"), 'export function executeCli(args) { process.stdout.write(JSON.stringify(args)); }');
  const socket = join(root, basename(daemonSocketPath(bin)));
  const requests = [];
  const server = createServer(client => client.once("data", data => {
    requests.push(JSON.parse(data).argv);
    client.end(requests.length % 2 ? "" : '{"exitCode":0,"stdout":"partial');
  }));
  server.listen(socket);
  await once(server, "listening");
  t.after(() => server.close());
  const invoke = args => promisify(execFile)(process.execPath, [join(bin, basename(launcher)), ...args], {
    env: { ...process.env, TMPDIR: root, SMALLPEN_NO_DAEMON: "0" },
  });
  const probes = [["version", "--json"], ["--json", "--version"], ["-v"], ["--stdout", "--json", "-V", "--json"]];
  for (const args of probes) {
    const { stdout, stderr } = await invoke(args);
    assert.deepEqual(JSON.parse(stdout), args);
    assert.equal(stderr, "");
  }
  const others = [
    ["check", "Trial.smallpen", "--revert", "--request-id", "version"],
    ["export", "version", "--output", "review.txt"],
    ["--json", "version", "--revert"],
    ["--version", "--version"],
    ["--stdout", "version", "--stdout"],
  ];
  for (const args of others) {
    await assert.rejects(invoke(args), error => {
      const reply = JSON.parse(error.stdout);
      assert.equal(reply.error.code, "daemon_response_lost");
      assert.equal(reply.error.writeState, "unknown");
      return error.code === 1;
    });
  }
  assert.deepEqual(requests, [...probes, ...others]);
});

test("a lost response after dispatch never replays init locally", { skip: process.platform === "win32" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "sp-d-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const socket = join(dir, daemonSocketPath().split("/").at(-1));
  const server = createServer(client => client.once("data", () => client.end()));
  server.listen(socket);
  await once(server, "listening");
  t.after(() => server.close());
  const path = join(dir, "Replay.smallpen");
  const env = { ...process.env, TMPDIR: dir, SMALLPEN_NO_DAEMON: "0", SMALLPEN_DAEMON_IDLE_MS: "50" };
  await assert.rejects(promisify(execFile)(process.execPath, [launcher, "init", path, "--json"], { env }), error => {
    const reply = JSON.parse(error.stdout);
    assert.equal(reply.error.writeState, "unknown");
    assert.match(reply.error.message, /retry/i);
    return error.code === 1;
  });
  await assert.rejects(stat(path), { code: "ENOENT" });
});

test("the daemon counts idle time only after active and queued requests finish", async t => {
  const { createRequestQueue } = await import("../apps/cli/bin/daemon.mjs");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let shutdowns = 0;
  const enqueue = createRequestQueue(() => shutdowns++, 100);
  const first = Promise.withResolvers();
  const second = Promise.withResolvers();
  const a = enqueue(() => first.promise);
  const b = enqueue(() => second.promise);
  t.mock.timers.tick(150);
  assert.equal(shutdowns, 0);
  first.resolve();
  await a;
  t.mock.timers.tick(150);
  assert.equal(shutdowns, 0);
  second.resolve();
  await b;
  t.mock.timers.tick(100);
  assert.equal(shutdowns, 1);
});

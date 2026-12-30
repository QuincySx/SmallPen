#!/usr/bin/env node
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, isAbsolute } from "node:path";
import { daemonSocketPath } from "./daemon-build.cjs";
import { isEntryPoint } from "./lib/args.mjs";
import { executeCli } from "./smallpen.mjs";

const IDLE_MS = Number(process.env.SMALLPEN_DAEMON_IDLE_MS ?? 180_000);
const ENV_KEYS = [
  "SMALLPEN_CACHE_DIR", "SMALLPEN_HISTORY_CACHE_DIR", "SMALLPEN_FONT_CACHE_DIR",
  "HOME", "TMPDIR", "XDG_CACHE_HOME", "LANG", "LC_ALL", "LC_MESSAGES", "NO_COLOR",
];

export { daemonSocketPath };

let socketPath;
let server;
let listeningSocket;

// The daemon changes cwd and environment per request. Keep execution serial
// and arm the idle timer only when the last queued request has finished.
export function createRequestQueue(onIdle, delay) {
  let tail = Promise.resolve();
  let timer;
  function arm() {
    timer = setTimeout(onIdle, delay);
    timer.unref?.();
  }
  arm();
  return task => {
    clearTimeout(timer);
    const current = tail.then(task);
    tail = current.catch(() => {});
    const last = tail;
    return current.finally(() => {
      if (tail === last) arm();
    });
  };
}

function localSocket() {
  try {
    const entry = lstatSync(socketPath, { bigint: true });
    if (entry.isSocket() && entry.uid === BigInt(process.getuid())) return entry;
  } catch {}
}

function sameSocket(previous) {
  const current = localSocket();
  return previous && current && previous.dev === current.dev && previous.ino === current.ino;
}

function shutdown() {
  // Node unlinks a Unix socket on close, even if its path was reused.
  if (sameSocket(listeningSocket)) server.close();
  process.exit(0);
}

// Simultaneous cold invocations can each start a daemon. Let bind choose
// the winner. Only reclaim a refused socket that still has the same owner
// and inode. A successful probe means another process already serves it.
function listen(recover = true) {
  server.once("error", error => {
    if (!recover || error.code !== "EADDRINUSE") process.exit(1);
    const previous = localSocket();
    if (!previous) process.exit(1);
    const probe = connect(socketPath);
    probe.once("connect", () => process.exit(1));
    probe.once("error", failure => {
      if (failure.code !== "ECONNREFUSED" || !sameSocket(previous)) process.exit(1);
      try { unlinkSync(socketPath); } catch { process.exit(1); }
      listen(false);
    });
  });
  server.listen(socketPath);
}

async function handleRequest({ argv = [], cwd, env = {} }) {
  // The first caller's temporary checkout may already have been removed.
  // Never use the daemon's previous working directory to resolve a request.
  try {
    if (typeof cwd !== "string" || !isAbsolute(cwd)) throw new Error("Expected an absolute directory");
    process.chdir(cwd);
  } catch (error) {
    return {
      exitCode: 1, stderr: "",
      stdout: JSON.stringify({ error: {
        code: "invalid_working_directory", writeState: "not-applied",
        message: "Cannot enter the caller's working directory. Retry from an existing directory.",
        details: { cwd, reason: error.code },
      } }) + "\n",
    };
  }
  const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const stdoutChunks = [];
  const stderrChunks = [];
  const origOut = process.stdout.write;
  const origErr = process.stderr.write;
  process.stdout.write = (chunk, encoding, cb) => {
    stdoutChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8"));
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  process.stderr.write = (chunk, encoding, cb) => {
    stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), typeof encoding === "string" ? encoding : "utf8"));
    if (typeof encoding === "function") encoding();
    else if (typeof cb === "function") cb();
    return true;
  };
  try {
    for (const key of ENV_KEYS) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    const exitCode = await executeCli(argv);
    return {
      exitCode,
      stdout: Buffer.concat(stdoutChunks).toString("utf8"),
      stderr: Buffer.concat(stderrChunks).toString("utf8"),
    };
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    for (const [key, val] of Object.entries(prevEnv)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    try { process.chdir(dirname(process.execPath)); } catch {}
  }
}

if (isEntryPoint(import.meta)) {
  socketPath = process.argv[2] || daemonSocketPath();
  // The installation may have changed while this process loaded its modules.
  if (process.argv[3] === "--verify-build" && socketPath !== daemonSocketPath()) process.exit(1);
  const enqueue = createRequestQueue(shutdown, IDLE_MS);
  server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    let buf = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      const line = buf.slice(0, nl);
      buf = "";
      let req;
      try { req = JSON.parse(line); } catch { socket.end(); return; }
      enqueue(() => handleRequest(req)).then(
        res => socket.end(JSON.stringify(res) + "\n"),
        error => socket.end(JSON.stringify({ exitCode: 1, stdout: "", stderr: String(error?.stack ?? error) }) + "\n"),
      );
    });
  });

  server.once("listening", () => {
    listeningSocket = localSocket();
    if (!listeningSocket) process.exit(1);
    try { chmodSync(socketPath, 0o600); } catch {}
    process.send?.("listening");
  });
  listen();
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

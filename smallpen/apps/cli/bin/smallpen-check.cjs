#!/usr/bin/env node
// Launch gate (SP-050): fail clearly on Node < 24 before ESM loads, and route
// repeat commands through the warm local daemon so cold boot + WASM init are
// paid once instead of on every invocation.
const [major] = process.versions.node.split(".").map(Number);
if (!Number.isFinite(major) || major < 24) {
  process.stdout.write(
    `${JSON.stringify({
      error: {
        code: "unsupported_node_runtime",
        details: {
          found: process.versions.node,
          required: "Node.js 24 or newer on PATH",
        },
        message: `SmallPen CLI requires Node.js 24 or newer on PATH (found ${process.versions.node}). Upgrade Node and retry the same command.`,
      },
    }, null, 2)}\n`,
  );
  process.exit(1);
}

const { spawn } = require("node:child_process");
const net = require("node:net");
const path = require("node:path");

const args = process.argv.slice(2);
const commandArgs = args.filter(arg => arg !== "--json" && arg !== "--stdout");
const versionCommand = ["version", "--version", "-v", "-V"].includes(commandArgs[0]);
const ENV_KEYS = [
  "SMALLPEN_CACHE_DIR", "SMALLPEN_HISTORY_CACHE_DIR", "SMALLPEN_FONT_CACHE_DIR",
  "HOME", "TMPDIR", "XDG_CACHE_HOME", "LANG", "LC_ALL", "LC_MESSAGES", "NO_COLOR",
];
const readsStdin = args.includes("-") || args.includes("--draft=-");
const useDaemon =
  process.platform !== "win32" &&
  process.env.SMALLPEN_NO_DAEMON !== "1" &&
  !readsStdin;

function runInProcess(socket) {
  // A version probe can reuse a matching service, but never starts one.
  if (socket && !versionCommand) {
    try {
      const child = spawn(process.execPath, [path.join(__dirname, "daemon.mjs"), socket, "--verify-build"], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
    } catch {}
  }
  import("./smallpen.mjs")
    .then((mod) => mod.executeCli?.(args))
    .catch((error) => {
      process.stdout.write(
        `${JSON.stringify({
          error: {
            code: error instanceof Error && error.name === "SmallPenError" ? "smallpen_error" : "internal_error",
            message: error instanceof Error ? error.message : String(error),
          },
        }, null, 2)}\n`,
      );
      process.exit(1);
    });
}

let socket;
if (useDaemon) {
  try {
    socket = require("./daemon-build.cjs").daemonSocketPath();
  } catch {
    // An incomplete installation cannot safely reuse a previous daemon.
    // Run locally so the normal CLI loader can report any missing modules.
  }
}

if (!socket) {
  runInProcess();
} else {
  const client = net.connect(socket);
  let dispatched = false;
  let data = "";
  client.setEncoding("utf8");
  client.on("connect", () => {
    const env = {};
    for (const key of ENV_KEYS) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    dispatched = true;
    client.write(JSON.stringify({ argv: args, cwd: process.cwd(), env }) + "\n");
  });
  client.on("data", (chunk) => { data += chunk; });
  // Both a socket error and EOF lead to close. Decide on fallback only once.
  client.on("error", () => client.destroy());
  client.once("close", () => {
    if (!dispatched) return runInProcess(socket);
    let res;
    try {
      res = JSON.parse(data);
    } catch {
      // An empty or truncated reply cannot establish whether a write ran.
    }
    if (!Number.isInteger(res?.exitCode) || typeof res.stdout !== "string" || typeof res.stderr !== "string") {
      // The daemon can stop for idleness just after connect. Only an
      // unambiguous version query can safely run again after dispatch.
      if (versionCommand && commandArgs.length === 1 && args.indexOf("--stdout") === args.lastIndexOf("--stdout"))
        return runInProcess();
      process.stdout.write(JSON.stringify({ error: {
        code: "daemon_response_lost",
        writeState: "unknown",
        message: "No complete CLI response. The command may have run. Inspect the package and outputs before retrying.",
      } }) + "\n");
      process.exitCode = 1;
      return;
    }
    if (res.stderr) process.stderr.write(res.stderr);
    if (res.stdout) process.stdout.write(res.stdout);
    process.exitCode = res.exitCode;
  });
}

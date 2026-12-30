const { createHash } = require("node:crypto");
const { existsSync, readFileSync, readdirSync } = require("node:fs");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { dirname, join, sep } = require("node:path");

// The published contract travels with the code. A daemon also depends on
// the installation path, runtime and renderer. Read each source tree once
// even when both packages share the same copy of core.
function fingerprint(binDir, installed) {
  const hash = createHash("sha256");
  if (installed) hash.update(process.version);
  const modules = new Map();
  function addFile(target, path, name = path) {
    const bytes = readFileSync(path);
    target.update(`\0${name}\0${bytes.length}\0`).update(bytes);
  }
  function addModule(role, directory) {
    if (!modules.has(directory)) {
      const digest = createHash("sha256");
      if (installed) addFile(digest, join(directory, "../package.json"));
      const names = readdirSync(directory, { recursive: true })
        .filter(file => /\.(?:[cm]?js|json)$/.test(file))
        .map(file => file.split(sep).join("/")).sort();
      for (const file of names) addFile(digest, join(directory, file), file);
      modules.set(directory, digest.digest("hex"));
    }
    hash.update(`\0${role}\0${modules.get(directory)}`);
  }
  const cli = createRequire(join(binDir, "smallpen-check.cjs"));
  const localEntry = cli.resolve("@smallpen/local-package");
  const local = createRequire(localEntry);
  addModule("cli", binDir);
  addModule("local-package", dirname(localEntry));
  addModule("cli/core", dirname(cli.resolve("@smallpen/core")));
  addModule("local-package/core", dirname(local.resolve("@smallpen/core")));
  if (!installed) return hash.digest("hex");
  addFile(hash, local.resolve("opentype.js"));
  // Renderer builds already fingerprint the native code and WASM payload.
  const manifest = join(dirname(localEntry), "../runtime/manifest.json");
  if (existsSync(manifest)) addFile(hash, manifest);
  return hash.digest("hex");
}

let cachedRevision;
function contractRevision(binDir) {
  if (binDir !== undefined) return fingerprint(binDir, false);
  return cachedRevision ??= fingerprint(__dirname, false);
}

function buildRevision(binDir = __dirname) {
  return fingerprint(binDir, true);
}

function daemonSocketPath(binDir) {
  const tag = buildRevision(binDir).slice(0, 12);
  return join(tmpdir(), `smallpen-cli-d-${process.getuid?.() ?? 0}-${tag}.sock`);
}

module.exports = { buildRevision, contractRevision, daemonSocketPath };

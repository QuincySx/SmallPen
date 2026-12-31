#!/usr/bin/env node
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { readOption } from "./macos-packaging.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

function execChecked(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(" ")} failed (${result.status}):\n${result.stderr || result.stdout}`,
    );
  return result.stdout;
}

export async function verifyWindowsBundle(appPath, { expectedVersion } = {}) {
  const { getCurrentFuseWire, FuseState, FuseV1Options } = await import(
    "../tools/node_modules/@electron/fuses/dist/index.js"
  );
  const { getRawHeader } = await import(
    "../tools/node_modules/@electron/asar/lib/asar.js"
  );
  const { Data, NtExecutable, NtExecutableResource, Resource } = await import(
    "../tools/node_modules/resedit/dist/index.js"
  );

  // 1. Required files in the portable Windows bundle.
  for (const relative of [
    "SmallPen.exe",
    "resources/app.asar",
    "resources/frontend/resources/public/index.html",
    "LICENSE",
    "LICENSES.chromium.html",
    "icudtl.dat",
    "v8_context_snapshot.bin",
  ]) {
    const full = join(appPath, relative);
    assert.ok((await stat(full)).isFile(), `Missing bundle file: ${relative}`);
  }

  // 2. PE resources: version metadata, icon group, and ASAR integrity.
  const exePath = join(appPath, "SmallPen.exe");
  const exeData = await readFile(exePath);
  const exe = NtExecutable.from(exeData);
  const res = NtExecutableResource.from(exe);

  const iconGroups = Resource.IconGroupEntry.fromEntries(res.entries);
  assert.ok(iconGroups.length >= 1, "Missing Windows icon group in SmallPen.exe");
  const expectedIconFile = Data.IconFile.from(
    await readFile(join(root, "assets/SmallPen.ico")),
  );
  const embeddedIcons = iconGroups[0].getIconItemsFromEntries(res.entries);
  assert.equal(
    embeddedIcons.length,
    expectedIconFile.icons.length,
    "Embedded Windows icon frame count does not match assets/SmallPen.ico",
  );
  for (let index = 0; index < expectedIconFile.icons.length; index += 1) {
    assert.ok(
      Buffer.from(embeddedIcons[index].bin).equals(
        Buffer.from(expectedIconFile.icons[index].data.bin),
      ),
      `Embedded Windows icon frame ${index} does not match assets/SmallPen.ico`,
    );
  }

  const versionInfos = Resource.VersionInfo.fromEntries(res.entries);
  assert.equal(versionInfos.length, 1, "Expected VersionInfo in SmallPen.exe");
  const languages = versionInfos[0].getAllLanguagesForStringValues();
  assert.ok(languages.length >= 1, "Missing VersionInfo string table");
  const strings = versionInfos[0].getStringValues(languages[0]);
  assert.equal(strings.ProductName, "SmallPen");
  assert.equal(strings.OriginalFilename, "SmallPen.exe");
  if (expectedVersion) {
    assert.equal(strings.ProductVersion, expectedVersion);
  }

  const integrityEntry = res.entries.find(
    (entry) => entry.type === "INTEGRITY" && entry.id === "ELECTRONASAR",
  );
  assert.ok(
    integrityEntry,
    "Missing INTEGRITY/ELECTRONASAR PE resource in SmallPen.exe",
  );
  const integrityList = JSON.parse(
    Buffer.from(integrityEntry.bin).toString("utf8"),
  );
  assert.ok(Array.isArray(integrityList), "ELECTRONASAR resource must be an array");
  const asarIntegrity = integrityList.find(
    (entry) =>
      entry.file === "resources\\app.asar" || entry.file === "resources/app.asar",
  );
  assert.ok(asarIntegrity, "Missing resources\\app.asar integrity entry");
  assert.equal(asarIntegrity.alg, "SHA256");

  const { headerString } = getRawHeader(join(appPath, "resources/app.asar"));
  const expectedAsarHash = createHash("sha256")
    .update(headerString)
    .digest("hex");
  assert.equal(
    asarIntegrity.value.toLowerCase(),
    expectedAsarHash,
    "Embedded ASAR integrity hash does not match resources/app.asar",
  );

  // 3. Electron fuses on SmallPen.exe.
  const fuses = await getCurrentFuseWire(exePath);
  assert.equal(fuses[FuseV1Options.RunAsNode], FuseState.DISABLE);
  assert.equal(
    fuses[FuseV1Options.EnableNodeOptionsEnvironmentVariable],
    FuseState.DISABLE,
  );
  assert.equal(
    fuses[FuseV1Options.EnableNodeCliInspectArguments],
    FuseState.DISABLE,
  );
  assert.equal(
    fuses[FuseV1Options.EnableEmbeddedAsarIntegrityValidation],
    FuseState.ENABLE,
  );
  assert.equal(fuses[FuseV1Options.OnlyLoadAppFromAsar], FuseState.ENABLE);

  return {
    status: "verified",
    app: appPath,
    version: strings.ProductVersion,
    asarHash: expectedAsarHash,
    iconGroups: iconGroups.length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const zipPath = readOption(args, "--zip");
  const positional = args.find((arg, index) => {
    if (arg.startsWith("--")) return false;
    return args[index - 1] !== "--zip";
  });
  const metadata = JSON.parse(await readFile(join(root, "package.json")));
  const evidence = process.env.SMALLPEN_SMOKE_EVIDENCE;

  let tempDir;
  try {
    let appPath;
    if (zipPath) {
      tempDir = await mkdtemp(join(tmpdir(), "smallpen-windows-verify-"));
      execChecked("unzip", ["-q", resolve(zipPath), "-d", tempDir]);
      appPath = join(tempDir, "SmallPen-Windows-x64");
    } else {
      appPath = resolve(
        positional ?? join(root, "dist", "SmallPen-Windows-x64"),
      );
    }

    const report = await verifyWindowsBundle(appPath, {
      expectedVersion: metadata.version,
    });
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(
        join(evidence, "windows-verify.json"),
        JSON.stringify(report, null, 2),
      );
    }
    console.log(JSON.stringify(report));
  } catch (error) {
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(
        join(evidence, "result.json"),
        JSON.stringify({ status: "failed", error: error.stack }, null, 2),
      );
    }
    console.error(error);
    process.exitCode = 1;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true });
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}

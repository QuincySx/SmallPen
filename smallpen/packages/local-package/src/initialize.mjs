// INPUT:  a new package or workspace path and an optional name
// OUTPUT: a blank HTML package (index.html, tokens.css, optional first page)
// POS:    `project init` and the App's New Package. Publication is one atomic
//         rename of a fully written and validated candidate.

import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import { SmallPenError } from "@smallpen/core";

import { pathExists } from "./fs-utils.mjs";
import { commitJournalPath } from "./local-package/journal.mjs";
import { openPackage } from "./local-package.mjs";

function escapeText(text) {
  return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// The files of a blank package. With a page (the App's New Package), it
// also holds one empty white board to start drawing on.
export function blankPackageFiles(name, { page = true } = {}) {
  const files = new Map([
    [
      "index.html",
      [
        "<!doctype html>",
        "<html>",
        "<head>",
        '  <meta charset="utf-8">',
        `  <title>${escapeText(name)}</title>`,
        `  <meta name="smallpen:package-id" content="pkg_${randomUUID().replaceAll("-", "")}">`,
        "</head>",
        "<body></body>",
        "</html>",
        "",
      ].join("\n"),
    ],
    ["tokens.css", ":root {\n}\n"],
  ]);
  if (page) {
    files.set(
      "pages/Page 1.html",
      [
        "<!doctype html>",
        "<html>",
        "<head>",
        '  <meta charset="utf-8">',
        "  <title>Page 1</title>",
        '  <link rel="stylesheet" href="../tokens.css">',
        "</head>",
        '<body class="w-[1024px] h-[768px] bg-[#ffffff]"></body>',
        "</html>",
        "",
      ].join("\n"),
    );
  }
  return files;
}

// The package file is named after --name when given ("Team App" ->
// team-app.smallpen), else after its folder.
function workspacePackageFilename(folder, name) {
  const slug = String(name ?? "").normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
  return `${slug || folder}.smallpen`;
}

// A refused init may report the revision of the exact target it would
// have created. Never search a workspace or follow a link to another package.
export async function existingInitTarget(locator, name) {
  try {
    const target = resolve(locator);
    if (!(await lstat(target)).isDirectory()) return undefined;
    let path = target;
    if (!target.toLowerCase().endsWith(".smallpen")) {
      path = join(target, workspacePackageFilename(basename(target), name));
      if (!(await lstat(path)).isDirectory()) return undefined;
    }
    // Opening a package with a commit journal would trigger recovery.
    if (await pathExists(commitJournalPath(path)) || !(await lstat(join(path, "index.html"))).isFile())
      return undefined;
    return { packagePath: path, currentRevision: (await openPackage(path)).revision };
  } catch {
    // An unreadable or invalid package must not replace the original refusal.
    return undefined;
  }
}

function targetExists(path, kind) {
  return kind === "workspace"
    ? new SmallPenError("workspace_already_exists", `Workspace target already exists: ${path}`, { workspacePath: path })
    : new SmallPenError("package_already_exists", `Package target already exists: ${path}`, { packagePath: path });
}

// Another creator can publish a complete directory between the initial
// existence check and rename. Report it just like a later retry.
async function publishCandidate(candidate, target, kind) {
  try {
    await rename(candidate, target);
  } catch (error) {
    if (["ENOTEMPTY", "EEXIST", "ENOTDIR", "EPERM", "EACCES"].includes(error.code) && await pathExists(target))
      throw targetExists(target, kind);
    throw error;
  }
}

async function writeFiles(packagePath, files) {
  // Ask the actual filesystem about the longest filename a save will need
  // before publishing a package that the editor cannot save.
  await mkdir(packagePath, { recursive: true });
  await pathExists(`${commitJournalPath(packagePath)}.${randomUUID()}.tmp`);
  for (const [entry, value] of files) {
    const output = join(packagePath, entry);
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, value, "utf8");
  }
}

function packageName(value, fallback) {
  const name = String(value ?? fallback).trim() || "Untitled";
  if (name.length > 255) {
    throw new SmallPenError("invalid_package_name", "Package name must contain at most 255 characters");
  }
  return name;
}

// CLI creation: a .smallpen path makes that package; any other path makes
// a workspace folder holding one package.
export async function initializeBlankWorkspace(locator, options = {}) {
  const workspacePath = resolve(locator);
  const layout = options.layout ?? "single";
  if (layout !== "single") {
    throw new SmallPenError("invalid_init_layout", "SmallPen packages are single packages; omit --layout", {
      validValues: ["single"],
      value: layout,
    });
  }
  if (workspacePath.toLowerCase().endsWith(".smallpen")) {
    const created = await createBlankPackage(workspacePath, options);
    return { ...created, layout, status: "initialized" };
  }
  if (workspacePath === dirname(workspacePath)) {
    throw new SmallPenError("invalid_workspace_path", "Workspace cannot be a filesystem root");
  }
  if (await pathExists(workspacePath)) {
    throw targetExists(workspacePath, "workspace");
  }
  const folder = basename(workspacePath);
  const name = packageName(options.name, folder);
  await mkdir(dirname(workspacePath), { recursive: true });
  const transaction = await mkdtemp(join(dirname(workspacePath), ".smallpen-init-"));
  const candidate = join(transaction, folder);
  try {
    const filename = workspacePackageFilename(folder, options.name);
    await writeFiles(join(candidate, filename), blankPackageFiles(name, { page: options.page !== false }));
    await openPackage(join(candidate, filename));
    await publishCandidate(candidate, workspacePath, "workspace");
    return { layout, packagePath: join(workspacePath, filename), status: "initialized", workspacePath };
  } finally {
    await rm(transaction, { recursive: true, force: true });
  }
}

export async function createBlankPackage(packageLocator, options = {}) {
  const packagePath = resolve(packageLocator);
  if (!packagePath.toLowerCase().endsWith(".smallpen")) {
    throw new SmallPenError("invalid_package_path", "SmallPen Package must use the .smallpen extension", { packagePath });
  }
  if (await pathExists(packagePath)) {
    throw targetExists(packagePath, "package");
  }
  const name = packageName(options.name, basename(packagePath).replace(/\.smallpen$/i, ""));
  const parent = dirname(packagePath);
  await mkdir(parent, { recursive: true });
  const transactionPath = await mkdtemp(join(parent, ".smallpen-create-"));
  const candidatePath = join(transactionPath, basename(packagePath));
  try {
    await writeFiles(candidatePath, blankPackageFiles(name, { page: options.page !== false }));
    await openPackage(candidatePath);
    await publishCandidate(candidatePath, packagePath, "package");
    await rm(transactionPath, { force: true, recursive: true });
    return { packagePath, status: "created" };
  } catch (error) {
    await rm(transactionPath, { force: true, recursive: true });
    throw error;
  }
}

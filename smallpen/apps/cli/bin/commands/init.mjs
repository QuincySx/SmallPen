import { dirname, resolve } from "node:path";
import { SmallPenError } from "@smallpen/core";
import { acceptPackageFiles, existingInitTarget, initializeBlankWorkspace, openPackage, withPackageWriteLock } from "@smallpen/local-package";
import { option } from "../lib/args.mjs";
import { trackedWrite } from "../lib/output.mjs";
import { realDestination } from "../result-files.mjs";

function checkParent(workspacePath) {
  let parent = realDestination(dirname(resolve(workspacePath)));
  while (parent !== dirname(parent)) {
    if (parent.toLowerCase().endsWith(".smallpen"))
      throw new SmallPenError("init_inside_package", "Create the new package outside the existing .smallpen package.", { parent });
    parent = dirname(parent);
  }
}

export async function initCommand(workspacePath, args) {
  // A blank package has no pages yet: the agent writes the first page file.
  const name = option(args, "--name");
  const initialized = await trackedWrite(async () => {
    try {
      checkParent(workspacePath);
      return await initializeBlankWorkspace(workspacePath, { layout: "single", name, page: false });
    } catch (error) {
      if (error.code === "package_already_exists" || error.code === "workspace_already_exists")
        Object.assign(error.details, await existingInitTarget(workspacePath, name));
      if (error.code === "ENAMETOOLONG")
        throw new SmallPenError("invalid_package_path",
          "The filename or its save metadata is too long. Use a shorter .smallpen path and keep the display name in --name.");
      throw error;
    }
  });
  // A new package is the first accepted version: an agent's first broken
  // edit can be reverted.
  const { packagePath } = initialized;
  const check = { operation: "smallpen.check", argv: ["check", packagePath, "--json"] };
  let snapshot;
  try {
    await withPackageWriteLock(packagePath, acceptPackageFiles);
    snapshot = await openPackage(packagePath);
  } catch (error) {
    throw new SmallPenError(error instanceof SmallPenError ? error.code : "init_check_failed",
      `Package already created at ${packagePath}. Resolve the error and run check on this package. ${error.message}`,
      { ...error.details, packagePath, nextOperations: [check] });
  }
  // Quote the display command for PowerShell or a POSIX shell. The argv
  // array always carries the exact path as a single argument.
  const quotedPath = "'" + packagePath.replaceAll("'", process.platform === "win32" ? "''" : "'\\''") + "'";
  return {
    ...initialized,
    revision: snapshot.revision,
    writeState: "committed",
    packages: { package: { name: snapshot.manifest.name, path: snapshot.locator, revision: snapshot.revision } },
    next: `Write Tokens in tokens.css, components in components/, pages in pages/ (smallpen help rules format), then run smallpen check ${quotedPath} --json`,
    nextOperations: [{ ...check, note: "Run after editing the package files." }],
  };
}

import { lstatSync, readFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { packageIdFromIndex } from "@smallpen/core";
import { isPackagePath } from "./check-gate.mjs";

function hasPackageFiles(root) {
  // Protect a package being edited even if its index is currently broken.
  // A normal package needs only this stat, with no decode or recovery.
  if (lstatSync(join(root, "tokens.css"), { throwIfNoEntry: false })?.isFile()) return true;
  const index = join(root, "index.html");
  const info = lstatSync(index, { throwIfNoEntry: false });
  if (!info?.isFile()) return false;
  // A damaged index can exceed the package's entire text budget.
  return info.size > 64 * 1024 * 1024 || Boolean(packageIdFromIndex(readFileSync(index)));
}

// File and known roots are physical paths. Cache discoveries only for this
// preflight, so a retry (or a second check under the lock) sees disk changes.
export function outputPackageRoot(file, roots = new Map()) {
  for (let root = dirname(file); root !== dirname(root); root = dirname(root)) {
    if (!roots.has(root) && !root.toLowerCase().endsWith(".smallpen")) continue;
    // Reserve assets/ even before it exists on a case-insensitive volume.
    const entry = relative(root, file).split(sep).join("/").toLowerCase();
    // Creating this marker in an empty *.smallpen directory would change
    // the outcome of the very next identical export.
    if (entry === "tokens.css") return root;
    if (!isPackagePath(entry)) continue;
    if (!roots.has(root)) roots.set(root, hasPackageFiles(root));
    if (roots.get(root)) return root;
  }
}

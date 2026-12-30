import { cp, mkdir } from "node:fs/promises";
import { join } from "node:path";

// Ship the Node entry and license without browser builds, maps or tools.
export async function copyRuntimeDependencies(sourceRoot, targetRoot) {
  for (const name of ["opentype.js"]) {
    const target = join(targetRoot, "node_modules", name);
    await mkdir(join(target, "dist"), { recursive: true });
    for (const file of ["package.json", "LICENSE", "dist/opentype.js"])
      await cp(join(sourceRoot, "node_modules", name, file), join(target, file));
  }
}

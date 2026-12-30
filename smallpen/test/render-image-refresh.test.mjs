import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { projectDesignView, resolveDesignView } from "@smallpen/core";
import { openPackage, renderAppProjection } from "@smallpen/local-package";
import { pageHtml, writePackage } from "./helpers/named.mjs";

const red = [255, 0, 0, 255];
const blue = [0, 0, 255, 255];
const green = [0, 255, 0, 255];
const timestamp = new Date("2025-01-01T00:00:00Z");

for (const [format, encode] of [
  ["png", rgba => PNG.sync.write({ width: 1, height: 1, data: Buffer.from(rgba) }, { deflateLevel: 0 })],
  ["svg", rgba => Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" fill="#${Buffer.from(rgba.slice(0, 3)).toString("hex")}"/></svg>`)],
]) {
  test(`a warm renderer follows repeated same-name ${format} replacements across packages`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "smallpen-images-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = `assets/icon.${format}`;
    const page = pageHtml(`<body class="w-[32px] h-[32px]"><img data-name="Icon" src="../${file}" class="w-[16px] h-[16px]"></body>`);
    const fixture = name => writePackage(join(dir, name + ".smallpen"), {
      "pages/Home.html": page,
      [file]: encode(red),
    }, { packageId: "pkg_" + name });
    const first = await fixture("first");
    const second = await fixture("second");
    const replace = async (pkg, rgba) => {
      const bytes = encode(rgba);
      assert.equal(bytes.length, encode(red).length);
      await writeFile(join(pkg, file), bytes);
      await utimes(join(pkg, file), timestamp, timestamp);
    };
    const render = async (pkg, rgba, forExport = false) => {
      const product = await openPackage(pkg);
      const media = { ...product.runtime.media };
      const projection = projectDesignView(product, resolveDesignView(product));
      const result = await renderAppProjection(product, projection, { forExport });
      const { data, width } = PNG.sync.read(Buffer.from(result.bytes));
      const offset = (width * 8 + 8) * 4;
      assert.deepEqual([...data.subarray(offset, offset + 4)], rgba);
      assert.equal(result.renderHash, createHash("sha256").update(result.bytes).digest("hex"));
      assert.deepEqual({ ...product.runtime.media }, media);
      return { media, revision: product.revision, pixels: result.renderHash, resources: result.resourcesHash };
    };

    await replace(first, red);
    const original = await render(first, red);
    await replace(first, blue);
    const changed = await render(first, blue);
    assert.deepEqual(changed.media, original.media);
    for (const key of ["revision", "pixels", "resources"]) assert.notEqual(changed[key], original[key]);
    await replace(second, green);
    await render(second, green);
    assert.deepEqual(await render(first, blue, true), changed);
    await replace(first, red);
    assert.deepEqual(await render(first, red, true), original);
    await replace(first, green);
    await render(first, green);
    await replace(first, blue);
    assert.deepEqual(await render(first, blue), changed);
    assert.deepEqual(await render(first, blue), changed);
  });
}

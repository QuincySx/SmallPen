import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PNG } from "pngjs";
import { projectDesignView, resolveDesignView } from "@smallpen/core";
import { openPackage, renderAppProjection } from "@smallpen/local-package";
import { pageHtml, writePackage } from "./helpers/named.mjs";

function image(...rgba) {
  return PNG.sync.write({ width: 1, height: 1, data: Buffer.from(rgba) });
}

async function render(t, body, scale = 1, assets = {}) {
  const dir = await mkdtemp(join(tmpdir(), "smallpen-image-opacity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = await writePackage(join(dir, "Images.smallpen"), {
    "assets/red.png": image(255, 0, 0, 255),
    "assets/blue.png": image(0, 0, 255, 128),
    ...assets,
    "pages/Home.html": pageHtml(`<body class="w-[120px] h-[60px] bg-[#ffffff]">${body}</body>`),
  });
  const product = await openPackage(path);
  const projection = projectDesignView(product, resolveDesignView(product));
  const result = await renderAppProjection(product, projection, { forExport: true, scale });
  const { width, data } = PNG.sync.read(Buffer.from(result.bytes));
  return (x, y, expected) => {
    assert.ok(x >= 0 && x < width && y >= 0);
    const offset = (width * y + x) * 4;
    const actual = [...data.subarray(offset, offset + 4)];
    assert.equal(actual.length, 4);
    assert.ok(actual.every((value, i) => Math.abs(value - expected[i]) <= 2),
      `pixel (${x}, ${y}) expected ${expected}, got ${actual}`);
  };
}

const opacities = [0, 0.25, 0.5, 1];

test("image fills blend each layer independently, including the source image alpha", async t => {
  const pixel = await render(t, opacities.map((alpha, i) =>
    `<div class="left-[${i * 30}px] top-[0px] w-[20px] h-[20px] bg-[url(../assets/red.png)_${alpha}]"></div>
     <div class="left-[${i * 30}px] top-[30px] w-[20px] h-[20px] bg-[url(../assets/red.png)_${alpha},url(../assets/blue.png)_0.5,#000000]"></div>`,
  ).join(""));
  opacities.forEach((alpha, i) => {
    pixel(i * 30 + 10, 10, [255, 255 * (1 - alpha), 255 * (1 - alpha), 255]);
    pixel(i * 30 + 10, 40, [255 * alpha, 0, 64 * (1 - alpha), 255]);
  });
});

test("an image stroke blends once inside the stroke mask", async t => {
  const pixel = await render(t, opacities.map((opacity, i) => {
    const strokes = [{ type: "image", mediaRef: "../assets/red.png", width: 6, opacity }];
    return `<div data-strokes='${JSON.stringify(strokes)}' class="left-[${i * 30}px] top-[0px] w-[20px] h-[20px] bg-[#000000]"></div>`;
  }).join(""));
  opacities.forEach((alpha, i) => {
    pixel(i * 30 + 2, 10, [255 * alpha, 0, 0, 255]);
    pixel(i * 30 + 10, 10, [0, 0, 0, 255]);
  });
});

test("image shadow masks remain independent of paint opacity", async t => {
  const pixel = await render(t, ["blue", "red"].map((name, i) =>
    `<div class="left-[${i * 60 + 4}px] top-[4px] w-[20px] h-[20px] bg-[url(../assets/${name}.png)_0.25] shadow-[0_28px_0_${2 * i}px_#000000]"></div>
     <div class="left-[${i * 60 + 34}px] top-[4px] w-[20px] h-[20px] shadow-[0_28px_0_${2 * i}px_#000000]">
       <div class="w-[20px] h-[20px] bg-[url(../assets/${name}.png)_0.25]"></div>
     </div>`,
  ).join(""));
  for (const x of [14, 44]) pixel(x, 42, [127, 127, 127, 255]);
  for (const x of [74, 104]) pixel(x, 42, [0, 0, 0, 255]);
});

for (const scale of [1, 2]) {
  test(`image and parent shadows expand alpha without darkening it at ${scale}x`, async t => {
    const bands = new PNG({ width: 20, height: 20 });
    for (let y = 0; y < 20; y++) {
      for (let x = 0; x < 20; x++) {
        bands.data.set([0, 0, 255, x < 8 ? 64 : x < 14 ? 128 : 255], (y * 20 + x) * 4);
      }
    }
    const fill = "bg-[url(../assets/bands.png)_0.25]";
    const box = "top-[4px] w-[20px] h-[20px] shadow-[0_28px_0_2px_#000000]";
    const pixel = await render(t, `
      <div class="left-[8px] ${box} ${fill}"></div>
      <div data-shape="rectangle" class="left-[48px] ${box} ${fill}"></div>
      <div class="left-[88px] ${box}">
        <div class="w-[20px] h-[20px] overflow-visible ${fill}"></div>
      </div>`, scale, { "assets/bands.png": PNG.sync.write(bands) });
    for (const left of [8, 48, 88]) {
      // Each band starts two pixels earlier; only the highest nearby alpha wins.
      for (const [x, shade] of [[-3, 255], [-1, 191], [3, 191], [7, 127], [13, 0], [21, 0], [22, 255]]) {
        pixel((left + x) * scale, 42 * scale, [shade, shade, shade, 255]);
      }
      pixel((left + 3) * scale, 31 * scale, [191, 191, 191, 255]);
      pixel((left + 3) * scale, 54 * scale, [255, 255, 255, 255]);
    }
  });
}

for (const [dx, dy] of [[28, 0], [-28, 0], [0, 28], [0, -28]]) {
  test(`image shadow spread survives the filter input clip at offset (${dx}, ${dy})`, async t => {
    const x = dx < 0 ? 32 : 4;
    const y = dy < 0 ? 32 : 4;
    const box = `top-[${y}px] w-[20px] h-[20px] bg-[url(../assets/blue.png)] shadow-[${dx}px_${dy}px_0_2px_#000000]`;
    const pixel = await render(t, `
      <div class="left-[${x}px] ${box}"></div>
      <div data-shape="rectangle" class="left-[${x + 60}px] ${box}"></div>`);
    for (const left of [x + dx, x + dx + 60]) {
      const top = y + dy;
      for (const edge of [-2, 21]) {
        pixel(left + edge, top + 10, [127, 127, 127, 255]);
        pixel(left + 10, top + edge, [127, 127, 127, 255]);
      }
      for (const edge of [-3, 22]) {
        pixel(left + edge, top + 10, [255, 255, 255, 255]);
        pixel(left + 10, top + edge, [255, 255, 255, 255]);
      }
    }
  });
}

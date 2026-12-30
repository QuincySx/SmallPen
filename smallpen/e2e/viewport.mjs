import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startWebHost } from "../apps/web/src/host.mjs";
import { pageHtml, writePackage } from "../test/helpers/named.mjs";

const require = createRequire(new URL("../../frontend/package.json", import.meta.url));
const { chromium } = require("playwright");
const root = await mkdtemp(join(tmpdir(), "smallpen-viewport-"));
const packagePath = join(root, "boards.smallpen");
const total = 12;
const perBoard = 20;
const files = {};
for (let i = 0; i < total; i++) {
  const name = `Board ${i}`;
  const children = Array.from({ length: 170 }, (_, n) =>
    `<div data-shape="rectangle" data-name="Cell ${n}" ${n < perBoard ? `data-click="Board ${(i + 1) % total}"` : ""} class="left-[${(n % 10) * 35}px] top-[${Math.floor(n / 10) * 32}px] w-[24px] h-[24px] bg-[#123456]"></div>`,
  ).join("");
  files[`pages/${name}.html`] = pageHtml(
    `<body data-name="${name}" class="w-[400px] h-[700px] bg-white">${children}<p data-name="Label" class="left-[10px] top-[600px] w-[240px] h-[32px]">${name}</p></body>`,
    { title: name },
  );
}

let host, browser;
try {
  await writePackage(packagePath, files);
  host = await startWebHost({ packagePath, applicationStatePath: join(root, "state.json") });
  browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.indexRequests = [];
    Worker.prototype.postMessage = function (message, ...args) {
      if (message?.cmd === "stage" || message?.cmd === "initialize") {
        window.indexRequests.push([message.cmd, message.payload.length]);
      }
      return post.call(this, message, ...args);
    };
  });
  const url = new URL(host.url);
  url.searchParams.set("wasm", "false");
  await page.goto(url.href, { waitUntil: "domcontentloaded" });
  const layers = page.getByTestId("layer-row");
  const roots = page.locator("#render .ws-shape-wrapper");
  await layers.first().waitFor();
  await roots.first().waitFor();
  assert.equal(await layers.count(), total);
  const requests = await page.evaluate(() => window.indexRequests);
  const batches = requests.filter(([cmd]) => cmd === "stage");
  assert.ok(batches.length > 1);
  const [last, bytes] = requests.at(-1);
  assert.equal(last, "initialize");
  assert.ok(bytes < batches[0][1]);
  const mounted = await roots.count();
  assert.ok(mounted > 0 && mounted < total);
  await page.getByRole("tab", { name: "Prototype" }).click();
  const links = page.locator("[data-result-link]");
  await links.first().waitFor();
  const initialLinks = await links.count();
  assert.ok(initialLinks > 0 && initialLinks < total * perBoard);
  const ids = () => roots.evaluateAll((items) =>
    items.map((item) => item.querySelector('[id^="shape-"]').id));
  const initial = await ids();
  const box = await page.getByTestId("viewport").boundingBox();
  const x = box.x + box.width * 0.85;
  const y = box.y + box.height * 0.7;
  await page.mouse.move(x, y);
  await page.keyboard.down("Space");
  await page.mouse.down();
  await page.mouse.move(x - box.width * 0.7, y, { steps: 12 });
  await page.mouse.up();
  await page.keyboard.up("Space");
  await page.waitForFunction((before) =>
    [...document.querySelectorAll("#render .ws-shape-wrapper")].some((item) =>
      !before.includes(item.querySelector('[id^="shape-"]').id)), initial);
  assert.ok(await links.count() < total * perBoard);
  await page.keyboard.press("Shift+1");
  await roots.nth(total - 1).waitFor();
  assert.equal(await roots.count(), total);
  await links.nth(total * perBoard - 1).waitFor({ state: "attached" });
  assert.equal(await links.count(), total * perBoard);
  await layers.first().click();
  await page.keyboard.press("Shift+2");
  await roots.nth(total - 1).waitFor({ state: "detached" });
  await roots.first().waitFor();
  // The adjacent board can still intersect the overscan area.
  const board = await roots.evaluateAll((items) =>
    items.find((item) => item.querySelectorAll(".workspace-shape-wrapper").length === 171)
      .querySelector('[id^="shape-"]').id);
  const children = page.locator(`#render #${board} .workspace-shape-wrapper`);
  const full = await children.count();
  assert.equal(full, 171);
  const target = await page.locator(`#render .ws-shape-wrapper > #${board}`).boundingBox();
  await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 4 });
  for (let i = 0; i < 7; i++) await page.keyboard.press("=");
  await page.waitForFunction(([id, before]) => {
    const count = document.querySelectorAll(`#render #${id} .workspace-shape-wrapper`).length;
    return count > 0 && count < before;
  }, [board, full]);
  const zoomed = await children.count();
  await page.keyboard.press("Shift+2");
  await children.nth(full - 1).waitFor({ state: "attached" });
  assert.equal(await children.count(), full);
  console.log({ full, zoomed });
  assert.deepEqual(errors, []);
  console.log({ total, mounted, initialLinks, afterZoom: await roots.count() });
} finally {
  await browser?.close();
  await host?.close();
  await rm(root, { recursive: true, force: true });
}

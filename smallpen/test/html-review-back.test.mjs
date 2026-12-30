import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { reviewScript } from "../packages/local-package/src/html-review-viewer.mjs";

// Run the exported script with its actual event listeners and a manual clock.
function review(pages, { hash = "", unresolved = [] } = {}) {
  const nodes = new Map(), timers = new Map();
  const createElement = tag => Object.assign(new EventTarget(), {
    tag, value: "", disabled: false, style: {}, dataset: {}, children: [],
    classList: { toggle() {} },
    append(node) { this.children.push(node); },
    setAttribute(key, value) { this[key] = value; },
    replaceChildren() { this.children = []; },
    querySelectorAll(tag) { return this.children.filter(child => child.tag === tag); },
    click() { if (!this.disabled) this.dispatchEvent(new Event("click")); },
  });
  const get = id => {
    if (!nodes.has(id)) nodes.set(id, createElement(id));
    return nodes.get(id);
  };
  get("review-data").textContent = JSON.stringify({
    pages: Object.entries(pages).map(([id, links]) => ({
      id, name: id, links, width: 100, height: 100, selection: {}, artifacts: { image: id + ".png" },
    })),
    coverage: {}, starts: [], unresolved,
  });
  runInNewContext(reviewScript, {
    document: { getElementById: get, createElement, querySelector: () => null },
    window: { history: { replaceState() {} } },
    location: { hash },
    setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
    clearTimeout(fn) { timers.delete(fn); },
  });
  return { get, timers };
}

const link = (action, targetPage, trigger = "click", sourceIndex = 0) => ({
  action, targetPage, trigger, sourceIndex, name: action, status: "resolved",
  region: { x: 0, y: 0, width: 20, height: 20 },
});

test("a direct link has no previous page until the user navigates", () => {
  const { get } = review({
    Home: [link("prev-screen")],
    Detail: [link("prev-screen"), link("navigate", "Home", "click", 1)],
  }, { hash: "#Detail", unresolved: [{ page: "Detail", reason: "target_outside_scope" }] });
  const [back, next] = get("hotspots").children;
  assert.equal(get("back").disabled, true);
  assert.equal(back.disabled, true);
  assert.match(back["aria-label"], /Back.*unavailable/i);
  assert.match(get("status").textContent, /no previous page/i);
  assert.match(get("status").textContent, /target_outside_scope/);
  next.click();
  assert.equal(get("title").textContent, "Home");
  assert.equal(get("status").textContent, "");
  get("hotspots").children[0].click();
  assert.equal(get("title").textContent, "Detail");
  assert.equal(get("hotspots").children[0].disabled, true);
  get("forward").click();
  assert.equal(get("title").textContent, "Home");
  assert.equal(get("hotspots").children[0].disabled, false);
});

test("an unavailable click leaves hover on the same hotspot active", () => {
  const { get } = review({
    Home: [link("prev-screen"), link("open-overlay", "Sheet", "mouse-over")],
    Sheet: [link("prev-screen")],
  });
  const button = get("hotspots").children[0];
  assert.equal(button.disabled, false);
  assert.match(button.title, /Back.*unavailable/i);
  button.dispatchEvent(new Event("mouseenter"));
  assert.equal(get("overlay").hidden, false);
  assert.equal(get("overlay").children[0].children[1].disabled, true);
});

test("a Back hint from an overlay disappears as soon as the overlay closes", () => {
  const { get } = review({
    Home: [link("open-overlay", "Sheet")],
    Sheet: [link("prev-screen"), link("close-overlay", undefined, "click", 1)],
  });
  assert.equal(get("status").textContent, "");
  get("hotspots").children[0].click();
  assert.match(get("status").textContent, /no previous page/i);
  get("overlay").children[0].querySelectorAll("button")[1].click();
  assert.equal(get("overlay").hidden, true);
  assert.equal(get("status").textContent, "");
});

test("only active delayed actions run at the start of history", () => {
  const { get, timers } = review({
    Home: [link("prev-screen", undefined, "after-delay"), link("navigate", "Next", "after-delay", 1)],
    Next: [link("prev-screen", undefined, "after-delay")],
  });
  assert.equal(timers.size, 1);
  timers.keys().next().value();
  assert.equal(get("title").textContent, "Next");
  assert.equal(timers.size, 1);
  timers.keys().next().value();
  assert.equal(get("title").textContent, "Home");
});

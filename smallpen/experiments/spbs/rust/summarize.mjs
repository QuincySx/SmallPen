import { readFileSync, writeFileSync } from "node:fs";
import assert from "node:assert/strict";
const dir = new URL("../../../dist/spbs-rust/", import.meta.url);
function median(a) {
  if (a.every((x) => x === null)) return null;
  assert.ok(a.every(Number.isFinite));
  return a.sort((x, y) => x - y)[Math.floor(a.length / 2)];
}
function merge(a) {
  if (a[0] === null || typeof a[0] !== "object") return median(a);
  return Object.fromEntries(
    Object.keys(a[0]).map((k) => [k, merge(a.map((x) => x[k]))]),
  );
}
const results = [10000, 100000, 500000, 1000000].map((n) =>
  merge(
    [1, 2, 3].map((i) => {
      const get = (k) =>
        JSON.parse(readFileSync(new URL(`${k}-${i}-${n}.json`, dir)));
      const e = get("engine"),
        objects = get("objects"),
        u = get("upload");
      for (const size of [e.size, objects.size, u.n]) assert.equal(size, n);
      e.wasm.startUs = e.wasm.compile + e.wasm.alloc + e.wasm.firstUpload;
      const [[copyMs, applyMs], ...warm] = u.samples;
      return {
        ...e,
        objects,
        renderer: {
          linear: u.linear,
          bytes: u.bytes,
          copyMs,
          applyMs,
          repeatCopyMs: median(warm.map((x) => x[0])),
          repeatApplyMs: median(warm.map((x) => x[1])),
          oneUs: u.oneUs,
        },
      };
    }),
  ),
);
writeFileSync(
  new URL("summary.json", dir),
  JSON.stringify(results, null, 2) + "\n",
);

const report = [
  "# SPBS benchmark",
  "",
  "Medians of three independent processes per size and benchmark. Hot engine timings use nine warmed samples per process. See the experiment README for scope. Each row uses synthetic rectangles with five numeric fields.",
];
function table(title, labels, values, digits = 3) {
  report.push(
    "",
    "## " + title,
    "",
    "| Nodes | " + labels.join(" | ") + " |",
    "|" + " ---: |".repeat(labels.length + 1),
  );
  for (const e of results)
    report.push(
      "| " +
        e.size +
        " | " +
        values(e)
          .map((x) => (x == null ? "—" : x.toFixed(digits)))
          .join(" | ") +
        " |",
    );
}
for (const [key, label] of [
  ["sum", "Sum widths"],
  ["hidden", "Count zero opacity"],
  ["move", "Move all X coordinates"],
]) {
  table(
    label + " (ms)",
    ["JS objects", "JS SPBS", "Native Rust", "Rust WASM"],
    (e) => [e.objects, e.js, e.native, e.wasm].map((v) => v[key] / 1000),
  );
}
for (const [key, label] of [
  ["read", "Read one width"],
  ["single", "Change one X coordinate"],
  ["pack", "Pack all renderer batches"],
]) {
  table(label + " (µs)", ["JS SPBS", "Native Rust", "Rust WASM"], (e) =>
    [e.js, e.native, e.wasm].map((v) => v[key]),
  );
}
table(
  "Initialization from prepared input (ms)",
  [
    "JSON decode + parse",
    "Native clone",
    "WASM compile + allocate + copy",
    "WASM warm reload",
  ],
  (e) =>
    [e.objects.init, e.native.init, e.wasm.startUs, e.wasm.reload].map(
      (x) => x / 1000,
    ),
);
table(
  "Storage and allocation (decimal MB)",
  [
    "JSON input",
    "JS objects retained",
    "SPBS input",
    "WASM linear",
    "WASM with batch",
    "Native peak RSS",
    "Renderer linear",
  ],
  (e) =>
    [
      e.objects.bytes,
      e.objects.retained,
      e.bytes,
      e.linear,
      e.linearWithUpload,
      e.nativeRSS,
      e.renderer.linear,
    ].map((x) => (x == null ? null : x / 1e6)),
);
report.push(
  "",
  "These measures have different scopes. Linear memory is capacity, not process RSS. Object retention excludes input. Renderer memory belongs to a separate instance.",
);
table(
  "Headless renderer, excluding paint",
  [
    "Batch MB",
    "First copy ms",
    "First apply ms",
    "Repeat copy ms",
    "Repeat apply ms",
    "One edit through apply µs",
  ],
  (e) => {
    const r = e.renderer;
    return [
      r.bytes / 1e6,
      r.copyMs,
      r.applyMs,
      r.repeatCopyMs,
      r.repeatApplyMs,
      r.oneUs,
    ];
  },
);
report.push(
  "",
  "Batch copies include allocation. Full apply excludes packing. The single edit includes execution, packing, transfer and apply after initial load. Full and single updates cover different amounts of work.",
);
writeFileSync(new URL("README.md", dir), report.join("\n") + "\n");

import assert from "node:assert/strict";
import {
  appendFile,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { frontendJsPath } from "../scripts/copy-frontend.mjs";
import { runDesktopProcess } from "./run-desktop-process.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const platformApp =
  process.platform === "darwin" ? "SmallPen.app" : "SmallPen-Windows-x64";
const benchmark = process.argv.includes("--benchmark");
const app =
  process.argv.slice(2).find((arg) => arg !== "--benchmark") ??
  join(root, "apps/desktop/dist", platformApp);
const resources =
  process.platform === "darwin"
    ? join(app, "Contents/Resources")
    : join(app, "resources");
const js = frontendJsPath(
  await readFile(
    join(resources, "frontend/resources/public/index.html"),
    "utf8",
  ),
);
if (benchmark)
  assert.notEqual(js, "js", "Benchmarks require a versioned release build");
const executable =
  process.platform === "darwin"
    ? join(app, "Contents/MacOS/SmallPen")
    : join(app, "SmallPen.exe");
const parent = await mkdtemp(join(tmpdir(), "smallpen-electron-smoke-"));
const evidence =
  process.env.SMALLPEN_SMOKE_EVIDENCE ?? join(parent, "evidence");
await mkdir(evidence, { recursive: true });
const fixture = join(parent, "Round trip.smallpen");
await cp(join(root, "test/fixtures/roundtrip.smallpen"), fixture, {
  recursive: true,
});

const samples = [];
try {
  const cases = Array.from({ length: benchmark ? 5 : 1 }, (_, i) =>
    ["home", "penpot"].map((ui) => ({ ui, id: i ? `${ui}-${i + 1}` : ui })),
  ).flat();
  for (const { ui, id } of cases) {
    const report = join(evidence, `${id}.json`);
    const log = join(evidence, `${id}.log`);
    const result = await runDesktopProcess(
      executable,
      ui === "home" ? ["--smoke-home"] : ["--smoke", fixture],
      {
        log,
        env: {
          ...process.env,
          SMALLPEN_APPLICATION_STATE_PATH: join(parent, `${id}-state.json`),
          SMALLPEN_SMOKE_PROFILE: join(parent, `${id}-profile`),
          SMALLPEN_SMOKE_REPORT: report,
        },
      },
    );
    const output = await readFile(log, "utf8");
    if (result.timedOut)
      throw new Error(`${ui}: App timed out after 120 seconds\n${output}`);
    assert.equal(
      result.code,
      0,
      `${ui}: App exited with signal ${result.signal}\n${output}`,
    );
    const data = JSON.parse(await readFile(report));
    assert.equal(data.status, "ready", JSON.stringify(data));
    assert.equal(data.ui, ui);
    assert.ok(
      data.settledMs >= data.startupMs,
      "editor released its unload guard",
    );
    assert.ok(data.metrics.some(({ type }) => type === "Tab"));
    assert.equal(
      data.workerRequests,
      ui === "home" ? 0 : 1,
      "worker loads once on demand",
    );
    assert.equal(data.fontPreviewLoaded, false, "font previews load on demand");
    assert.ok(
      data.metrics.some((m) => m.localService && m.pid === data.servicePid),
    );
    await assert.rejects(
      fetch(new URL("/health", data.url), {
        signal: AbortSignal.timeout(1000),
      }),
    );
    assert.throws(() => process.kill(data.servicePid, 0), { code: "ESRCH" });
    const tab = data.metrics.find(({ type }) => type === "Tab");
    samples.push({
      ui,
      startupMs: data.startupMs,
      rssKiB: tab.memory.workingSetSize,
      peakKiB: tab.memory.peakWorkingSetSize,
      cpuSeconds: tab.cpu.cumulativeCPUUsage,
    });
    if (process.env.GITHUB_STEP_SUMMARY && id === ui) {
      const rows = data.metrics.map(({ type, localService, cpu, memory }) =>
        [
          localService ? "Local service" : type,
          cpu.cumulativeCPUUsage.toFixed(2),
          Math.round(memory.workingSetSize / 1024),
          Math.round(memory.peakWorkingSetSize / 1024),
        ].join(" | "),
      );
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        [
          `### Desktop / ${ui} (${data.startupMs} ms to ready)`,
          "",
          "Process | CPU seconds | Working set (MiB) | Peak (MiB)",
          "--- | ---: | ---: | ---:",
          ...rows,
          "",
          "",
        ].join("\n"),
      );
    }
    console.log(JSON.stringify(data));
  }
  if (benchmark) {
    const rows = [
      "### Renderer medians across five fresh profiles",
      "",
      "Screen | Ready (ms) | Working set (MiB) | Peak (MiB) | CPU seconds",
      "--- | ---: | ---: | ---: | ---:",
    ];
    for (const ui of ["home", "penpot"]) {
      const median = (key) =>
        samples
          .filter((s) => s.ui === ui)
          .map((s) => s[key])
          .sort((a, b) => a - b)[2];
      rows.push(
        [
          ui,
          median("startupMs"),
          Math.round(median("rssKiB") / 1024),
          Math.round(median("peakKiB") / 1024),
          median("cpuSeconds").toFixed(2),
        ].join(" | "),
      );
    }
    const summary = rows.join("\n") + "\n\n";
    console.log(summary);
    await writeFile(
      join(evidence, "benchmark.json"),
      JSON.stringify({ js, samples }, null, 2),
    );
    if (process.env.GITHUB_STEP_SUMMARY)
      await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  await writeFile(
    join(evidence, "result.json"),
    JSON.stringify({ status: "passed" }),
  );
  console.log(JSON.stringify({ status: "passed", app, evidence }));
} catch (error) {
  await writeFile(
    join(evidence, "result.json"),
    JSON.stringify({ status: "failed", error: error.stack }),
  );
  console.error(error);
  console.error(`Evidence retained at ${evidence}`);
  process.exitCode = 1;
}

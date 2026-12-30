import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { SmallPenError } from "@smallpen/core";
import { exportHtmlReview } from "@smallpen/local-package";
import { selectedDesign, themeSettings } from "../design-output.mjs";
import { renderHtmlReviewPage } from "../html-render.mjs";
import { designArgs, flag, numberOption, option } from "../lib/args.mjs";
import { designCommand, sheetDesign } from "../lib/design.mjs";
import { readOutputJson } from "../lib/delivery-files.mjs";
import { recordReviewWrite, terminalProgress } from "../lib/output.mjs";
import { readWithDesignWarnings, resolveNamedTarget, storedNodesOf, tokenWorkspace } from "../lib/workspace.mjs";
import { draftArgs, withDraft } from "./check.mjs";

// Older reviews predate the scale field. Never infer it from image sizes
// or use a manifest alone to claim that the files are intact.
function existingReview(manifest) {
  if (manifest?.format !== "smallpen-html-review" || manifest.formatVersion !== 1 ||
      manifest.entrypoint !== "index.html" || !Array.isArray(manifest.pages) || !manifest.pages.length ||
      typeof manifest.revision !== "string" || !/^[0-9a-f]{64}$/i.test(manifest.revision)) return {};
  const { page, platform, canvas } = manifest.scope ?? {};
  let existingScope;
  if (typeof page === "string" && page && canvas === undefined && (platform === undefined || typeof platform === "string"))
    existingScope = { page, platform };
  else if (typeof canvas === "string" && canvas && page === undefined && platform === undefined)
    existingScope = { canvas };
  else return {};
  const themes = manifest.pages[0]?.selection?.themes;
  const consistent = Array.isArray(themes) && themes.every(theme => typeof theme === "string" && theme.trim()) &&
    manifest.pages.every(page => {
      const selected = page?.selection?.themes;
      return Array.isArray(selected) && selected.length === themes.length &&
        selected.every((theme, index) => theme === themes[index]);
    });
  return {
    existingRevision: manifest.revision,
    existingScope,
    ...(consistent ? { existingThemes: themes } : {}),
    ...(Number.isFinite(manifest.scale) && manifest.scale > 0 ? { existingScale: manifest.scale } : {}),
  };
}

async function htmlExportCommand(workspace, args) {
  const scale = numberOption(args, "--scale") ?? 1;
  const selection = themeSettings(workspace).selection;
  const review = await exportHtmlReview(workspace, {
    output: option(args, "--output"), page: option(args, "--page"),
    canvas: option(args, "--canvas"), platform: option(args, "--platform"), scale,
    progress: terminalProgress("exporting"), onWrite: recordReviewWrite,
  }, async target => {
    const design = selectedDesign(workspace, {
      screenId: target.screenId, presentationId: target.presentationId,
    });
    return renderHtmlReviewPage(workspace, design, {
      scale, stored: storedNodesOf(workspace, design.selection),
    });
  }).catch(async error => {
    if (error.code === "unknown_canvas" && error.details.canvases?.length === 0)
      throw new SmallPenError(error.code, "No canvas is available. Add a page before exporting.", error.details);
    if (error.code !== "review_output_exists") throw error;
    error.details.requestedThemes = selection.themes;
    const { output } = error.details;
    const directory = await lstat(output).catch(() => undefined);
    if (directory?.isDirectory()) {
      const manifest = await readOutputJson(join(output, "manifest.json"));
      Object.assign(error.details, existingReview(manifest));
    }
    throw error;
  });
  return { ...review, selection };
}

// export names its target as view does; the engines take the IDs those
// names stand for. Undefined when a draft failed its check (already printed).
export async function exportCommand(packagePath, args) {
  // --draft: a page kept outside the package, drawn for review.
  let draft;
  if (option(args, "--draft") !== undefined) {
    const prepared = await draftArgs(packagePath, args);
    if (prepared.stop) return undefined;
    ({ draft, args } = prepared);
  }
  const format = option(args, "--format");
  if (format === "html") {
    const unsupported = ["--component", "--variant", "--element", "--base64", "--evidence", "--locale"]
      .filter(name => flag(args, name));
    if (unsupported.length)
      throw new SmallPenError("unsupported_html_export_option", "HTML exports whole page versions; remove incompatible selectors/output flags", { options: unsupported });
  } else if (flag(args, "--canvas"))
    throw new SmallPenError("unsupported_canvas_export_format", "--canvas exports an HTML review; use --format html, or view --canvas for other canvas outputs");
  else if (format !== "png") {
    if (flag(args, "--evidence")) throw new SmallPenError("missing_png_format", "--evidence requires --format png");
    if (flag(args, "--base64")) throw new SmallPenError("missing_png_format", "--base64 requires --format png");
  }
  const result = await readWithDesignWarnings(packagePath, async snapshot => {
    const workspace = await tokenWorkspace(packagePath, args, snapshot);
    return format === "html" ? htmlExportCommand(workspace, args) : exportSelection(packagePath, args, workspace);
  });
  return withDraft(result, draft);
}

async function exportSelection(packagePath, args, workspace) {
  const { ids, target, sheet } = await resolveNamedTarget(packagePath, args, { snapshot: workspace });
  // Whole components use the same variant sheet and names as view.
  let design;
  if (sheet?.set.variants.length > 1 && ["png", "wireframe"].includes(option(args, "--format") ?? "wireframe")) {
    const { set } = sheet;
    if (set.visibility && set.visibility !== "public") target.visibility = set.visibility;
    if (set.deprecated) target.deprecated = set.deprecated;
    design = await sheetDesign(args, workspace, { sets: [sheet], allVariants: true }, target);
  } else {
    args = [...args, ...ids];
  }
  const exported = await designCommand(packagePath, args, design, workspace, target);
  if (target && exported.issueCount > 0 && !(design && exported.inspection)) {
    const scoped = target.platform && !flag(args, "--platform") ? ["--platform", target.platform] : [];
    exported.nextOperations = [{
      operation: "smallpen.view",
      argv: ["view", packagePath, "--as", ...(design ? ["wireframe", "--full"] : ["issues"]), ...scoped, ...designArgs(args)],
    }];
  }
  return target ? { target, ...exported } : exported;
}

import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  canvasLayout,
  createSemanticTree,
  findComponent,
  findPage,
  findPresentation,
  findVariant,
  projectScreen,
  SmallPenError,
  variantLabel,
} from "@smallpen/core";
import { themeSettings } from "../design-output.mjs";
import { artifactPath, outputEntryName } from "../result-files.mjs";
import { flag, lookPass, numberOption, option, options, pagination, withoutOptions } from "../lib/args.mjs";
import { designCommand, issueSummary, sheetDesign } from "../lib/design.mjs";
import { packageOwners, screensOf } from "../lib/design-helpers.mjs";
import { pageItems, publishOutputs } from "../lib/output.mjs";
import { validateCommand } from "../lib/validate.mjs";
import {
  componentElementForRead,
  effectiveTokenSelection,
  elementCheckScope,
  optionValuesFor,
  packageNameIssues,
  pageElementForRead,
  readWithDesignWarnings,
  tokenSelector,
  tokenWorkspace,
} from "../lib/workspace.mjs";
import { draftArgs, withDraft } from "./check.mjs";

// Undefined when a draft failed its check (already printed).
export async function viewCommand(packagePath, args) {
  // --draft: a page kept outside the package, drawn for review.
  let draft;
  if (option(args, "--draft") !== undefined) {
    const prepared = await draftArgs(packagePath, args);
    if (prepared.stop) return undefined;
    ({ draft, args } = prepared);
  }
  return withDraft(await lookCommand(packagePath, args), draft);
}

// Offsets carry over only when both formats page the same collection.
function lookAgain(args, as, version) {
  const drop = ["--as", "--output", "--scale"];
  if (version || as !== "wireframe" || !flag(args, "--pages")) drop.push("--limit", "--offset");
  let out = withoutOptions(args, ["--json", "--stdout"], drop);
  if (version) {
    const { screen, presentation } = version;
    out = withoutOptions(out, ["--pages"], ["--platform"]);
    out.push("--page", screen.name, "--platform", presentation.platform ?? presentation.name);
  }
  if (as === "issues" && (flag(args, "--tokens") || flag(args, "--token"))) as = "text";
  return [{ argv: [...out, "--as", as, "--json"], operation: "smallpen.view" }];
}

// Never alternate two completed reads. Only suggest another issue query
// when it advances this selection to a page the caller has not read.
function nextIssues(args, page) {
  if (!page?.hasMore) return [];
  const out = withoutOptions(args, ["--json", "--stdout"], ["--limit", "--offset"]);
  return [{ operation: "smallpen.view", argv: [
    ...out, "--offset", String(page.offset + page.limit), "--limit", String(page.limit), "--json",
  ] }];
}

// Collection views historically returned all items unless explicitly paged.
function collectionPage(items, args, unit) {
  if (!flag(args, "--limit") && !flag(args, "--offset")) return { items };
  const result = pageItems(items, pagination(args));
  return { items: result.items, page: { unit, ...result.page } };
}

// A directory can hold several batches of the same selection. Only
// numbers beyond the entire selection are known to be outside it.
async function unselectedPageFiles(directory, total) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) return [];
    throw error;
  }
  return entries.filter((entry) => {
    const match = /^page-(\d{4}|[1-9]\d{4,})\.png$/i.exec(entry.name);
    return entry.isFile() && match && Number(match[1]) > total &&
      outputEntryName(directory, entry.name) === `page-${match[1]}.png`;
  }).map((entry) => join(directory, entry.name)).sort();
}

// Every view reads the same way: what it shows is in text, whether an
// outline, a spec or a wireframe.
function lookResult(target, result, args, as) {
  const {
    nextOperations: _next,
    outline,
    wireframe,
    format: _format,
    ...rest
  } = result;
  return {
    target,
    as,
    ...(outline !== undefined ? { text: outline } : wireframe !== undefined ? { text: wireframe } : {}),
    ...rest,
    nextOperations: as === "issues" ? nextIssues(args, result.page) : lookAgain(args, "issues"),
  };
}

async function lookAt(context, ids, target, source) {
  const { packagePath, args, resolution, workspace } = context;
  const as = option(args, "--as") ?? "text";
  const pass = lookPass(args);
  if (as === "issues") {
    const report = flag(args, "--full")
      ? lookResult(target, await validateCommand(packagePath, ["validate", packagePath, ...ids, ...pass], { resolution }), args, as)
      : await lookIssues(context, [{ ids, where: target.page ?? target.component ?? "design" }], target);
    return { ...report, ...elementCheckScope(args, source) };
  }
  const argv =
    as === "png"
      ? ["export", packagePath, ...ids, "--format", "png", ...pass]
      : ["view", packagePath, ...ids, "--format", as === "wireframe" || as === "spec" ? as : "outline", ...pass];
  return lookResult(target, await designCommand(packagePath, argv, undefined, workspace, target), args, as);
}

async function lookSheet(packagePath, args, workspace, part, target) {
  const as = option(args, "--as") ?? "text";
  if (part.tokens?.length === 0)
    throw new SmallPenError("empty_token_selection", "There are no Tokens to preview. Check tokens.css or choose a page with --page NAME.");
  if (part.sets && !part.sets.some(({ set }) => set.variants.length))
    throw new SmallPenError("empty_component_selection", "There are no components to preview. Use --page NAME for a page or --tokens for a Token sheet.");
  const design = await sheetDesign(args, workspace, part, target);
  const argv =
    as === "png"
      ? ["export", packagePath, "--format", "png", ...lookPass(args)]
      : ["view", packagePath, "--format", "wireframe", ...lookPass(args)];
  const result = lookResult(target, await designCommand(packagePath, argv, design, workspace), args, as);
  const missing = design.projection.preview?.components.filter((component) => component.shownVariants < component.totalVariants) ?? [];
  const retained = ["--theme", "--locale", "--scale"].flatMap((name) =>
    options(args, name).flatMap((value) => [name, value]),
  );
  if (flag(args, "--full")) retained.push("--full");
  // --as issues checks instances, not the sheet's own labels and layout.
  // The full wireframe includes the inspection of exactly this sheet.
  const inspect = result.issueCount > 0 && !result.inspection
    ? lookAgain([...args, "--full"], "wireframe") : [];
  result.nextOperations = [...inspect, ...missing.map(({ component }) => ({
    operation: "smallpen.view",
    argv: ["view", packagePath, "--component", component, "--as", as, ...retained, "--json"],
  })), ...(result.issueCount > 0 ? [] : result.nextOperations)];
  return result;
}

// Views keep the same check scope and receipt as validate. One workspace
// snapshot and one runner serve all targets, including compact replies.
async function lookIssues({ packagePath, args, resolution }, targets, target, extra = []) {
  const report = await validateCommand(
    packagePath,
    ["validate", packagePath, ...lookPass(args)],
    { targets, extraIssues: extra, resolution },
  );
  return {
    ...report,
    target,
    as: "issues",
    checked: report.coverage.targetCount,
    checkedGroups: targets.length,
    nextOperations: nextIssues(args, report.page),
  };
}

function lookComponentSets(workspace) {
  const sets = [];
  for (const owner of packageOwners(workspace))
    for (const set of owner.domain.componentSets.values())
      if (!sets.some((item) => item.set.id === set.id)) sets.push({ owner, set });
  return sets;
}

// Top-level element names of a Presentation, in reading order.
function topElements(presentation) {
  const root = presentation.nodes[presentation.rootId];
  const children = [...(root?.children ?? [])];
  if (root?.layout === "flex") children.reverse();
  return children.map((id) => presentation.nodes[id]?.name).filter(Boolean);
}

function componentLine({ set }) {
  const axes = set.axes.map((axis) => `${axis.name}: ${axis.domain.join("|")}`);
  return [set.name, ...axes, `${set.variants.length} variant${set.variants.length === 1 ? "" : "s"}`].join(" · ");
}

function pageLines(screen, presentations) {
  const versions = presentations.map((presentation) => {
    const root = presentation.nodes[presentation.rootId];
    return `${presentation.platform ?? presentation.name} ${Math.round(root?.width ?? 0)}×${Math.round(root?.height ?? 0)}`;
  });
  const base =
    presentations.find(({ id }) => id === screen.basePresentationId) ?? presentations[0];
  return [
    `${screen.name} — ${versions.join(", ")}`,
    ...(base ? [`  ${topElements(base).join(", ") || "(empty)"}`] : []),
  ];
}

function formatTokenValue(value) {
  if (typeof value !== "string" || !value || value.trim() !== value || /[\r\n\t"]/.test(value)) return JSON.stringify(value);
  return value;
}

async function lookTokens(packagePath, args, workspace, prefix) {
  const as = option(args, "--as") ?? "text";
  const target = prefix ? { token: prefix } : { tokens: "all" };
  if (as === "issues")
    throw new SmallPenError(
      "issues_not_for_tokens",
      "Issues check the layout of pages and components; read Tokens with --as text, wireframe or png",
    );
  const { product } = workspace;
  const context = {};
  const { items, effective, warning } = effectiveTokenSelection(workspace, { context, prefix });
  if (warning && !items.length && (prefix || as !== "text")) {
    const { code, message, ...details } = warning;
    throw new SmallPenError(code, message, details);
  }
  items.sort((left, right) => left.token.path.localeCompare(right.token.path, "en", { numeric: true }));
  if (prefix && items.length === 0)
    throw new SmallPenError("unknown_token", `No Token named ${prefix} or under it`, {
      prefixes: [
        ...new Set(
          effective.map(
            (item) => item.token.path.split(/[.-]/)[0],
          ),
        ),
      ],
    });
  if (as !== "text") {
    const sheet = await lookSheet(packagePath, args, workspace, { tokens: items }, target);
    if (warning) sheet.warnings = [warning, ...(sheet.warnings ?? [])];
    return sheet;
  }
  const visible = collectionPage(items, args, "tokens");
  const values = optionValuesFor(workspace, visible.items, context);
  const byType = new Map();
  for (const item of visible.items) {
    if (!byType.has(item.token.type)) byType.set(item.token.type, []);
    byType.get(item.token.type).push(item);
  }
  const width = Math.max(0, ...visible.items.map((item) => item.token.path.length));
  const lines = [];
  for (const [type, members] of byType) {
    lines.push(`${type} (${members.length})`);
    for (const item of members) {
      const others = Object.entries(values.get(item.token.path) ?? {}).map(
        ([option, value]) => `${option} ${formatTokenValue(value)}`,
      );
      lines.push(
        `  ${item.token.path.padEnd(width)}  ${formatTokenValue(item.value)}${others.length ? `   ${others.join(" · ")}` : ""}`,
      );
    }
  }
  return {
    target,
    as,
    selection: themeSettings(workspace).selection,
    tokenCount: items.length,
    ...(warning ? { warnings: [warning] } : {}),
    page: visible.page,
    revision: product.revision,
    text: !items.length && !visible.page ? "(no Tokens)" : lines.join("\n"),
    nextOperations: items.length ? [{
      operation: "smallpen.token.list",
      argv: ["token", "list", packagePath, ...withoutOptions(args.slice(2),
        ["--tokens", "--stdout", "--json"], ["--as", "--limit", "--offset"]), "--json"],
    }] : [],
  };
}

// A whole canvas: every board where the canvas layout puts it, as one tree.
async function lookCanvas(context, name) {
  const { packagePath, args, workspace } = context;
  const as = option(args, "--as") ?? "text";
  const { product, foundation, libraries } = workspace;
  const layout = canvasLayout(product.manifest, product.entries, product.runtime);
  const canvas = layout.find((item) => item.name.toLowerCase() === String(name).trim().toLowerCase());
  if (!canvas)
    throw new SmallPenError("unknown_canvas", `No canvas ${name}`, { canvases: layout.map((item) => item.name) });
  const screens = new Map(product.manifest.entries.screens.map((entry) => [product.entries[entry].id, product.entries[entry]]));
  const target = { canvas: canvas.name, boards: canvas.boards.length };
  if (as === "issues")
    return lookIssues(context, canvas.boards.map((board) => ({
      ids: ["--screen-id", board.screenId, "--presentation-id", board.presentationId],
      where: `${screens.get(board.screenId).name} (${board.platform})`,
    })), target);
  if (as === "text") {
    const flows = [];
    for (const board of canvas.boards) {
      let flow = flows.find((item) => item.name === board.flow);
      if (!flow) flows.push((flow = { name: board.flow, rows: new Map() }));
      if (!flow.rows.has(board.platform)) flow.rows.set(board.platform, []);
      flow.rows.get(board.platform).push(`${screens.get(board.screenId).name} ${Math.round(board.width)}×${Math.round(board.height)}`);
    }
    // Left to right; links between pages are flow list's.
    const lines = [`${canvas.name}`];
    for (const flow of flows) {
      lines.push(`  ${flow.name ? `${flow.name} row` : "Other pages"}`);
      for (const [platform, pages] of flow.rows) lines.push(`    ${platform}: ${pages.join(", ")}`);
    }
    return { target, as, text: lines.join("\n"), nextOperations: lookAgain(args, "png") };
  }
  const nodes = {};
  const roots = [];
  for (const board of canvas.boards) {
    const projected = projectScreen(product, board.screenId, {
      foundation,
      libraries,
      presentationId: board.presentationId,
    });
    const prefix = `${board.presentationId}::`;
    for (const [id, node] of Object.entries(projected.nodes))
      nodes[prefix + id] = { ...node, id: prefix + id, children: (node.children ?? []).map((child) => prefix + child) };
    const presentation = screens.get(board.screenId).presentations.find(({ id }) => id === board.presentationId);
    for (const root of Array.isArray(presentation.rootIds) ? presentation.rootIds : [presentation.rootId]) {
      const node = nodes[prefix + root];
      if (!node) continue;
      node.x = (node.x ?? 0) + board.dx;
      node.y = (node.y ?? 0) + board.dy;
      roots.push(prefix + root);
    }
  }
  const width = Math.max(1, ...roots.map((id) => nodes[id].x + nodes[id].width)) + 80;
  const height = Math.max(1, ...roots.map((id) => nodes[id].y + nodes[id].height)) + 80;
  for (const id of roots) Object.assign(nodes[id], { x: nodes[id].x + 40, y: nodes[id].y + 40 });
  nodes.canvas_root = {
    children: roots, fills: [{ color: "#e8e9ea", type: "solid" }], height, id: "canvas_root",
    name: canvas.name, type: "FRAME", visible: true, width, x: 0, y: 0,
  };
  const projection = { context: {}, diagnostics: [], nodes, rootId: "canvas_root" };
  const design = {
    projection,
    tree: createSemanticTree(product, projection),
    selection: { canvas: canvas.name, ...themeSettings(workspace).selection },
  };
  // A large canvas is scaled down to fit the renderer.
  const fit = Math.min(1, 8000 / Math.max(width, height));
  const scale = numberOption(args, "--scale") || fit;
  const argv =
    as === "png"
      ? ["export", packagePath, "--format", "png", "--scale", String(Math.min(scale, fit)), ...lookPass(args).filter((item, index, all) => item !== "--scale" && all[index - 1] !== "--scale")]
      : ["view", packagePath, "--format", "wireframe", ...lookPass(args)];
  return lookResult(target, await designCommand(packagePath, argv, design, workspace), args, as);
}

async function lookCommand(packagePath, args) {
  const as = option(args, "--as") ?? "text";
  const page = option(args, "--page");
  const component = option(args, "--component");
  const token = tokenSelector(option(args, "--token"));
  const canvasName = option(args, "--canvas");
  const targets =
    [page, component, token, canvasName].filter((value) => value !== undefined).length +
    ["--tokens", "--components", "--pages"].filter((name) => flag(args, name)).length;
  if (option(args, "--output") !== undefined && as !== "png") {
    const hint = as === "issues" ? "Capture the JSON reply with --json." : `Use export --format ${as} --output FILE for a page or component.`;
    throw new SmallPenError("unsupported_view_output", `view --output requires --as png. ${hint}`);
  }
  if (targets > 1)
    throw new SmallPenError(
      "too_many_view_targets",
      "Look at one thing per call: --page, --component, --token, --tokens, --components or --pages",
    );
  if (as === "spec" && page === undefined && component === undefined)
    throw new SmallPenError("missing_spec_target", "Choose one --page or --component for its specification; use --as text to navigate first");
  const needs = (name, parents, text) => {
    if (option(args, name) !== undefined && !parents.some((parent) => flag(args, parent)))
      throw new SmallPenError("incomplete_view_target", `${name} ${text}`);
  };
  needs("--variant", ["--component"], "needs --component");
  needs("--element", ["--page", "--component"], "needs --page or --component");
  needs("--platform", ["--page", "--pages"], "needs --page or --pages");
  // Keep target lookup, validation, rendering and the reply on one revision.
  return readWithDesignWarnings(packagePath, async (snapshot, resolution) => {
    const workspace = await tokenWorkspace(packagePath, args, snapshot);
    const context = { packagePath, args, workspace, resolution };
    const result = await lookSelection(context, { as, page, component, token, canvasName });
    if (as === "text" && !result.page && typeof result.text === "string") {
      const lines = collectionPage(result.text.split("\n"), args, "lines");
      if (lines.page) {
        result.text = lines.items.join("\n");
        result.page = lines.page;
      }
    }
    return { revision: workspace.product.revision, ...result };
  });
}

async function lookSelection(context, { as, page, component, token, canvasName }) {
  const { packagePath, args, workspace } = context;
  const { product, foundation, libraries } = workspace;

  if (canvasName !== undefined) return lookCanvas(context, canvasName);

  if (page !== undefined) {
    const screen = findPage(product, page);
    const element = option(args, "--element");
    if (as === "issues" && !element && !option(args, "--platform") && screen.presentations.length > 1)
      return lookIssues(context, [{ ids: ["--screen-id", screen.id, "--all"], where: screen.name }], { page: screen.name });
    const presentation = findPresentation(screen, option(args, "--platform"));
    const ids = ["--screen-id", screen.id, "--presentation-id", presentation.id];
    if (element !== undefined)
      ids.push("--node-id", pageElementForRead(workspace, screen, presentation, element));
    return lookAt(context, ids, {
      page: screen.name,
      platform: presentation.platform ?? presentation.name,
      ...(element !== undefined ? { element } : {}),
    }, screen);
  }

  if (component !== undefined) {
    const { owner, set } = findComponent(product, component, { foundation, libraries });
    const owned = owner === product ? [] : ["--package-id", owner.manifest.packageId];
    const variantText = option(args, "--variant");
    const element = option(args, "--element");
    // Reuse limits travel with the name: a private or deprecated component
    // says so, with its replacement.
    const limits = {
      ...(set.visibility && set.visibility !== "public" ? { visibility: set.visibility } : {}),
      ...(set.deprecated ? { deprecated: set.deprecated } : {}),
    };
    // The whole component: every variant on one sheet, issues in all of them.
    if (variantText === undefined && element === undefined) {
      const target = { component: set.name, variants: set.variants.length, ...limits };
      if (as === "png" || as === "wireframe")
        return lookSheet(packagePath, args, workspace, { sets: [{ owner, set }], allVariants: true }, target);
      if (as === "issues")
        return lookIssues(context, [{ ids: ["--component-id", set.id, ...owned, "--all"], where: set.name }], target);
    }
    const variant = findVariant(set, variantText);
    const label = variantLabel(set, variant);
    const ids = ["--component-id", set.id, ...owned, "--variant-id", variant.id];
    if (element !== undefined)
      ids.push("--node-id", componentElementForRead(workspace, owner, set, variant, element));
    return lookAt(context, ids, {
      component: set.name,
      ...(variantText !== undefined || element !== undefined ? { variant: label } : { variants: set.variants.length }),
      ...(element !== undefined ? { element } : {}),
      ...limits,
    }, set);
  }

  if (token !== undefined || flag(args, "--tokens"))
    return lookTokens(packagePath, args, workspace, token);

  const sets = lookComponentSets(workspace);
  const screens = screensOf(product);

  if (flag(args, "--components")) {
    const target = { components: sets.length };
    if (as === "png" || as === "wireframe")
      return lookSheet(packagePath, args, workspace, { sets }, target);
    if (as === "issues")
      return lookIssues(context, sets.map(({ owner, set }) => ({
        ids: ["--component-id", set.id, ...(owner === product ? [] : ["--package-id", owner.manifest.packageId]), "--all"],
        where: set.name,
      })), target);
    const visible = collectionPage(sets, args, "components");
    return {
      target,
      as,
      page: visible.page,
      text: !sets.length && !visible.page ? "(no components)" : visible.items.map(componentLine).join("\n"),
      nextOperations: sets.length ? lookAgain(args, "png") : [],
    };
  }

  if (flag(args, "--pages")) {
    const platform = option(args, "--platform");
    const versions = screens.flatMap((screen) => {
      if (platform === undefined && as === "issues")
        return screen.presentations.map(presentation => ({ screen, presentation }));
      if (platform === undefined) return [{ screen, presentation: findPresentation(screen) }];
      const presentation = screen.presentations.find((candidate) =>
        String(candidate.platform ?? candidate.name).toLowerCase() === platform.toLowerCase());
      return presentation ? [{ screen, presentation }] : [];
    });
    let platformWarning;
    if (platform !== undefined && !versions.length) {
      const platforms = [...new Set(screens.flatMap((screen) =>
        screen.presentations.map((item) => item.platform ?? item.name)))].sort();
      const message = platforms.length
        ? `No page has a ${platform} version. Available platforms: ${platforms.join(", ")}.`
        : "There are no pages in this package.";
      if (as !== "text") throw new SmallPenError("unknown_platform", message, { platform, platforms });
      platformWarning = { code: "unknown_platform", message, platform, platforms };
    }
    const target = { pages: versions.length };
    const idsOf = ({ screen, presentation }) => ["--screen-id", screen.id, "--presentation-id", presentation.id];
    const where = ({ screen, presentation }) => `${screen.name} (${presentation.platform ?? presentation.name})`;
    if (as === "issues")
      return lookIssues(context, versions.map((version) => ({ ids: idsOf(version), where: where(version) })), target);
    const visible = collectionPage(versions, args, "pages");
    const { selection } = themeSettings(workspace);
    const nextOperations = [];
    const findings = [];
    let issueCount = 0;
    const collectFindings = (version, result) => {
      issueCount += result.issueCount ?? 0;
      findings.push(...(result.issueSummary ?? []));
      // Page offsets do not select issues. A collection check would also
      // include platforms and pages that this batch did not preview.
      if (result.issueCount > 0 || visible.items.length === 1)
        nextOperations.push(...lookAgain(args, "issues", version));
    };
    if (as === "wireframe") {
      const parts = [];
      for (const version of visible.items) {
        const result = await designCommand(packagePath, ["view", packagePath, ...idsOf(version), "--format", "wireframe", ...lookPass(args)], undefined, workspace);
        collectFindings(version, result);
        parts.push(`== ${where(version)} ==\n${result.wireframe}`);
      }
      const text = parts.join("\n\n");
      return { target, as, selection, page: visible.page, text, issueCount, ...issueSummary(findings),
        lineCount: text ? text.split("\n").length : 0, nextOperations };
    }
    if (as === "png") {
      if (!versions.length) throw new SmallPenError("empty_page_selection", "There are no pages to export.");
      const output = option(args, "--output");
      const directory = output === undefined ? undefined : resolve(output);
      const start = (visible.page?.offset ?? 0) + 1;
      const files = visible.items.map((_, index) => directory === undefined
        ? artifactPath(`render-page-${start + index}`, "png")
        : join(directory, `page-${String(start + index).padStart(4, "0")}.png`));
      const pass = withoutOptions(lookPass(args), [], ["--output"]);
      const items = [];
      const warnings = [];
      await publishOutputs(workspace, files, async () => {
        if (directory && files.length) {
          const unselected = await unselectedPageFiles(directory, versions.length);
          if (unselected.length) warnings.push({
            code: "unselected_page_files", files: unselected,
            message: "These images fall outside the selected page range and were left untouched. Use items[].output for this batch.",
          });
        }
        for (const [index, version] of visible.items.entries()) {
          const file = files[index];
          const result = await designCommand(packagePath, [
            "export", packagePath, ...idsOf(version), "--format", "png", "--output", file, ...pass,
          ], undefined, workspace);
          collectFindings(version, result);
          items.push({ page: where(version), output: result.output, width: result.width, height: result.height,
            renderHash: result.renderHash, issueCount: result.issueCount });
          if (result.warnings) warnings.push(...result.warnings);
        }
      });
      return { target, as, selection, page: visible.page, items, issueCount, ...issueSummary(findings), ...(warnings.length ? { warnings } : {}),
        revision: product.revision, nextOperations };
    }
    return {
      target,
      as,
      page: visible.page,
      text: !versions.length && !visible.page ? "(no pages)" : visible.items.flatMap(({ screen, presentation }) =>
        pageLines(screen, platform === undefined ? screen.presentations : [presentation])).join("\n"),
      ...(platformWarning ? { warnings: [platformWarning] } : {}),
      nextOperations: visible.items.length
        ? lookAgain(args, "wireframe", visible.page && visible.items.length === 1 ? visible.items[0] : undefined) : [],
    };
  }

  // Nothing named: the whole package.
  const target = { package: product.manifest.name ?? product.manifest.packageId };
  if (as === "png" || as === "wireframe")
    return lookSheet(packagePath, args, workspace, { sets }, { ...target, components: sets.length });
  if (as === "issues")
    return lookIssues(context, [
      ...screens.map((screen) => ({ ids: ["--screen-id", screen.id, "--all"], where: screen.name })),
      ...sets.map(({ owner, set }) => ({
        ids: ["--component-id", set.id, ...(owner === product ? [] : ["--package-id", owner.manifest.packageId]), "--all"],
        where: set.name,
      })),
    ], target, packageNameIssues(workspace));
  const { items: tokens, warning } = effectiveTokenSelection(workspace);
  const types = new Map();
  for (const item of tokens) types.set(item.token.type, (types.get(item.token.type) ?? 0) + 1);
  // Keep paths exactly as --theme accepts them. Offer one concrete alternate
  // alongside the default check without enumerating every combination.
  const { groups } = themeSettings(workspace);
  const themes = groups.map((group) =>
    group.options
      .map((name) => name === group.default ? `${name} (default)` : name)
      .join(", "));
  const alternate = groups.map((group) => {
    const path = group.options.find((name) => name !== group.default && name !== group.selected);
    // The same path can exist in both the product and its Foundation.
    return group.options.indexOf(path) === group.options.lastIndexOf(path) ? path : undefined;
  }).find(Boolean);
  const selection = options(args, "--theme");
  const themeArgs = selection.flatMap(theme => ["--theme", theme]);
  const otherGroups = selection.filter(theme =>
    theme.split("/")[0].toLowerCase() !== alternate?.split("/")[0].toLowerCase());
  const nextView = (...target) => ({
    argv: ["view", packagePath, ...target, ...themeArgs, "--json"],
    operation: "smallpen.view",
  });
  const canvasLines = canvasLayout(product.manifest, product.entries, product.runtime).map((canvas) =>
    `${canvas.name} (${[...new Set(canvas.boards.map((board) => board.screenId))].length} pages, ${[...new Set(canvas.boards.map((board) => board.flow))].length} row${new Set(canvas.boards.map((board) => board.flow)).size === 1 ? "" : "s"})`);
  const lines = [
    `Themes: ${themes.join(" · ") || "none"}`,
    `Canvases: ${canvasLines.join(" · ") || "none"}`,
    `Tokens (${tokens.length}): ${[...types].map(([type, count]) => `${type} ${count}`).join(", ") || "none"}`,
    `Components (${sets.length}):`,
    ...sets.map((item) => `  ${componentLine(item)}`),
    `Pages (${screens.length}):`,
    ...screens.flatMap(screen => pageLines(screen, screen.presentations)).map((line) => `  ${line}`),
  ];
  return {
    target,
    as,
    text: lines.join("\n"),
    ...(warning ? { warnings: [warning] } : {}),
    nextOperations: [
      ...(tokens.length ? [nextView("--tokens")] : []),
      ...(sets.length ? [nextView("--components", "--as", "png")] : []),
      ...(screens.length ? [nextView("--pages", "--as", "issues")] : []),
      ...(alternate && screens.length ? lookAgain([
        "view", packagePath, ...(screens.length === 1 ? ["--page", screens[0].name] : ["--pages"]),
        ...otherGroups.flatMap(theme => ["--theme", theme]), "--theme", alternate,
      ], "issues") : []),
    ],
  };
}

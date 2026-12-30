import {
  defaultTokenWorkspace,
  duplicateNameIssues,
  elementPath,
  findComponent,
  findElement,
  findPage,
  findPresentation,
  findVariant,
  isTokenName,
  listEffectiveTokens,
  listTokenDefinitions,
  listTokenThemes,
  projectComponentVariant,
  projectScreen,
  selectTokenThemes,
  SmallPenError,
  staleInstanceDiagnostics,
  tokenOptionValues,
  variantLabel,
} from "@smallpen/core";
import { resolveWorkspace } from "@smallpen/local-package";
import { cssTokenArgument, parameterInput } from "../command-contract.mjs";
import { option, options } from "./args.mjs";
import { packageOwners, screenById } from "./design-helpers.mjs";

export async function readableWorkspace(packagePath) {
  return (await resolveWorkspace(packagePath)).workspace;
}

// Only files that could contain design references affect Token use counts.
// Keep every distinct correction, but bound the path examples in short replies.
export function ignoredDesignWarning(issues = []) {
  const hints = new Set();
  const files = [];
  let count = 0;
  let remaining = 640;
  for (const issue of issues) {
    if (issue.code !== "unknown_file" || !/^(pages|components)\//.test(issue.file) || !/\.(html|css)$/i.test(issue.file)) continue;
    hints.add(issue.message);
    count++;
    if (files.length >= 3) continue;
    const size = Buffer.byteLength(JSON.stringify(issue.file));
    if (size > remaining) continue;
    remaining -= size;
    files.push(issue.file);
  }
  if (!count) return undefined;
  const more = files.length < count ? " Run smallpen check for all ignored paths." : "";
  const message = [...hints].join(" ") + " Token use counts exclude ignored files." + more;
  return { code: "unknown_file", count, files, message };
}

export function withIgnoredDesignError(error, issues) {
  if (!(error instanceof SmallPenError)) return error;
  const warning = ignoredDesignWarning(issues);
  if (!warning) return error;
  const details = { ...error.details };
  if (details.warnings === undefined || Array.isArray(details.warnings))
    details.warnings = [...(details.warnings ?? []), warning];
  const message = error.message.replace(/\.$/, "");
  return new SmallPenError(error.code, `${message}. ${warning.message}`, details);
}

// Read the original snapshot once. Its non-enumerable warnings do not survive
// theme selection, and a second read could describe a different revision.
export async function readWithDesignWarnings(packagePath, read) {
  const resolution = await resolveWorkspace(packagePath);
  const issues = resolution.workspace.product.warnings;
  try {
    const reply = await read(resolution.workspace, resolution);
    const warning = ignoredDesignWarning(issues);
    return warning ? { ...reply, warnings: [...(reply.warnings ?? []), warning] } : reply;
  } catch (error) {
    throw withIgnoredDesignError(error, issues);
  }
}

export async function tokenWorkspace(packagePath, args = [], snapshot) {
  const workspace = snapshot ?? await readableWorkspace(packagePath);
  const themes = options(args, "--theme");
  const defaults = defaultTokenWorkspace(workspace);
  const selected = selectTokenThemes(defaults, themes);
  return {
    foundation: selected.foundation,
    libraries: workspace.libraries ?? [],
    product: selected.product,
    appSelection: {
      themes: listTokenThemes(workspace.product, workspace.foundation)
        .filter(({ active }) => active)
        .map(({ path }) => path),
    },
  };
}

export function workspaceRevisions(product, foundation, libraries = []) {
  return {
    ...(foundation ? { foundationRevision: foundation.revision } : {}),
    ...(libraries.length > 0
      ? {
          libraryRevisions: Object.fromEntries(
            libraries.map((library) => [
              library.manifest.packageId,
              library.revision,
            ]),
          ),
        }
      : {}),
    // A package is one directory: its revision is the revision; the
    // product/foundation pair only shows with a foundation.
    ...(foundation ? { productRevision: product.revision } : {}),
    revision: product.revision,
  };
}

// Instances, in the Package and its Foundation, whose variant selection
// matches no variant of their Component Set.
export function workspaceStaleInstances(resolution) {
  const {
    foundation,
    libraries = [],
    product,
  } = resolution.status === "ready" ? resolution.workspace : resolution;
  return [
    ...(foundation && foundation !== product
      ? [[foundation, { libraries }]]
      : []),
    [product, { foundation, libraries }],
  ].flatMap(([snapshot, options]) =>
    // The stored path and operation spell IDs; where and fix name the copy.
    // Selections and problems are keyed by axis IDs; variants lists them by name.
    staleInstanceDiagnostics(snapshot, options).map(({ path: _path, operationFix: _fix, problems: _problems, validSelections: _valid, selection: _selection, ...diagnostic }) => ({
      ...diagnostic,
      packageId: snapshot.manifest.packageId,
    })),
  );
}

// Names stored twice in the package (pages, components, canvases, theme
// options, assets, sibling elements); they cannot be edited by name.
export function packageNameIssues({ product, foundation }) {
  return duplicateNameIssues(product, { foundation: foundation !== product ? foundation : undefined });
}

// The stored nodes behind a selection (a page version or a variant): the
// projection draws copies but keeps their overrides only here.
export function storedNodesOf(workspace, selection = {}) {
  for (const snapshot of packageOwners(workspace)) {
    if (selection.screenId) {
      const screen = screenById(snapshot, selection.screenId);
      const presentation = screen?.presentations.find(({ id }) => id === (selection.presentationId ?? screen.basePresentationId));
      if (presentation) return presentation.nodes;
    }
    const set = selection.componentId && snapshot.domain.componentSets.get(selection.componentId);
    if (set) return (set.variants.find(({ id }) => id === selection.variantId) ?? set.variants[0]).nodes;
  }
  return {};
}

// What a design selection is, by name: page and platform, or component and
// variant, so a reply without IDs still says what was checked.
export function selectionNames({ product, foundation, libraries = [] }, selection = {}) {
  if (selection.screenId) {
    const screen = screenById(product, selection.screenId);
    const presentation = screen?.presentations.find(({ id }) => id === selection.presentationId);
    const nodes = selection.nodeId && presentation
      ? projectScreen(product, screen.id, { foundation, libraries, presentationId: presentation.id, context: selection.context }).nodes
      : undefined;
    return screen ? { page: screen.name, ...(presentation ? { platform: presentation.platform ?? presentation.name } : {}),
      ...(nodes ? { element: elementPath(nodes, presentation.rootId, selection.nodeId) || nodes[selection.nodeId]?.name } : {}) } : {};
  }
  if (selection.componentId) {
    for (const owner of [product, foundation, ...libraries].filter(Boolean)) {
      const set = owner.domain.componentSets.get(selection.componentId);
      if (!set) continue;
      const variant = set.variants.find(({ id }) => id === selection.variantId);
      const nodes = selection.nodeId && variant
        ? projectComponentVariant(product, variant, { owner, foundation, libraries, context: selection.context })
        : undefined;
      return { component: set.name, ...(variant ? { variant: variantLabel(set, variant) } : {}),
        ...(nodes ? { element: elementPath(nodes, variant.rootId, selection.nodeId) || nodes[selection.nodeId]?.name } : {}) };
    }
  }
  return {};
}

export function validationLabel(workspace, selection) {
  const named = selectionNames(workspace, selection);
  const parts = [named.page ?? named.component, named.platform ?? named.variant].filter(Boolean);
  const label = parts.length > 1 ? `${parts[0]} (${parts[1]})` : parts[0] ?? "design";
  return named.element ? `${label} / ${named.element}` : label;
}

// Parse a complete reference before filtering, even when the workspace is
// empty. Stripping individual delimiters could make a typo select real data.
export function tokenSelector(value) {
  if (value === undefined) return undefined;
  const text = value.trim();
  const css = /^var\(\s*(--[^()]+)\)$/.exec(text);
  const name = /^\{([^{}]+)\}$/.exec(text)?.[1] ?? text;
  if (css || text.startsWith("--")) {
    const variable = cssTokenArgument(css?.[1] ?? text);
    if (variable) return variable;
  } else if (!name.startsWith("--") && isTokenName(name)) return name;
  throw new SmallPenError(
    "invalid_token_selector",
    "Use a Token name or prefix with --token, such as color, color-ink, --color-ink, {color-ink} or var(--color-ink).",
    { field: "token", option: "--token", received: parameterInput(value) },
  );
}

// tokens.css names group with dashes (spacing-4 is under spacing).
export function tokenUnder(path, prefix) {
  return prefix === undefined || path === prefix || path.startsWith(`${prefix}-`) || path.startsWith(`${prefix}.`);
}

// The resolver returns only values it could compute. Compare the selection
// with the declared names before pagination so an inactive option or a broken
// alias cannot disappear without an explanation.
export function effectiveTokenSelection(workspace, { prefix, type, unused, context = {} } = {}) {
  const { product, foundation, libraries } = workspace;
  const matches = token => (!type || type === token.type) && tokenUnder(token.path, prefix) &&
    (!unused || !unused.get(token.path));
  const effective = listEffectiveTokens(product, { context, foundation, libraries });
  const items = effective.filter(item => matches(item.token));
  const resolved = new Set(items.map(item => item.token.path));
  const missing = new Set();
  for (const owner of packageOwners(workspace)) {
    for (const token of owner.domain.tokens.values()) {
      if (token.filePath !== "tokens.css" || (owner !== product && token.visibility !== "public")) continue;
      if (matches(token) && !resolved.has(token.path)) missing.add(token.path);
    }
  }
  if (!missing.size) return { items, effective };
  const themes = listTokenThemes(product, foundation).filter(theme => theme.active).map(theme => theme.path);
  const active = new Set();
  for (const owner of packageOwners(workspace)) {
    for (const { token, group, option } of listTokenDefinitions(owner)) {
      if (missing.has(token.name) && (!group || themes.includes(`${group}/${option}`))) active.add(token.name);
    }
  }
  const tokens = [...missing].sort();
  const unresolved = [...active].sort();
  const first = unresolved[0] ?? tokens[0];
  const message = `--${first}${tokens.length > 1 ? ` and ${tokens.length - 1} more` : ""} ${tokens.length > 1 ? "have" : "has"} no value under ${themes.join(", ") || "the default theme"}. Check the active definitions and aliases in tokens.css.`;
  return { items, effective, warning: { code: "missing_theme_value", tokens, themes, unresolved, message } };
}

// Each Token's value under the other theme options, where it differs.
export function optionValuesFor(workspace, items, context) {
  return tokenOptionValues(
    workspace.foundation ?? workspace.product,
    items.map((item) => ({ path: item.token.path, value: item.value })),
    (path) => {
      const selected = selectTokenThemes(workspace, [path]);
      return new Map(
        listEffectiveTokens(selected.product, {
          context,
          foundation: selected.foundation,
          libraries: workspace.libraries,
        }).map((item) => [item.token.path, item.value]),
      );
    },
  );
}

// Instances expose the descendants of their selected variants. Read their
// names in the same expanded tree that specifications and exports use.
export function pageElementForRead(workspace, screen, presentation, element, rootId = presentation.rootId) {
  const projection = projectScreen(workspace.product, screen.id, {
    presentationId: presentation.id,
    foundation: workspace.foundation,
    libraries: workspace.libraries,
  });
  return findElement(projection.nodes, rootId, element, screen.name, { allowRoot: true });
}

export function componentElementForRead(workspace, owner, set, variant, element) {
  const nodes = projectComponentVariant(workspace.product, variant, {
    owner: owner === workspace.product ? undefined : owner,
    foundation: workspace.foundation,
    libraries: workspace.libraries,
  });
  return findElement(nodes, variant.rootId, element, set.name, { allowRoot: true });
}

// Element lookup resolves a single tree in both check and view --as issues.
export function elementCheckScope(args, source) {
  if (option(args, "--element") === undefined) return {};
  if (source.presentations?.length > 1 && option(args, "--platform") === undefined)
    return { scopeNote: "--element checks one page version. Use --platform to select another, or omit --element to check the whole page across versions." };
  if (source.variants?.length > 1 && option(args, "--variant") === undefined)
    return { scopeNote: "--element checks one component variant. Use --variant to select another, or omit --element to check every variant." };
  return {};
}

// The IDs a page or component named as view names it stands for. With
// every, check all versions or variants unless narrowed to a single
// platform, variant or element. Element lookup needs one concrete tree.
export async function resolveNamedTarget(packagePath, args, { every = false, snapshot } = {}) {
  const page = option(args, "--page");
  const component = option(args, "--component");
  const element = option(args, "--element");
  if (page !== undefined && component !== undefined)
    throw new SmallPenError("too_many_view_targets", "Name one target: --page or --component");
  const needs = (name, parent) => {
    if (option(args, name) !== undefined && option(args, parent) === undefined)
      throw new SmallPenError("incomplete_view_target", `${name} needs ${parent}`);
  };
  needs("--platform", "--page");
  needs("--variant", "--component");
  if (element !== undefined && page === undefined && component === undefined)
    throw new SmallPenError("incomplete_view_target", "--element needs --page or --component");
  const workspace = snapshot ?? await readableWorkspace(packagePath);
  if (page !== undefined) {
    const screen = findPage(workspace.product, page);
    const platform = option(args, "--platform");
    if (every && platform === undefined && element === undefined)
      return { ids: ["--screen-id", screen.id, "--all"], target: { page: screen.name } };
    const presentation = findPresentation(screen, platform);
    return {
      ids: [
        "--screen-id", screen.id, "--presentation-id", presentation.id,
        ...(element !== undefined ? ["--node-id", pageElementForRead(workspace, screen, presentation, element)] : []),
      ],
      target: { page: screen.name, platform: presentation.platform ?? presentation.name, ...(element !== undefined ? { element } : {}) },
      ...(every ? elementCheckScope(args, screen) : {}),
    };
  }
  if (component !== undefined) {
    const lookups = {
      foundation: workspace.foundation !== workspace.product ? workspace.foundation : undefined,
      libraries: workspace.libraries ?? [],
    };
    const { owner, set } = findComponent(workspace.product, component, lookups);
    const owned = owner === workspace.product ? [] : ["--package-id", owner.manifest.packageId];
    const variantName = option(args, "--variant");
    const whole = variantName === undefined && element === undefined;
    const ids = ["--component-id", set.id, ...owned];
    const target = { component: set.name, ...(whole ? { variants: set.variants.length } : {}) };
    if (every && whole) return { ids: [...ids, "--all"], target };
    const variant = findVariant(set, variantName);
    if (!whole) target.variant = variantLabel(set, variant);
    ids.push("--variant-id", variant.id);
    if (element !== undefined) {
      ids.push("--node-id", componentElementForRead(workspace, owner, set, variant, element));
      target.element = element;
    }
    return {
      ids, target, ...(whole ? { sheet: { owner, set } } : {}),
      ...(every ? elementCheckScope(args, set) : {}),
    };
  }
  return { ids: [] };
}

import { readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  listTokenDefinitions,
  listTokenThemes,
  SmallPenError,
  tokenCssDeclaration,
  tokenTypeOfName,
  tokenUseCounts,
} from "@smallpen/core";
import { themeSettings } from "../design-output.mjs";
import { outputEntryName, tokenArtifactDirectory } from "../result-files.mjs";
import { parameterInput } from "../command-contract.mjs";
import { flag, fullWithoutPage, option, options, pagination, withoutOptions } from "../lib/args.mjs";
import { pageItems, publishOutputs, writeOutput } from "../lib/output.mjs";
import {
  effectiveTokenSelection,
  optionValuesFor,
  readWithDesignWarnings,
  tokenSelector,
  tokenUnder,
  tokenWorkspace,
  workspaceRevisions,
} from "../lib/workspace.mjs";

// Localized labels follow the environment unless --locale is given: any
// zh* locale selects the Chinese labels, everything else English.
function defaultLocale() {
  const source =
    process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
  return /^zh/i.test(source) ? "zh-TW" : "en";
}

function tokenLabels(locale = defaultLocale()) {
  const requested = locale.trim();
  if (/^zh/i.test(requested))
    return { labels: { context: "設計狀態", items: "有效設計變數" } };
  return {
    labels: { context: "Design Context", items: "Effective Tokens" },
    ...(!/^en(?:$|[-_.@])/i.test(requested) ? {
      localeNote: `Unsupported --locale ${parameterInput(requested)}. Using English labels. Use en or zh.`,
    } : {}),
  };
}

// The token themes a read can select with --theme, and which are active.
function themeSummary(product, foundation) {
  return listTokenThemes(product, foundation).map(
    ({ active, id, owner, packageId, path }) => ({
      active,
      id,
      owner,
      packageId,
      path,
    }),
  );
}

// token export: resolved values as JSON, one file per option of a theme
// group, or one file under the call's selected options and project defaults.
// Nested JSON groups tokens.css names by their type prefix
// (color-on-brand -> color: { "on-brand": ... }); other names nest by dots.
function nestTokens(items) {
  const root = {};
  for (const { token, value } of items) {
    const typed = tokenTypeOfName(token.path);
    const parts = typed ? [typed.prefix.slice(0, -1), typed.rest] : token.path.split(".");
    let at = root;
    for (const part of parts.slice(0, -1)) at = at[part] ??= {};
    at[parts.at(-1)] = value;
  }
  return root;
}

// A shared output directory can contain files from earlier selections or
// user files. Report what this export leaves alone without claiming ownership.
async function unselectedFiles(directory, targets, extension) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (["ENOENT", "EACCES", "EPERM"].includes(error.code)) return [];
    throw error;
  }
  const selected = new Set(targets.map(target => basename(target.file)));
  return entries.filter(entry => {
    if (!entry.isFile() || !entry.name.toLowerCase().endsWith(extension)) return false;
    const name = outputEntryName(directory, entry.name);
    return name.endsWith(extension) && !selected.has(name);
  }).map(entry => join(directory, entry.name)).sort();
}

export async function tokenExportCommand(packagePath, args) {
  const prefix = tokenSelector(option(args, "--token"));
  return readWithDesignWarnings(packagePath, async snapshot =>
    exportTokens(packagePath, args, prefix, await tokenWorkspace(packagePath, args, snapshot)));
}

async function exportTokens(packagePath, args, prefix, base) {
  const type = option(args, "--type");
  const by = option(args, "--by");
  const format = option(args, "--format") ?? "json";
  // Without --by, one file of the values under the call's theme options.
  let versions = [{ name: "tokens", themes: [] }];
  if (by !== undefined) {
    const groups = themeSettings(base).groups;
    const group = groups.find(({ name }) => name.toLowerCase() === by.toLowerCase());
    if (!group)
      throw new SmallPenError("unknown_token_theme_group", `No theme group ${by}`, {
        groups: groups.map(({ name }) => name),
      });
    versions = group.options.map((path) => ({ name: path.slice(group.name.length + 1), themes: [path] }));
  }
  // Other groups keep the call's --theme choices or their defaults.
  const kept = [];
  const warnings = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === "--theme") {
      const value = args[index + 1];
      index += 1;
      if (by !== undefined && value.split("/")[0].toLowerCase() === by.toLowerCase()) {
        warnings.push({
          code: "theme_overridden_by_group", theme: value,
          message: `--by ${by} exports every option. Omit --by to export only --theme ${value}.`,
        });
        continue;
      }
      kept.push("--theme", value);
    }
  }
  const output = option(args, "--output");
  const directory = output === undefined ? tokenArtifactDirectory() : resolve(output);
  const extension = format === "css" ? ".css" : ".json";
  const targets = versions.map(version => ({
    ...version,
    file: join(directory, version.name.replace(/[^\w.-]+/g, "-") + extension),
  }));
  const outputs = [];
  for (const version of targets) {
    const workspace = await tokenWorkspace(packagePath, [
      args[0],
      packagePath,
      ...kept,
      ...version.themes.flatMap((theme) => ["--theme", theme]),
    ], base);
    const { items, warning } = effectiveTokenSelection(workspace, { type, prefix });
    if (warning) {
      const { code, message, ...details } = warning;
      // A sparse theme may omit an inactive declaration. A selected alias
      // with no value would produce an incomplete file for an active design.
      if (details.unresolved.length || (!items.length && !by))
        throw new SmallPenError(code, message + " No files were exported.", { ...details, file: version.file });
      warnings.push({ ...warning, file: version.file });
    }
    items.sort((left, right) => left.token.path.localeCompare(right.token.path, "en", { numeric: true }));
    let text;
    if (format === "css") {
      // As tokens.css defines them under these options: :root's value, then
      // each selected option's; an alias stays var(--name).
      const selected = new Set(themeSettings(workspace).selection.themes);
      const written = new Map();
      for (const definition of listTokenDefinitions(workspace.product))
        if (!definition.group || selected.has(`${definition.group}/${definition.option}`))
          written.set(definition.token.name, definition.token);
      const names = new Set(items.map((item) => item.token.path));
      const external = new Set();
      const lines = [];
      for (const token of written.values()) {
        if (!names.has(token.name)) continue;
        const alias = !token.cssLiteral && typeof token.value === "string" && /^\{([^{}]+)\}$/.exec(token.value);
        if (alias && !names.has(alias[1])) external.add("--" + alias[1]);
        lines.push(tokenCssDeclaration(token.name, token.type, token.value, token));
      }
      if (external.size) warnings.push({
        code: "external_token_dependencies", file: version.file, variables: [...external].sort(),
        message: "This filtered CSS references variables outside the selection. Include them or export without filters.",
      });
      text = `:root {\n${lines.join("\n")}\n}\n`;
    } else text = `${JSON.stringify(format === "flat" ? Object.fromEntries(items.map((item) => [item.token.path, item.value])) : nestTokens(items), null, 2)}\n`;
    outputs.push({ ...(version.themes[0] ? { option: version.themes[0] } : {}), file: version.file, tokens: items.length, text });
  }
  // A mistyped selector must not replace a previous export with an empty one.
  const empty = outputs.filter(item => !item.tokens);
  if (empty.length === outputs.length && (prefix !== undefined || type !== undefined))
    throw new SmallPenError("empty_token_selection",
      "No Tokens matched the export filters. Check the Token names and type before exporting.",
      { token: prefix, type, currentRevision: base.product.revision, nextOperations: [
        { operation: "smallpen.token.list", argv: ["token", "list", packagePath, ...kept, "--json"] },
      ] });
  if (empty.length) warnings.push({
    code: "empty_token_export", files: empty.map(item => item.file),
    message: "These files contain no Tokens under the selected themes and filters.",
  });
  const files = [];
  await publishOutputs(base, targets.map(({ file }) => file), async () => {
    const unselected = output !== undefined ? await unselectedFiles(directory, targets, extension) : [];
    if (unselected.length) warnings.push({
      code: "unselected_token_files", files: unselected,
      message: "This export left other files in the directory untouched. Use only the paths in the top-level files list.",
    });
    for (const { text, ...item } of outputs) {
      await writeOutput(item.file, text, { preserveMode: output !== undefined });
      files.push(item);
    }
  }, "token", outputs);
  return {
    format,
    ...(by !== undefined ? { by } : {}),
    // The other groups' options every file was resolved under; --by's
    // group has one file per option.
    themes: themeSettings(base).selection.themes.filter((theme) => by === undefined || theme.split("/")[0].toLowerCase() !== by.toLowerCase()),
    directory,
    files,
    ...(warnings.length ? { warnings } : {}),
    revision: base.product.revision,
  };
}

// Run only for an empty named selection, before paging. A known name may
// have been excluded by a filter, in which case the retry keeps that name.
function emptyTokenRead(packagePath, args, prefix, snapshots) {
  const filters = ["--type", "--unused", "--group"].filter(name => flag(args, name));
  const filtered = filters.length > 0 && snapshots.some(snapshot =>
    snapshot && [...snapshot.domain.tokens.values()].some(token => tokenUnder(token.path, prefix)));
  const scope = flag(args, "--definitions")
    ? ["--definitions"]
    : options(args, "--theme").flatMap(theme => ["--theme", theme]);
  const token = parameterInput(prefix);
  const warning = filtered
    ? { code: "empty_token_selection", token, filters, message: `No Tokens under ${token} matched ${filters.join(" and ")}. Retry without those filters.` }
    : { code: "unknown_token", token, message: `No Token named ${token} or under it. List the available names without --token.` };
  return {
    warnings: [warning],
    nextOperations: [{
      operation: "smallpen.token.list",
      argv: ["token", "list", packagePath, ...scope, ...(filtered ? ["--token", prefix] : []), "--json"],
    }],
  };
}

export async function tokenListCommand(packagePath, args) {
  const prefix = tokenSelector(option(args, "--token"));
  if (flag(args, "--definitions")) {
    if (options(args, "--theme").length)
      throw new SmallPenError(
        "conflicting_token_read_options",
        "--definitions reads stored values in all options; use --theme with effective tokens instead",
      );
  } else if (option(args, "--group") !== undefined)
    throw new SmallPenError(
      "conflicting_token_read_options",
      "--group requires --definitions; effective token reads use --theme",
    );
  return readWithDesignWarnings(packagePath, snapshot => listTokens(packagePath, args, prefix, snapshot));
}

async function listTokens(packagePath, args, prefix, snapshot) {
  function nextPage({ limit, offset }) {
    const retained = withoutOptions(args.slice(2), ["--json"], ["--limit", "--offset"]);
    return {
      operation: "smallpen.token.list",
      argv: ["token", "list", packagePath, ...retained, "--offset", String(offset + limit), "--limit", String(limit), "--json"],
    };
  }
  if (flag(args, "--definitions")) {
    const { product, foundation, libraries } = snapshot;
    const snapshots = [foundation, ...libraries, product].filter(
      (item, index, all) =>
        item &&
        all.findIndex(
          (other) => other?.manifest.packageId === item.manifest.packageId,
        ) === index,
    );
    if (flag(args, "--unused"))
      throw new SmallPenError("conflicting_token_read_options", "--unused counts effective Tokens. Remove --definitions to use it.");
    const type = option(args, "--type");
    const group = option(args, "--group");
    const definitions = snapshots.flatMap(snapshot => listTokenDefinitions(snapshot, { group }));
    if (group && !definitions.length) {
      // An existing option can have no declarations yet.
      const groups = [...new Set(snapshots.flatMap(snapshot => listTokenThemes(snapshot).map(theme => theme.group)))];
      if (!groups.some(name => name.toLowerCase() === group.toLowerCase()))
        throw new SmallPenError("unknown_token_theme_group", `No theme group ${parameterInput(group)}`, {
          groups, nextOperations: [{ operation: "smallpen.token.list", argv: ["token", "list", packagePath, "--definitions", "--json"] }],
        });
    }
    const all = definitions.filter((item) => (!type || item.token.type === type) && tokenUnder(item.token.path ?? item.token.name, prefix));
    // Each definition as tokens.css writes it: its block and its value,
    // an alias as var(--name).
    const asWritten = (item) => {
      const { cssLiteral, description, name, type, value } = item.token ?? {};
      const alias = !cssLiteral && typeof value === "string" ? /^\{([^{}]+)\}$/.exec(value) : null;
      // A quoted "var(--name)" and an alias have the same displayed value.
      const literal = cssLiteral || (typeof value === "string" && /^var\(\s*--[a-z][a-z0-9-]*\s*\)$/.test(value));
      return {
        block: item.group ? `:root[data-${item.group}="${item.option}"]` : ":root",
        token: {
          name, type, value: alias ? `var(--${alias[1]})` : value,
          ...(literal ? { cssLiteral: true } : {}),
          ...(description ? { description } : {}),
        },
      };
    };
    const page = pageItems(all.map(asWritten), fullWithoutPage(args) ? { limit: all.length } : pagination(args));
    return {
      mode: "definitions",
      items: page.items,
      page: page.page,
      packageId: product.manifest.packageId,
      ...workspaceRevisions(product, foundation, libraries),
      ...(!all.length && prefix
        ? emptyTokenRead(packagePath, args, prefix, snapshots)
        : { nextOperations: [
          ...(page.page.hasMore ? [nextPage(page.page)] : []),
          { operation: "smallpen.help", argv: ["help", "rules", "classes", "--json"] },
        ] }),
    };
  }
  const workspace = await tokenWorkspace(packagePath, args, snapshot);
  const { foundation, libraries, product } = workspace;
  const context = {};
  const requestedType = option(args, "--type");
  // Count pages, components and alias declarations across all options.
  const uses = tokenUseCounts(Object.values(product.entries));
  const { items: all, warning } = effectiveTokenSelection(workspace, {
    context, type: requestedType, prefix, unused: flag(args, "--unused") ? uses : undefined,
  });
  const full = flag(args, "--full");
  const page = fullWithoutPage(args) ? { items: all } : pageItems(all, pagination(args));
  // Each row also lists the values it takes under other theme options,
  // so one read shows the whole matrix.
  const optionValues = page.items.length ? optionValuesFor(workspace, page.items, context) : new Map();
  return {
    context,
    items: page.items.map(item => ({
      ...(full ? item : {
        ...(Object.keys(item.target ?? {}).length ? { target: item.target } : {}),
        token: { id: item.token.id, path: item.token.path, type: item.token.type },
        value: item.value,
      }),
      ...(optionValues.has(item.token.path) ? { values: optionValues.get(item.token.path) } : {}),
      uses: uses.get(item.token.path) ?? 0,
    })),
    ...(page.page ? { page: page.page } : {}),
    ...(page.page?.hasMore ? { nextOperations: [nextPage(page.page)] } : {}),
    ...tokenLabels(option(args, "--locale")),
    ...(warning ? { warnings: [warning] } : {}),
    ...(!warning && !all.length && prefix
      ? emptyTokenRead(packagePath, args, prefix, [product, foundation, ...libraries])
      : {}),
    packageId: product.manifest.packageId,
    themes: themeSummary(product, foundation),
    ...workspaceRevisions(product, foundation, libraries),
  };
}

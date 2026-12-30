// One definition drives command schemas, help, argument validation and errors.
import { CSS_TOKEN_NAME_PATTERN, SMALLPEN_FORMAT_CAPABILITIES, SmallPenError, suggestField, tokenTypeOfName } from "@smallpen/core";
import { textPrefix } from "./lib/text.mjs";

export const TOKEN_USE_NOTE = "uses counts each page or component once, plus each alias declaration across all theme options, even when --theme is set.";

const parameter = (option, type, description, extra = {}) => ({ option, type, description, required: false, repeatable: false, ...extra });
const flag = (option, description) => parameter(option, "boolean", description, { default: false });
const path = (option, description) => parameter(option, "path", description);
const integer = (option, description, extra = {}) => parameter(option, "integer", description, { minimum: 0, maximum: Number.MAX_SAFE_INTEGER, ...extra });
const schemaArgv = (command) => ["schema", "command", ...command.split(" "), "--json"];
const schemaNext = (command) => [{ argv: schemaArgv(command), operation: "smallpen.schema" }];

const PARAMETERS = {
  targetTimeout: integer("--target-timeout", "Maximum milliseconds per validation target, including native layout; interruption returns partial coverage", { minimum: 1, maximum: 600_000, default: 30_000 }),
  stdout: flag("--stdout", "Print large results to stdout instead of saving a temporary result file"),
  base64: flag("--base64", "Include inline image bytes; disables the small reply budget"),
  evidence: flag("--evidence", "Export PNG, specification, wireframe and JSON evidence from one native layout. Requires --format png. With --base64 alone, read issues and image.imageBase64 inline. With --output, read evidencePath."),
  unused: flag("--unused", "Only effective Tokens with zero uses. " + TOKEN_USE_NOTE),
  definitions: flag("--definitions", "Read stored Token definitions in all option Sets, without resolving a theme combination"),
  group: parameter("--group", "string", "Only Tokens that take values in this theme group (Brand); requires --definitions"),
  page: parameter("--page", "string", "Page name"),
  draft: parameter("--draft", "string", "Review a page outside the package with its Tokens and components. Use - for stdin. Write image paths as if the draft were in pages/, e.g. ../assets/logo.png. The package stays unchanged"),
  draftName: parameter("--draft-name", "string", "Unused page name for --draft - (stdin only), e.g. Trial or Trial.mobile.html. Default Draft. A file draft uses its file name"),
  by: parameter("--by", "string", "Write one file per option of a theme group, for example mode"),
  tokenFormat: parameter("--format", "string", "json (nested by name, numbers in px), flat (one key per Token name) or css (custom properties as tokens.css writes them: aliases as var(--name), units kept)", { values: ["json", "flat", "css"], errorCode: "unknown_token_format" }),
  since: parameter("--since", "string", "A revision you saw; every read and write reports one"),
  canvas: parameter("--canvas", "string", "Canvas name"),
  as: parameter("--as", "string", "Three design outputs: spec for implementation and sources; wireframe for structure; png for appearance. text (default) navigates; issues checks. Compare layout.hash", { values: ["text", "wireframe", "png", "issues", "spec"], errorCode: "unknown_view_as" }),
  component: parameter("--component", "string", "Component name"),
  variant: parameter("--variant", "string", 'One variant, as in props: "Style: secondary; Size: sm" (or just "secondary")'),
  element: parameter("--element", "string", 'Element name, or "Parent / Element" when the name repeats; view/export also accept the actual root name'),
  platform: parameter("--platform", "string", "Page version: desktop, mobile, ..."),
  token: parameter("--token", "string", "Token name or prefix, for example color or color-ink. Also accepts --color-ink, {color-ink} or var(--color-ink)"),
  allTokens: flag("--tokens", "Every Token"),
  allComponents: flag("--components", "Every component"),
  allPages: flag("--pages", "Every page"),
  full: flag("--full", "Expand selected data; large results still use files. --stdout opts into large stdout. View nodes honor explicit pagination"),
  help: flag("--help", "Print this command's help"),
  json: { ...flag("--json", "Machine-readable output with stable keys"), repeatable: true },
  limit: integer("--limit", "Maximum items in this page. Use 0 for a count only, with no next page", { default: 20, maximum: 100 }),
  locale: parameter("--locale", "string", "Label locale; stable JSON keys stay English", { defaultFrom: "LC_ALL, LC_MESSAGES, LANG, then English" }),
  name: parameter("--name", "string", "Display name"),
  offset: integer("--offset", "First item index in this page", { default: 0 }),
  output: path("--output", "Output artifact path; image commands otherwise return temporary file paths"),
  ifRevision: parameter("--if-revision", "string", "Require the last accepted revision from a passing check or acceptedRevision from a partial check"),
  ifContent: parameter("--if-content", "string", "Require the exact saved files. Use revision from view without a draft, or contentRevision from check including rejected edits"),
  requestId: parameter("--request-id", "string", "Use 1 to 128 letters, digits, dots, underscores, colons or hyphens. For guarded rollbacks, bare UUIDs and revert/ IDs are reserved for gate.revert.argv. Keep the issued revert/v2/ prefix. Reuse an ID only for the same check. Each local cache keeps 64 detailed receipts"),
  revert: flag("--revert", "Put the files check rejects back to the last accepted version (new files are removed)"),
  file: parameter("--file", "string", "With --revert: revert only this package file (repeatable), such as pages/Tasks/Board.html", { repeatable: true }),
  render: flag("--render", "Also lay out and draw the pages and components and check text fit, bounds, overlaps and contrast"),
  allThemes: flag("--all-themes", "With --render: check under every combination of theme options, not only the defaults"),
  scale: parameter("--scale", "number", "Raster scale for PNG and HTML only, within (0, 8]", { default: 1, exclusiveMinimum: 0, maximum: 8, errorCode: "invalid_render_scale" }),
  theme: parameter("--theme", "string", "Copy GROUP/NAME from view PACKAGE, e.g. --theme color/dark. Choose one option per group per call", { repeatable: true, defaultFrom: "project group defaults (data-GROUP on index.html's <html>); --theme overrides named groups for this call; independent of App active selection" }),
  type: parameter("--type", "string", "Token type filter", { values: SMALLPEN_FORMAT_CAPABILITIES.canonicalPackage.tokenTypes, errorCode: "invalid_token_type" }),
  artifactFormat: parameter("--format", "string", "spec implements and traces sources; wireframe shows structure; png reviews appearance; html exports an offline page review; text is a navigation outline", { default: "wireframe", values: ["text", "spec", "wireframe", "png", "html"], errorCode: "unknown_export_format" }),
};

const PAGE = ["limit", "offset"];
const VIEW = ["theme"];
const TARGET = ["page", "platform", "element", "component", "variant"];
const COMMON = ["json", "full", "stdout", "help"];
const command = (purpose, fields = [], extra = {}) => ({ purpose, fields, ...extra });

export const COMMAND_CONTRACTS = {
  help: command("Print command usage and options", [], {
    locator: false,
    arguments: [
      { name: "topic", type: "string", required: false },
      { name: "section", type: "string", required: false, when: "an action, subgroup or rules topic" },
      { name: "action", type: "string", required: false, when: "section is a command subgroup" },
    ],
  }),
  version: command("Print the CLI version. --json also reports contractRevision and checkOptions", [], { locator: false }),
  validate: command("Render the selected pages and components and check text fit, bounds, overlaps and contrast", [...TARGET, ...VIEW, "limit", "offset", "targetTimeout"]),
  check: command("Check the package's HTML, tokens.css and rules: one line per problem with file:line:column; --render also checks text fit, bounds, overlaps and contrast", ["revert", "file", "ifRevision", "ifContent", "requestId", "render", "allThemes", ...TARGET, ...VIEW, "limit", "offset", "targetTimeout", "draft", "draftName"], {
    conflicts: {
      draft: ["revert", "file", "ifRevision", "ifContent", "requestId", "component", "variant", "page"],
      allThemes: ["theme"],
      page: ["component"],
    },
    requires: [
      { field: "revert", when: ["file"], code: "missing_revert" },
      { field: "draft", when: ["draftName"], code: "missing_draft" },
      { field: "page", when: ["platform"], unless: "draft", code: "incomplete_view_target" },
      { field: "component", when: ["variant"], code: "incomplete_view_target" },
      ...["allThemes", ...TARGET, ...VIEW, ...PAGE, "targetTimeout"].map(field =>
        ({ field: "render", when: [field], ...(field === "platform" ? { unless: "draft" } : {}), code: "missing_render" })),
    ],
  }),
  schema: command("Print the JSON shape and parameters of each command and write input", PAGE, {
    locator: false,
    arguments: [
      { name: "topic", type: "string", required: false },
      { name: "name", type: "string", required: false, when: "topic is command, operation, workflow or an intent action directory" },
      { name: "action", type: "string", required: false, when: "topic is command" },
      { name: "subaction", type: "string", required: false, when: "name and action identify a command subgroup" },
    ],
  }),
  init: command("Create a blank package (index.html and tokens.css)", ["name", "locale"], { locatorName: "workspace" }),
  "token-export": command("Export Token values as JSON or CSS custom properties; --by GROUP writes one file per option", ["type", "token", "by", "tokenFormat", "theme", "output"], { overrides: { output: { description: "Directory for the files; default a temporary directory" } } }),
  changes: command("What changed since a revision you saw, by name: themes, Tokens, components and pages, including edits made in the App", ["since", ...PAGE]),
  view: command("Look by name: spec for implementation, wireframe for structure, PNG for appearance; text navigates, issues checks", ["as", "canvas", "page", "platform", "component", "variant", "element", "token", "allTokens", "allComponents", "allPages", "scale", "output", ...VIEW, "locale", "draft", "draftName", ...PAGE], {
    requires: [{ field: "draft", when: ["draftName"], code: "missing_draft" }],
    overrides: { output: { description: "PNG file for a single preview, or a directory for --pages --as png. Omit for temporary images." } },
    conflicts: {
      draft: ["page", "component", "variant", "canvas", "token", "allTokens", "allComponents", "allPages"],
    },
  }),
  export: command("Export spec, wireframe or PNG; --format html --canvas NAME --output DIR saves an offline review with declared prototype navigation", [...TARGET, "canvas", ...VIEW, "artifactFormat", "locale", "scale", "output", "evidence", "base64", "draft", "draftName"], {
    conflicts: {
      draft: ["page", "component", "variant", "canvas"],
      canvas: ["page", "component", "element", "variant", "platform"],
    },
    requires: [
      { field: "draft", when: ["draftName"], code: "missing_draft" },
      { field: "artifactFormat", when: ["evidence", "base64"], code: "missing_png_format" },
      { field: "output", when: { artifactFormat: "html" }, code: "missing_review_output" },
    ],
    overrides: {
      output: { description: "Artifact path. With --evidence use a prefix or PNG file name. HTML requires a new/empty directory outside source Packages, with index written last" },
      component: { description: "Component name; PNG/wireframe show all variants as view does unless --variant or --element selects one; spec reads the main variant unless --variant selects another" },
      page: { description: "Page name; HTML exports all its versions unless --platform selects one" },
      canvas: { description: "HTML review canvas name; without --page/--canvas, exactly one canvas must exist" },
    },
  }),
  tokens: command("Read effective Tokens for these themes", ["definitions", "unused", "token", "group", "type", "locale", "theme", ...PAGE]),
};

export function commandContract(name) {
  const spec = Object.hasOwn(COMMAND_CONTRACTS, name) ? COMMAND_CONTRACTS[name] : undefined;
  if (!spec) {
    throw new SmallPenError("unknown_schema_command", `Unknown command: ${name ?? "(missing)"}`, {
      received: name ?? null,
      nextOperations: [{ argv: ["schema", "commands", "--json"], operation: "smallpen.schema" }],
    });
  }
  const parameters = Object.fromEntries(
    [...spec.fields, ...COMMON].map((field) => {
      const { errorCode: _code, ...definition } = { ...PARAMETERS[field], ...spec.overrides?.[field] };
      return [field, definition];
    }),
  );
  return {
    command: name,
    purpose: spec.purpose,
    arguments: spec.arguments ?? (spec.locator === false ? [] : [{ name: spec.locatorName ?? "package", type: "path", required: true }]),
    parameters,
    ...(spec.requires ? { requires: spec.requires } : {}),
    ...(spec.conflicts ? { conflicts: spec.conflicts } : {}),
    conflictsWith: [],
    next: schemaArgv(name),
  };
}

const conditionMatches = (when, seen) =>
  Array.isArray(when) ? when.every((f) => seen.has(f)) : Object.entries(when).every(([f, v]) => seen.get(f)?.includes(v));

const conditionText = (when, params) =>
  (Array.isArray(when) ? when.map((f) => params[f].option) : Object.entries(when).map(([f, v]) => `${params[f].option} ${v}`)).join(" and ");

export function commandHelp(name) {
  const spec = commandContract(name);
  const rules = [
    ...(spec.requires ?? []).map(({ field, when, unless }) => `${spec.parameters[field].option} is required with ${conditionText(when, spec.parameters)}${unless ? ` unless using ${spec.parameters[unless].option}` : ""}`),
    ...Object.entries(spec.conflicts ?? {}).map(([field, others]) => `${spec.parameters[field].option} conflicts with ${others.map((f) => spec.parameters[f].option).join(" or ")}`),
  ];
  const lines = Object.values(spec.parameters).map((p) => {
    const facts = [
      p.type, p.required ? "required" : "optional",
      ...(p.repeatable ? ["repeatable"] : []),
      ...(p.values ? [p.values.join("|")] : []),
      ...(p.minimum !== undefined ? [`min=${p.minimum}`] : []),
      ...(p.maximum !== undefined ? [`max=${p.maximum}`] : []),
      ...(p.exclusiveMinimum !== undefined ? [`>${p.exclusiveMinimum}`] : []),
      ...(p.default !== undefined ? [`default=${p.default}`] : []),
      ...(p.defaultFrom ? [`default: ${p.defaultFrom}`] : []),
    ];
    return `  ${p.option} (${facts.join("; ")})\n    ${p.description}`;
  });
  return `Options:\n${lines.join("\n")}${rules.length ? `\nConstraints:\n${rules.map((r) => `  ${r}`).join("\n")}` : ""}`;
}

export function parameterExpectation(spec) {
  const parts = [spec.type, spec.description];
  if (spec.values) parts.push(`one of: ${spec.values.join(" | ")}`);
  if (spec.minimum !== undefined) parts.push(`minimum ${spec.minimum}`);
  if (spec.maximum !== undefined) parts.push(`maximum ${spec.maximum}`);
  if (spec.exclusiveMinimum !== undefined) parts.push(`greater than ${spec.exclusiveMinimum}`);
  return parts.join("; ");
}

export function parameterInput(value) {
  return typeof value === "string" && value.length > 256 ? `${textPrefix(value, 256)}…` : value;
}

function facts(command, field, received = null) {
  const spec = commandContract(command).parameters[field];
  received = parameterInput(received);
  return {
    command, field, option: spec.option, path: spec.option,
    expected: parameterExpectation(spec), expectedType: spec.type, received,
    ...(spec.values ? { validValues: spec.values } : {}),
    nextOperations: schemaNext(command),
  };
}

// A CSS variable looks like a flag. Only a complete typed tokens.css
// name can stand in this position, so --token --json still lacks a value.
export function cssTokenArgument(value) {
  value = value?.trim();
  if (!value?.startsWith("--")) return undefined;
  const name = value.slice(2);
  if (CSS_TOKEN_NAME_PATTERN.test(name) && tokenTypeOfName(name)) return name;
}

const valueOptions = new Set(Object.values(PARAMETERS).filter(p => p.type !== "boolean").map(p => p.option));
const namedTargets = new Set(["--page", "--element", "--component", "--variant", "--canvas"]);
export const isNamedTarget = name => namedTargets.has(name);

// Expand before routing and reserving output paths. Keep a flag-shaped name
// attached so it can never activate --help, --revert or an output switch.
export function expandOptionValues(args) {
  return args.flatMap(arg => {
    const at = arg.indexOf("=");
    if (at < 0 || !valueOptions.has(arg.slice(0, at)) || arg.startsWith("--", at + 1)) return [arg];
    return [arg.slice(0, at), arg.slice(at + 1)];
  });
}

export function attachedTarget(arg) {
  if (typeof arg !== "string") return;
  const at = arg.indexOf("=--");
  if (at > 0 && isNamedTarget(arg.slice(0, at))) return arg.slice(0, at);
}

// A short -h in an option's value position is a value, even on token list
// and token export. A literal --help target needs the attached spelling.
export function normalizeHelp(args) {
  if (!Object.hasOwn(COMMAND_CONTRACTS, args[0])) return args;
  const result = [...args];
  const parameters = Object.entries(commandContract(args[0]).parameters);
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "-h") result[i] = "--help";
    const entry = parameters.find(([, p]) => p.option === args[i]);
    if (!entry || entry[1].type === "boolean") continue;
    if (namedTargets.has(args[i]) && args[i + 1] === "--help")
      throw new SmallPenError("missing_option_value",
        `${args[i]} needs a name. Use ${args[i]}=--help for a target named --help.`, facts(args[0], entry[0]));
    i++;
  }
  return result;
}

export function validateCommandArguments(command, args) {
  const spec = commandContract(command);
  const argument = spec.arguments[0];
  if (argument?.required && (!args[1]?.trim() || args[1].startsWith("-"))) {
    throw new SmallPenError(argument.name === "workspace" ? "missing_workspace" : "missing_package", `A ${argument.name} path is required`, {
      command, field: argument.name, path: "arguments[0]",
      expected: `a non-empty ${argument.name} path`, expectedType: argument.type, received: null,
      nextOperations: [{ argv: spec.next, operation: "smallpen.schema" }],
    });
  }
  const byOption = new Map(Object.entries(spec.parameters).map(([field, parameter]) => [parameter.option, { field, parameter }]));
  const seen = new Map();
  const hasValue = (field) => seen.get(field) === true || (seen.get(field) ?? []).some((v) => v !== "");
  for (let index = 2; index < args.length; index += 1) {
    if (spec.parameters.token && (args[index] === "--token" || args[index].startsWith("--token=--"))) {
      const attached = args[index] !== "--token";
      const raw = attached ? args[index].slice("--token=".length) : args[index + 1];
      const name = cssTokenArgument(raw);
      if (name && !byOption.has(raw.trim())) args = args.toSpliced(index, attached ? 1 : 2, "--token", name);
    }
    const attached = attachedTarget(args[index]);
    const option = attached ?? args[index];
    const match = byOption.get(option);
    if (!match) {
      const code = option.startsWith("-") ? "unknown_option" : "unexpected_argument";
      const validOptions = [...byOption.keys()].sort();
      const suggestion = command === "view" && option === "--format" ? "--as"
        : command === "export" && option === "--as" ? "--format"
        : suggestField(option, validOptions);
      const hint = suggestion ? `. Did you mean ${suggestion}?` : "";
      throw new SmallPenError(code, `${code === "unknown_option" ? "Unknown option" : "Unexpected positional argument"}: ${option}${hint}`, {
        command, option, validOptions, ...(suggestion ? { suggestion } : {}), nextOperations: schemaNext(command),
      });
    }
    const { field, parameter } = match;
    if (seen.has(field) && !parameter.repeatable) throw new SmallPenError("duplicate_option", `${parameter.option} may be given only once`, facts(command, field, option));
    if (parameter.type === "boolean") { seen.set(field, true); continue; }
    const value = attached ? args[index].slice(attached.length + 1) : args[++index];
    if (value === undefined || (!attached && value.startsWith("--"))) {
      const hint = namedTargets.has(option) ? ` Use ${option}=--NAME for a name beginning with two dashes.` : "";
      throw new SmallPenError("missing_option_value", `${parameter.option} requires a value.${hint}`, facts(command, field));
    }
    const { errorCode } = { ...PARAMETERS[field], ...COMMAND_CONTRACTS[command].overrides?.[field] };
    if ((parameter.type === "string" || parameter.type === "path") && !value.trim())
      throw new SmallPenError("invalid_option_value", `${parameter.option} needs a non-blank value`, facts(command, field, value));
    if (field === "variant" && !value.split(/[,;]/).some(part => part.trim()))
      throw new SmallPenError("invalid_option_value", "--variant needs a value or a condition such as Size=sm", facts(command, field, value));
    if (field === "theme" && (value.split("/").length !== 2 || value.split("/").some(part => !part.trim())))
      throw new SmallPenError("invalid_theme_argument",
        "--theme requires GROUP/NAME, for example color/dark. Copy the path from view PACKAGE.", facts(command, field, value));
    if (parameter.type === "integer" || parameter.type === "number") {
      const parsed = Number(value);
      if (value.trim() === "" || !Number.isFinite(parsed) || (parameter.type === "integer" && !Number.isSafeInteger(parsed)) ||
          (parameter.minimum !== undefined && parsed < parameter.minimum) || (parameter.maximum !== undefined && parsed > parameter.maximum) ||
          (parameter.exclusiveMinimum !== undefined && parsed <= parameter.exclusiveMinimum)) {
        throw new SmallPenError(errorCode ?? (parameter.type === "integer" ? "invalid_integer_option" : "invalid_number_option"), `${parameter.option} is outside its ${parameter.type} range`, facts(command, field, value));
      }
    }
    const enumValue = parameter.type === "integer" || parameter.type === "number" ? Number(value) : value;
    if (parameter.values && !parameter.values.includes(enumValue)) {
      throw new SmallPenError(errorCode ?? "invalid_option_value", `${parameter.option} must be one of: ${parameter.values.join(", ")}`, facts(command, field, value));
    }
    seen.set(field, [...(Array.isArray(seen.get(field)) ? seen.get(field) : []), value]);
  }
  for (const item of spec.requires ?? []) {
    if (item.unless && seen.has(item.unless)) continue;
    if (conditionMatches(item.when, seen) && !hasValue(item.field)) {
      throw new SmallPenError(item.code, `${spec.parameters[item.field].option} is required with ${conditionText(item.when, spec.parameters)}`, {
        ...facts(command, item.field, seen.get(item.field)?.[0] ?? null),
        expected: `${parameterExpectation(spec.parameters[item.field])}; required with ${conditionText(item.when, spec.parameters)}`,
      });
    }
  }
  for (const [field, others] of Object.entries(spec.conflicts ?? {})) {
    if (seen.has(field) && others.some((other) => seen.has(other))) {
      const conflict = others.find(other => seen.has(other));
      throw new SmallPenError("conflicting_read_target", `${spec.parameters[field].option} conflicts with ${spec.parameters[conflict].option}. Choose one.`, {
        ...facts(command, field, seen.get(field)[0]),
        fields: [field, ...others.filter((other) => seen.has(other))],
      });
    }
  }
  if (seen.has("scale") && (
    (command === "view" && !seen.get("as")?.includes("png")) ||
    (command === "export" && !["png", "html"].includes(seen.get("artifactFormat")?.[0]))
  )) throw new SmallPenError("unsupported_scale", "--scale applies to PNG images and HTML reviews. Remove it for text output.",
    facts(command, "scale", seen.get("scale")[0]));
  if (command === "view" && (seen.has("limit") || seen.has("offset")) &&
      ["png", "wireframe"].includes(seen.get("as")?.[0]) && !seen.has("allPages")) {
    const field = seen.has("offset") ? "offset" : "limit";
    throw new SmallPenError("unsupported_view_pagination",
      "A single image or wireframe is returned whole. Remove --offset and --limit, or page through --pages.",
      facts(command, field, seen.get(field)[0]));
  }
  return args;
}

export function numericDefault(command, option) {
  const spec = Object.values(commandContract(command).parameters).find((p) => p.option === option);
  return spec.default ?? Number.POSITIVE_INFINITY;
}

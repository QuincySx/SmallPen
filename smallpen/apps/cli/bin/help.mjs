import {
  COMMAND_CONTRACTS,
  TOKEN_USE_NOTE,
  commandContract,
  commandHelp,
} from "./command-contract.mjs";
import { commandOverview, conflictNote, helpTopic, printBriefHelp } from "./help-topics.mjs";
import { schemaTopic } from "./schema.mjs";
import { printText } from "./result-files.mjs";
import { COMMAND_GROUPS, publicArgv } from "./command-tree.mjs";

const COMMANDS = Object.entries(COMMAND_CONTRACTS).map(
  ([name, { purpose }]) => [name, purpose],
);
// What help lists: every grouped action and the shared commands.
const PUBLIC_PATHS = [
  ...Object.entries(COMMAND_GROUPS).flatMap(([group, { actions }]) =>
    Object.entries(actions).map(([action, { purpose }]) => [`${group} ${action}`, purpose]),
  ),
  ...["init", "check", "view", "changes", "export", "help", "schema", "version"].map((name) => [name, COMMAND_CONTRACTS[name].purpose]),
];
// Help texts are kept per engine; they print with the grouped path a caller
// types ("smallpen tokens" reads "smallpen token list").
const publicName = (name) => publicArgv([name]).join(" ");
const publicText = (text) =>
  text.replace(/\b(smallpen|SmallPen) ([a-z][a-z-]*)/g, (match, word, name) =>
    Object.hasOwn(COMMAND_CONTRACTS, name) ? `${word} ${publicName(name)}` : match);

// init's input details fit in its help reply; the schema query stays
// an optional detail rather than a required discovery step.
export function helpWithInput(topic, section, options) {
  const value = helpTopic(topic, section, options);
  if (value.command !== "init") return value;
  const { intentExample, ...input } = schemaTopic("init");
  if (intentExample) input.example = intentExample;
  return {
    ...value,
    input,
    nextOperations: value.nextOperations.map((query) => ({ ...query, optional: true })),
  };
}

const HELP = {
  help: `Usage:
  smallpen help [OBJECT [GROUP] [ACTION]|rules [TOPIC]] [--json]

Use COMMAND --help for options, or schema for JSON input shapes. Use help rules for shared operation rules; schema command OBJECT ACTION
describes one command at a time.`,
  view: `Usage:
  smallpen view PACKAGE [what] [--as text|spec|wireframe|png|issues] [--theme G/O]...

Look at anything by name; no IDs. What:
  (nothing)                      package overview in text, component catalog for PNG or wireframe
  --tokens | --token color       every Token, or those under a name
  --components                   every component
  --component Button             one component: every variant
    [--variant "Style: secondary"] [--element Label]  one variant, one part of it
  --pages [--platform mobile]    every page
    --as png [--output DIR]      one PNG per selected page
  --page Board                   one page ("Board" or "Tasks / Board")
    [--platform mobile] [--element "Top bar"]          one version, one part of it
Three design outputs: spec for implementation and provenance, wireframe for
spatial orientation, PNG for high-fidelity appearance. --as spec reports actual
bounds separately from fixed/fill/hug constraints, Token/component sources and
node diagnostics. --element expands details. Compare layout.hash and selection
across outputs. ?/partial means unresolved; never implement from seed geometry.
--as text (default) is a compact navigation outline; issues lists layout, text
and contrast problems. Page issues cover all versions unless you select a
platform or element. Use --output with PNG only. Tokens have text, wireframe and png. Specifications
target one page/component; choose a target before requesting --as spec.
Copy paths from view PACKAGE, e.g. --theme color/dark. Choose one option per
group in each call.
With --pages --as png, --output DIR writes page-0001.png, page-0002.png, ...
in the order shown in items. The CLI leaves identical files untouched.
Use the paths in items. A smaller selection can leave older images in DIR.
Read selection.themes for the effective themes and items[].renderHash for each PNG's SHA-256.
Large results go to a file. Unknown names fail with the names that exist;
Use a path such as Card / Title or a 1-based suffix such as Title [2].
If a name also matches a path, choose from error.details.elements.
For a name starting with two dashes, use --element=--help or --page=--name.
Next: changes PACKAGE --since REVISION after someone edits the design.`,
  "token-export": `Usage:
  smallpen token export PACKAGE [--type TYPE] [--token PREFIX] [--by GROUP]
                        [--format json|flat|css] [--theme G/O]... [--output DIR] [--json]

Export to --output DIR. JSON writes resolved values to tokens.json. The default
groups color-surface under color as "surface". Use flat to keep "color-surface"
as a single key. CSS writes tokens.css and keeps var() aliases and units.
--by GROUP writes a file per option, e.g. light.json and dark.json for --by mode.
Other groups use the project defaults or --theme.
${conflictNote}`,
  changes: `Usage:
  smallpen changes PACKAGE [--since REVISION] [--limit N] [--offset N] [--full] [--json]

What changed since a revision you saw, by name: themes, Tokens (with values),
components (per variant and element) and pages (per platform and element),
including edits a person made in the App. Every read and write reports a
revision; keep the latest one and pass it as --since to align code with the
design. Without --since, history lists recorded batches and excludes direct
file edits. --full adds the structured diff. Use --limit 0 for the count.
Each page compares with the latest version. Restart if the revision changes.`,
  export: `Usage:
  smallpen export PACKAGE [--page P [--platform X] [--element E]]
                  [--component C [--variant V] [--element E]]
                  [--format text|spec|wireframe|png] [--output FILE] [--scale N] [--json]
  smallpen export PACKAGE --format html [--canvas NAME | --page P [--platform X]]
                  --output DIR [--theme GROUP/OPTION] [--json]

Save a specification (implementation), wireframe (structure, default) or PNG
(appearance), named the way view names it. Nothing named is the main page.
Read --format spec before implementation; inspect PNG only when the caller
can see images. Text files contain LF newlines and alignment spaces.
PNG and text exports replace existing output files outside the source design.
Use a .png filename for an image and .txt for text, or omit the extension.
An incompatible image or document extension stops the write.
${conflictNote}
Missing --output uses a temporary file. Returns path, hash, bytes, target,
themes and revisions. --format png --evidence writes PNG, .spec.txt,
.wireframe.txt and JSON evidence from one native layout snapshot. With --evidence,
--output Review or --output Review.png writes Review.png and its companion files.
Read issueCount and the JSON at evidencePath. With --evidence --base64 and
no --output, read issues and image.imageBase64 directly. This writes no files.
With --output, --base64 also returns imageBase64 alongside the file paths.
Review skipped coverage, untested sizes and states, and undeclared rules.

HTML exports all page versions on one canvas (or all versions of --page unless
--platform selects one), with grouping, search, native PNG hotspots, back/forward
navigation and local spec/wireframe/evidence links. With no selector, exactly one
canvas must exist. One theme combination is rendered, not every theme.
Only declared click/navigate to exported page roots and click/prev-screen run;
other actions, hidden sources and missing geometry are unresolved in manifest.json.
No business input, persistence or recording is simulated. DIR must be new/empty
and outside source Packages. Existing files are never cleared; index is written
only after all native artifacts and the manifest. Open index.html offline.`,
  version: `Usage:
  smallpen version [--json]
  smallpen --version | -v | -V

Output:
  version prints JSON with name and version. The flags print a single line.
  Add --json to any form for contractRevision and checkOptions. Compare
  contractRevision when two builds share a version. No package is required.
  Version checks leave designs unchanged and never start a service.`,
  schema: `Usage:
  smallpen schema [TOPIC] [--json]
  smallpen schema command OBJECT ACTION [--json]

Purpose:
  Print each read command's parameters, types, allowed values and defaults.
  No package is opened. The package itself is HTML files: smallpen help rules
  format and smallpen help rules classes describe them.

Topics:
  command NAME   one command: parameters, types, defaults and constraints
  commands       command names and purposes
  token-types    the value each Token type accepts
  init           blank package paths and creation behavior
  workflow       the common rules (same as smallpen help rules)

Examples:
  smallpen schema commands
  smallpen schema command view
  smallpen schema token-types`,
  init: `Usage:
  smallpen init PATH [--name NAME] [--json]

Create a blank package immediately: index.html (name, package id) and
tokens.css. PATH ending in .smallpen creates that package; a directory creates
a new workspace containing a package. There are no Tokens, components or pages;
add them as files (smallpen help rules format) and run smallpen check.
Existing targets and nested packages are rejected. If another caller created
the package, read error.details.packagePath and currentRevision when available.
If writeState is committed, follow the recovery command instead of repeating init.
No business questionnaire or saved state.

Examples:
  smallpen init ./acme.smallpen --name Acme --json
  smallpen init ./acme --json

Next: smallpen schema command init --json`,

  tokens: `Usage:
  smallpen tokens <package.smallpen> [--theme GROUP/NAME]...
                  [--offset N] [--limit N] [--locale LOCALE] [--full] [--json]
  smallpen tokens <package.smallpen> --definitions [--group GROUP]
                  [--offset N] [--limit N] [--full] [--json]

Purpose:
  List resolved Tokens: the :root values of tokens.css, with each theme group's
  selected option block on top. themes[] lists every option and whether it is
  selected.
  --theme selects themes for this read only (one per group); unknown groups or
  names exit unknown_token_theme with validThemes. labels follow --locale or the
  environment. Default: 20 items with target, Token id/path/type and resolved
  value, plus page.total/hasMore. --full includes every definition and source chain.
  ${TOKEN_USE_NOTE}
  --definitions reads the value each option block stores, with its group and
  option. Optional --group filters one theme group.
  Missing cells have no item; they do not inherit Default. This mode cannot take
  --theme. Use the ordinary tokens read to resolve a combination.`,
};

export function printHelp(command, { full = false, route, input, args, notice } = {}) {
  const say = (text) => printText(publicText(text), args);
  const name = route?.name ?? command;
  if (Object.hasOwn(COMMAND_GROUPS, command) || !command) {
    printBriefHelp(command, undefined, { full, args });
    say(
      "\nOptions: -h, --help; -v, -V, --version\nUse smallpen help OBJECT ACTION for options. Common rules: smallpen help rules\n",
    );
    return;
  }
  if (!full) {
    say(
      `SmallPen ${command}\n\n${commandContract(command).purpose}\n\nUsage: smallpen ${command} ${commandContract(
        command,
      )
        .arguments.map((a) => (a.required ? `<${a.name}>` : `[${a.name}]`))
        .join(
          " ",
        )} [options]\n\n${commandHelp(command)}\n\nInput shapes: smallpen schema command ${command} --json\n`,
    );
    if (commandOverview(command).notes)
      say(commandOverview(command).notes.join("\n") + "\n");
    return;
  }
  const guidance = commandGuidance(command, notice);
  if (guidance) {
    say(`SmallPen ${name}\n\n${guidance}

${commandHelp(name)}

Common output and error contract:
  Default JSON is compact and bounded to 8 KiB. Large complete results are saved
  to resultFile.path with bytes/SHA-256; stdout retains status and write receipts.
  Search/read the JSON with jq or your file tools, and text with rg/sed.
  Each call uses random filenames of a fixed format in one system temporary
  folder: smallpen-TIMESTAMP-UUID-KIND.ext. Every invocation cleans CLI files
  whose mtime is older than 30 minutes; active calls are protected.
  --output chooses a retained path. Lists default to 20 items; --full expands data
  but still uses files for large results. --stdout opts into large stdout.
  --base64 explicitly requests inline image bytes; PNG paths are the default.
  --json emits stable English keys; localized labels remain additional data and
  follow --locale where offered, else LC_ALL, LC_MESSAGES, or LANG (zh* selects
  Chinese, anything else English). Success
  exits 0. Errors exit 1 as {error:{code,message,details,writeState}} and include exact
  nextOperations when recovery requires refresh, replay, Repair, or confirmation.
  Unknown options are not part of the command contract shown above. Only options
  shown with ..., repeated, or described as repeatable may appear more than once;
  any other option given twice exits duplicate_option.

Help / next:
  smallpen --help
  smallpen ${name} --help
`);
    if (input) printText(`\nInput details and example:\n${JSON.stringify(input, null, 2)}\n`, args);
    return;
  }
  say(`SmallPen CLI

Model:
  One .smallpen directory is one Canonical Package: a folder of HTML files.
  index.html names it and holds theme defaults; tokens.css holds the Tokens
  and theme options; components/*.html the components and their variants;
  pages/[<Module>/]<Page>[.mobile|.tablet].html the pages; assets/ images and
  fonts. Read, search and edit these files directly (several agents may work
  on different files at once), then run smallpen check. The App
  (Penpot) opens the same folder and writes its edits back to these files.
  Each call is independent; there is no current selection, current page, or
  cross-call session state. No PostgreSQL, collaboration server, MCP, or
  built-in AI Chat is required.

CLI entry point:
  smallpen help
  smallpen help rules format
  smallpen help rules classes
  smallpen schema command NAME --json
  CLI usage is complete without a Skill. Scene Skills supply task-specific rules.

The loop:
  init        Create a blank package.
  check       After every edit: one line per problem, file:line:column, with
              the fix. --render also draws the pages and components and adds
              text overflow, bounds, overlap and contrast problems. Exit code 1
              on errors only.
  view        Navigate with text; implement with spec; orient with wireframe;
              inspect appearance with PNG. Choose one page/component/region.
  export      Spec, wireframe, PNG, an offline HTML review, the Design System
              page.
  changes     What changed since a revision you saw, by name, including edits
              made in the App.
  token       Resolved Token values per theme (aliases and theme blocks
              applied) and exports for application code.
  Three design outputs: spec for implementation and provenance; wireframe for
  structure; PNG for appearance. --format png --evidence writes all three from
  one native solve. Match layout.hash and selection; read unknowns and coverage.
  export defaults to a text wireframe; PNG requires --format png. Text-only
  models may export PNG deliverables but must not claim visual inspection.

Usage:
  smallpen <command> [arguments] [--json]
  smallpen <command> --help
  smallpen version --json

Commands:
${PUBLIC_PATHS.map(([name, summary]) => `  ${name.padEnd(24)} ${summary}`).join("\n")}

Query examples:
  smallpen init ./acme --json
  smallpen check ./acme/acme.smallpen
  smallpen check ./acme/acme.smallpen --render --page "Tasks/Board"
  smallpen token list ./acme/acme.smallpen --theme mode/dark --json
  smallpen view ./acme/acme.smallpen --page Board --as png --json
  smallpen changes ./acme/acme.smallpen --since REVISION --json
  smallpen export ./acme/acme.smallpen --format png --json

Output:
  Defaults are summaries and artifact paths (8 KiB budget). JSON is compact.
  --full requests complete data; --base64 requests image
  bytes. JSON package receipts include cliVersion and contractRevision.
  Cache a view by contractRevision, package revision, selectors, theme and
  locale. Follow nextOperations only for information you still need.

Run smallpen <command> --help for syntax, defaults, values, examples, outputs,
errors, and relevant next commands.
`);
}

export const COMMAND_NAMES = Object.freeze(COMMANDS.map(([name]) => name));
// Every grouped action's engine has its own help text.
export function commandGuidance(command, notice) {
  const text = command === "check" ? commandOverview(command).notes.join("\n") : HELP[command];
  return text ? publicText((notice ? notice + "\n" : "") + text) : undefined;
}

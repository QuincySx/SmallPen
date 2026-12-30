#!/usr/bin/env node

import { SmallPenError } from "@smallpen/core";
import { withDraftScope } from "@smallpen/local-package";
import {
  COMMAND_CONTRACTS,
  commandContract,
  expandOptionValues,
  normalizeHelp,
  parameterExpectation,
  validateCommandArguments,
} from "./command-contract.mjs";
import { PUBLIC_COMMANDS, publicArgv, routeCommand } from "./command-tree.mjs";
import { COMMAND_NAMES, printHelp } from "./help.mjs";
import { beginArtifacts, releaseArtifacts } from "./result-files.mjs";
import { flag, isEntryPoint } from "./lib/args.mjs";
import { currentWriteState, outputConfirmation, printJson, resetWriteState, writtenOutputs } from "./lib/output.mjs";
import { observeRevision } from "./lib/check-replay.mjs";
import { changesCommand } from "./commands/changes.mjs";
import { checkCommand } from "./commands/check.mjs";
import { helpCommand, schemaCommand, versionCommand } from "./commands/discovery.mjs";
import { exportCommand } from "./commands/export.mjs";
import { initCommand } from "./commands/init.mjs";
import { tokenExportCommand, tokenListCommand } from "./commands/token.mjs";
import { viewCommand } from "./commands/view.mjs";

// Engines that take a package path and return the reply to print; a reply
// of undefined was printed already.
const ENGINES = {
  init: initCommand,
  view: viewCommand,
  export: exportCommand,
  changes: changesCommand,
  tokens: tokenListCommand,
  "token-export": tokenExportCommand,
};

async function main(args) {
  const routed = routeCommand(args);
  args = routed.args;
  // A wrapper may prepend output flags. Only the first other argument can
  // be a version probe. Keep all remaining arguments for normal validation.
  const index = args.findIndex(arg => arg !== "--json" && arg !== "--stdout");
  const globalVersion = ["--version", "-v", "-V"].includes(args[index]);
  if (globalVersion || args[index] === "version") args = ["version", ...args.toSpliced(index, 1)];
  if (args[0] === "-h") args = ["--help", ...args.slice(1)];
  args = normalizeHelp(args);
  const command = args[0];
  beginArtifacts(
    Object.hasOwn(COMMAND_CONTRACTS, command) ? command : "help",
    args,
  );
  // Both help spellings must be safe to consume with a JSON parser.
  const legacyTopic = command === "--help" && args[1] === "validate";
  if (flag(args, "--help") && (flag(args, "--json") || legacyTopic)) {
    const topic = command === "--help" ? args.slice(1) : [command, ...args.slice(1).filter(arg => ["--full", "--json", "--stdout"].includes(arg))];
    return helpCommand(["help", ...topic]);
  }
  if (!command || command === "--help") {
    printHelp(args[1]?.startsWith("-") ? undefined : args[1], {
      full: flag(args, "--full"),
      args,
    });
    return;
  }
  if (command === "help") return helpCommand(args);
  if (command === "version") return versionCommand(args, { global: globalVersion });
  if (command === "schema") return schemaCommand(args);
  if (command === "check") return checkCommand(args);
  // Only grouped commands and the shared ones are public: an engine name
  // typed directly ("tokens") points to its grouped path.
  if (
    !routed.route &&
    COMMAND_NAMES.includes(command) &&
    !["init", "view", "changes", "export"].includes(command)
  ) {
    // validate became check --render.
    const path = command === "validate" ? ["check", "--render"] : publicArgv([command]);
    throw new SmallPenError(
      "unknown_command",
      `Unknown command: ${command}${path[0] !== command ? `; use smallpen ${path.join(" ")}` : ""}`,
      {
        ...(path[0] !== command ? { suggestion: path.join(" ") } : {}),
        validCommands: PUBLIC_COMMANDS.map(({ command: name }) => name),
      },
    );
  }
  if (!COMMAND_NAMES.includes(command)) {
    const path = publicArgv([command]);
    const suggestion = path[0] !== command ? path.join(" ") : undefined;
    throw new SmallPenError("unknown_command", `Unknown command: ${command}${suggestion ? `; use smallpen ${suggestion}` : ""}`, {
      validCommands: PUBLIC_COMMANDS.map(({ command }) => command),
      ...(suggestion ? { suggestion, nextOperations: [{ operation: "smallpen.help", argv: ["help", ...path, "--json"] }] } : {}),
    });
  }
  if (flag(args, "--help")) {
    printHelp(command, { full: flag(args, "--full"), args });
    return;
  }
  if (!routed.route) args = validateCommandArguments(command, args);
  executionArgs = args;
  const reply = await ENGINES[command](args[1], args);
  const historyWarning = reply?.revision && command !== "init" && !flag(args, "--draft")
    ? await observeRevision(args[1], reply.revision) : undefined;
  if (reply !== undefined) {
    const retained = flag(args, "--output") && ["view", "export", "token-export"].includes(command);
    const temporary = !retained && writtenOutputs().length > 0;
    printJson({
      ...reply,
      ...(historyWarning ? { warnings: [...(reply.warnings ?? []), historyWarning] } : {}),
      ...(retained || temporary ? outputConfirmation() : {}),
      ...(temporary ? { temporary: true, outputNote: "Each call creates new temporary files. Set --output for a stable destination." } : {}),
      ...(flag(args, "--locale") && !reply.labels ? {
        localeNote: "--locale affects translated labels only. This result has no translated labels.",
      } : {}),
    }, args);
  }
}

function errorDetails(error, args) {
  let details = error instanceof SmallPenError ? error.details : {};
  if (writtenOutputs().length) details = { ...details, written: writtenOutputs() };
  const parameters = Object.hasOwn(COMMAND_CONTRACTS, args[0])
    ? commandContract(args[0]).parameters
    : {};
  const parameterField = details.field ?? details.path;
  if (Object.hasOwn(parameters, parameterField)) {
    const parameter = parameters[parameterField];
    const position = args.indexOf(parameter.option);
    const value = position === -1 ? undefined : args[position + 1];
    details = {
      expected: parameterExpectation(parameter),
      expectedType: parameter.type,
      received: value === undefined || value.startsWith("--") ? null : value,
      field: parameterField,
      path: parameter.option,
      nextOperations: [
        {
          argv: ["schema", "command", args[0], "--json"],
          operation: "smallpen.schema",
        },
      ],
      ...details,
    };
  }
  if (details.schemaCommand && !details.nextOperations) {
    details = {
      ...details,
      nextOperations: [
        {
          argv: [...details.schemaCommand.split(" ").slice(1), "--json"],
          operation: "smallpen.schema",
        },
      ],
    };
  }
  if (!flag(args, "--full") && details.allowedFields?.length > 20) {
    const preferred = details.suggestion?.split(".")[0];
    details = {
      ...details,
      allowedFieldCount: details.allowedFields.length,
      allowedFields: [
        ...new Set([
          ...(preferred ? [preferred] : []),
          ...details.allowedFields,
        ]),
      ].slice(0, 5),
      allowedFieldsTruncated: true,
    };
  }
  if (error?.code === "unknown_option" && typeof details.command === "string") {
    return {
      ...details,
      nextOperations: [
        ...(details.nextOperations ?? []),
        { argv: [details.command, "--help"], operation: "smallpen.help" },
      ],
      recovery:
        "Read this command's parameter schema and correct the option before retrying. No operation was applied.",
    };
  }
  if (error?.code === "unknown_command") {
    return {
      ...details,
      nextOperations: [
        ...(details.suggestion === "check --render" ? [{
          argv: ["schema", "command", "check", "--json"], operation: "smallpen.schema",
        }] : []),
        {
          argv: ["schema", "commands", "--json"],
          operation: "smallpen.schema",
        },
      ],
    };
  }
  return details;
}

let executionArgs = [];

export async function executeCli(args) {
  args = expandOptionValues(args);
  resetWriteState();
  process.exitCode = 0;
  executionArgs = args;
  try {
    await withDraftScope(() => main(args));
  } catch (error) {
    if (error.code === "ELOOP")
      error = new SmallPenError("invalid_path", "The path contains a symbolic link loop. Use a path to the actual file or directory.",
        { path: error.path, reason: error.code });
    printJson({
      error: {
        code: error instanceof SmallPenError ? error.code : "internal_error",
        details: errorDetails(error, executionArgs),
        writeState: error?.details?.replayed ? "unchanged" : currentWriteState(),
        message: error instanceof Error ? error.message : String(error),
      },
    }, args);
    process.exitCode = 1;
  } finally {
    releaseArtifacts();
  }
  return process.exitCode ?? 0;
}

if (isEntryPoint(import.meta)) {
  await executeCli(process.argv.slice(2));
}

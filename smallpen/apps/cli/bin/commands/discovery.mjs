import { readFile } from "node:fs/promises";
import { SmallPenError } from "@smallpen/core";
import { contractRevision as cliContractRevision } from "../daemon-build.cjs";
import { commandContract, validateCommandArguments } from "../command-contract.mjs";
import { COMMAND_GROUPS, discoveryPath, groupDefinition, groupRoute } from "../command-tree.mjs";
import { commandGuidance, helpWithInput, printHelp } from "../help.mjs";
import { printBriefHelp } from "../help-topics.mjs";
import { schemaTopic } from "../schema.mjs";
import { discoveryArguments, flag, integerOption } from "../lib/args.mjs";
import { printJson } from "../lib/output.mjs";

const source = (path) => readFile(new URL(path, import.meta.url), "utf8");

async function packageVersion() {
  return JSON.parse(await source("../../package.json"));
}

export function helpCommand(args) {
  if (flag(args, "--help")) {
    printHelp("help", { full: flag(args, "--full"), args });
    return;
  }
  const [requested, section] = discoveryPath(...discoveryArguments("help", args));
  const notice = requested === "validate" ? "The validate command was removed. Use check --render." : undefined;
  const topic = notice ? "check" : requested;
  const full = flag(args, "--full");
  const value = helpWithInput(topic, section, { full });
  if (notice) {
    value.usage = "smallpen check <package> --render [options]";
    value.notes = [notice, ...value.notes];
  }
  // A grouped action's full help is its engine's text, under its path.
  const route = topic && section && COMMAND_GROUPS[topic] && !groupDefinition(topic, section) ? groupRoute(topic, section) : undefined;
  const fullTopic = route ? route.engine : !COMMAND_GROUPS[topic] && !["workflow", "rules", "skills"].includes(topic) ? topic : undefined;
  if (flag(args, "--json"))
    printJson(
      full && fullTopic
        ? { ...commandContract(route ? route.name : fullTopic), guidance: commandGuidance(fullTopic, notice), ...(value.input ? { input: value.input } : {}) }
        : value,
      args,
    );
  else if (full && fullTopic) printHelp(fullTopic, { full, route, input: value.input, args, notice });
  else printBriefHelp(topic, section, { full, value, args });
}

export async function versionCommand(args, { global = false } = {}) {
  if (flag(args, "--help")) {
    printHelp("version", { full: flag(args, "--full"), args });
    return;
  }
  validateCommandArguments("version", ["version", "", ...args.slice(1)]);
  const { name, version } = await packageVersion();
  if (global && !flag(args, "--json"))
    process.stdout.write(`${name} ${version}\n`);
  else if (flag(args, "--json")) printJson({
    name, version,
    contractRevision: await cliContractRevision(),
    checkOptions: Object.values(commandContract("check").parameters).map(p => p.option).sort(),
  }, args);
  else printJson({ name, version }, args);
}

export { cliContractRevision };

export async function schemaCommand(args) {
  if (flag(args, "--help")) {
    printHelp("schema", { full: flag(args, "--full"), args });
    return;
  }
  const positional = discoveryArguments("schema", args);
  if ((args.includes("--limit") || args.includes("--offset")) && !["commands", "operations"].includes(positional[0]))
    throw new SmallPenError(
      "invalid_schema_pagination",
      "Pagination applies only to schema commands or operations",
      {
        nextOperations: [
          {
            operation: "smallpen.schema",
            argv: ["schema", "commands", "--json"],
          },
        ],
      },
    );
  const { version: cliVersion } = await packageVersion();
  printJson({
    ...schemaTopic(positional[0], positional[1], {
      action: positional[2],
      full: flag(args, "--full"),
      limit: args.includes("--limit")
        ? integerOption(args, "--limit")
        : undefined,
      offset: integerOption(args, "--offset"),
    }),
    cliVersion,
    contractRevision: await cliContractRevision(),
  }, args);
}

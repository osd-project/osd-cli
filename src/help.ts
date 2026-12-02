/**
 * Builds the stable JSON command surface for `osd --help-json`.
 *
 * Generated from the live commander tree at runtime, never hand-written, so
 * it cannot drift from the argument parser. The shape is validated in CI
 * against test/fixtures/help-json.schema.json.
 */
import type { Command } from "commander";
import { CLI_VERSION, REFRESH_COMMAND } from "./updates.js";

export interface OptionJson {
  flags: string;
  description: string;
  default?: unknown;
}

export interface CommandJson {
  name: string;
  description: string;
  arguments: string[];
  options: OptionJson[];
  subcommands?: CommandJson[];
}

function commandJson(cmd: Command): CommandJson {
  const json: CommandJson = {
    name: cmd.name(),
    description: cmd.description() ?? "",
    // Argument names arrive without their brackets ("query" for "<query>").
    arguments: cmd.registeredArguments.map((argument) => argument.name()),
    options: cmd.options.map((option) => {
      // Commander types `description` as a plain string property on Option.
      // Defaults are deliberately omitted: some are derived from the
      // environment (e.g. OSD_REGISTRY_URL), which would make this stable
      // surface machine-dependent and could leak a private registry URL.
      return { flags: option.flags, description: option.description ?? "" };
    }),
  };
  const subcommands = cmd.commands.map(commandJson);
  if (subcommands.length > 0) json.subcommands = subcommands;
  return json;
}

export function buildHelpJson(program: Command): {
  name: string;
  version: string;
  description: string;
  options: OptionJson[];
  commands: CommandJson[];
} {
  return {
    name: program.name(),
    version: CLI_VERSION,
    description: program.description() ?? "",
    // Program-level options (e.g. --allow-private-addresses) are part of the
    // stable surface too. Defaults omitted as in commandJson.
    options: program.options.map((option) => ({ flags: option.flags, description: option.description ?? "" })),
    // The hidden cache-refresher is an internal, not part of the surface.
    commands: program.commands.filter((cmd) => cmd.name() !== REFRESH_COMMAND).map(commandJson),
  };
}

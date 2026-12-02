#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { Args } from "./args.js";
import { type Command, commands } from "./commands.js";
import { describe, EXIT, usageError } from "./errors.js";
import { cell, note, print, toJson } from "./io.js";

const GLOBAL = { json: { type: "boolean" }, help: { type: "boolean", short: "h" } } as const;

function help(prefix = ""): string {
  const names = Object.keys(commands).filter((name) => `${name} `.startsWith(prefix && `${prefix} `));
  const width = Math.max(...names.map((name) => name.length));
  return [
    `Usage: postyard ${prefix ? `${prefix} ` : ""}<command> [options]`,
    "",
    ...names.map((name) => `  ${name.padEnd(width)}  ${commands[name]?.summary}`),
    "",
    "Every command takes --json and --help. The API key comes from POSTYARD_API_KEY or `postyard login`.",
  ].join("\n");
}

function commandHelp(name: string, command: Command): string {
  const usage = ["Usage: postyard", name, ...command.positionals.map((p) => `<${p}>`), command.usage, "[--json]"];
  return `${usage.filter(Boolean).join(" ")}\n\n${command.summary}.`;
}

async function run(argv: string[]): Promise<void> {
  // Leading flags, as in `postyard --json whoami`, belong to the command.
  const first = argv.findIndex((arg) => !arg.startsWith("-"));
  const words = first < 0 ? [] : argv.slice(first);
  const flags = first < 0 ? argv : argv.slice(0, first);
  if (words.length === 0 || words[0] === "help") {
    if (flags.includes("--version")) {
      const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string };
      return print(version);
    }
    const known = flags.every((flag) => ["--help", "-h", "--json"].includes(flag));
    if (!known) throw usageError(`unknown option ${flags[0]}`);
    return print(help());
  }

  const name = [words.slice(0, 2).join(" "), words[0] ?? ""].find((candidate) => Object.hasOwn(commands, candidate));
  const command = name === undefined ? undefined : commands[name];
  if (name === undefined || !command) {
    const group = words[0] ?? "";
    const isGroup = Object.keys(commands).some((candidate) => candidate.startsWith(`${group} `));
    if (isGroup && (words.length === 1 || words[1]?.startsWith("-"))) return print(help(group));
    throw usageError("unknown command; see postyard --help");
  }

  const rest = words.slice(name.split(" ").length);
  const args = new Args([...flags, ...rest], { ...GLOBAL, ...command.options }, command.positionals);
  if (args.flag("help")) return print(commandHelp(name, command));
  const result = await command.run(args);
  if (args.flag("json")) print(toJson(result.data));
  else result.show();
}

function report(error: unknown, json: boolean): void {
  const { report: problem, exitCode } = describe(error);
  process.exitCode = exitCode;
  if (json) return note(toJson({ error: problem }));
  const id = problem.request_id ? ` (request ${cell(problem.request_id)})` : "";
  note(`postyard: ${cell(problem.message)} [${cell(problem.code)}]${id}`);
  if (problem.retry_after !== null) note(`Try again in ${problem.retry_after} seconds.`);
  const unknownOutcome =
    exitCode === EXIT.unavailable || ["idempotency_in_flight", "unexpected_response"].includes(problem.code);
  if (problem.idempotency_key && unknownOutcome) {
    note(
      `The message may have been sent. To try again without sending twice, repeat the command with the same API key and --idempotency-key ${problem.idempotency_key}`,
    );
  }
}

// `postyard inbox list | head` closes the pipe early.
process.stdout.on("error", (error: NodeJS.ErrnoException) => {
  if (error.code === "EPIPE") process.exit(EXIT.ok);
  throw error;
});

const argv = process.argv.slice(2);
try {
  await run(argv);
} catch (error) {
  report(error, argv.includes("--json"));
}

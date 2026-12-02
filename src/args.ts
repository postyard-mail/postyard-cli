import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { usageError } from "./errors.js";
import { readStdin } from "./io.js";

export type OptionSpec = Record<string, { type: "string" | "boolean"; multiple?: boolean; short?: string }>;

type Values = Record<string, string | boolean | (string | boolean)[] | undefined>;

/** The options and positional arguments of one command. */
export class Args {
  readonly #values: Values;
  readonly positionals: string[];

  constructor(argv: string[], options: OptionSpec, names: string[]) {
    let parsed: { values: Values; positionals: string[] };
    try {
      parsed = parseArgs({ args: argv, options, allowPositionals: true, strict: true });
    } catch (error) {
      // The first sentence: the rest is about how to escape a leading dash.
      throw usageError((error as Error).message.split(". ")[0] ?? "wrong options");
    }
    this.#values = parsed.values;
    this.positionals = parsed.positionals;
    if (this.flag("help")) return;
    // The values are not repeated: `postyard login <key>` would print the key.
    if (parsed.positionals.length > names.length) throw usageError("too many arguments");
    const missing = names[parsed.positionals.length];
    if (missing) throw usageError(`<${missing}> is missing`);
  }

  at(index: number): string {
    return this.positionals[index] ?? "";
  }

  flag(name: string): boolean {
    return this.#values[name] === true;
  }

  string(name: string): string | undefined {
    const value = this.#values[name];
    return typeof value === "string" ? value : undefined;
  }

  required(name: string): string {
    const value = this.string(name);
    if (!value) throw usageError(`--${name} is missing`);
    return value;
  }

  integer(name: string): number | undefined {
    const value = this.string(name);
    if (value === undefined) return undefined;
    if (!/^\d+$/.test(value)) throw usageError(`--${name} must be a number`);
    return Number(value);
  }

  oneOf<T extends string>(name: string, allowed: readonly T[]): T | undefined {
    const value = this.string(name);
    if (value === undefined) return undefined;
    if (!(allowed as readonly string[]).includes(value)) {
      throw usageError(`--${name} must be one of ${allowed.join(", ")}`);
    }
    return value as T;
  }

  /** Repeated and comma-separated values, such as `--to a@example.com,b@example.com --to c@example.com`. */
  list(name: string): string[] {
    const values = this.#values[name];
    return (Array.isArray(values) ? values : [])
      .flatMap((value) => String(value).split(","))
      .map((value) => value.trim())
      .filter(Boolean);
  }

  /** `--text`, `--text-file` and `--html-file`, where a file of `-` is stdin. */
  async body(): Promise<{ text?: string; html?: string }> {
    const [text, textFile, htmlFile] = [this.string("text"), this.string("text-file"), this.string("html-file")];
    if (text !== undefined && textFile !== undefined) throw usageError("give --text or --text-file, not both");
    if (textFile === "-" && htmlFile === "-") throw usageError("only one file can be stdin");
    if (text === undefined && textFile === undefined && htmlFile === undefined) {
      throw usageError("give the body with --text, --text-file or --html-file");
    }
    const body: { text?: string; html?: string } = {};
    if (text !== undefined) body.text = text;
    if (textFile !== undefined) body.text = await readFile("text-file", textFile);
    if (htmlFile !== undefined) body.html = await readFile("html-file", htmlFile);
    return body;
  }
}

async function readFile(option: string, path: string): Promise<string> {
  if (path === "-") return readStdin();
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw usageError(`--${option}: cannot read ${path} (${(error as NodeJS.ErrnoException).code})`);
  }
}

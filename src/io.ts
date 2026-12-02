import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { cancelled } from "./errors.js";

const color = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR && process.env.TERM !== "dumb";
export const bold = (text: string): string => (color ? `\u001b[1m${text}\u001b[22m` : text);

/** Removes what could drive the terminal: email content is written by strangers. */
export function clean(text: string): string {
  return text.replace(/[^\P{Cc}\n\t]|\p{Bidi_Control}/gu, "");
}

/** The same, on one line: a line break could start a line that looks like one of ours. */
export const cell = (text: string): string => clean(text.replace(/\s+/g, " ")).trim();

export function print(text = ""): void {
  process.stdout.write(`${text}\n`);
}

/** For people: hints, questions and errors. Never part of the output. */
export function note(text: string): void {
  process.stderr.write(`${text}\n`);
}

export function toJson(value: unknown): string {
  // JSON leaves DEL and the C1 controls as they are, and some terminals obey them.
  return JSON.stringify(value, null, 2).replace(
    /[\u007f-\u009f]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

export function table(header: string[], rows: string[][]): void {
  if (rows.length === 0) return note("Nothing to list.");
  const cells = rows.map((row) => row.map(cell));
  const widths = header.map((title, i) => Math.max(title.length, ...cells.map((row) => (row[i] ?? "").length)));
  const line = (row: string[]) => row.map((text, i) => text.padEnd(widths[i] ?? 0)).join("  ").trimEnd();
  print(bold(line(header)));
  for (const row of cells) print(line(row));
}

/** `Label: value` lines, without the empty ones. */
export function fields(entries: [string, string | null | undefined][]): void {
  const shown = entries.filter((entry): entry is [string, string] => Boolean(entry[1]));
  const width = Math.max(0, ...shown.map(([label]) => label.length)) + 1;
  for (const [label, value] of shown) print(`${bold(`${label}:`.padEnd(width))} ${cell(value)}`);
}

export async function readStdin(): Promise<string> {
  process.stdin.setEncoding("utf8");
  let text = "";
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

export const interactive = (): boolean => Boolean(process.stdin.isTTY && process.stderr.isTTY);

/** Asks on the terminal. A hidden answer is not echoed. */
export function ask(question: string, hidden = false): Promise<string> {
  const silent = new Writable({ write: (_chunk, _encoding, done) => done() });
  process.stderr.write(question);
  return new Promise((resolve, reject) => {
    const rl = createInterface({
      input: process.stdin,
      output: hidden ? silent : process.stderr,
      terminal: true,
      historySize: 0,
      prompt: "",
    });
    let answer: string | undefined;
    rl.once("line", (line) => {
      answer = line;
      rl.close();
    });
    rl.once("SIGINT", () => rl.close());
    rl.once("close", () => {
      if (hidden || answer === undefined) process.stderr.write("\n");
      if (answer === undefined) reject(cancelled());
      else resolve(answer);
    });
  });
}

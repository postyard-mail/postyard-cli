import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CliError, EXIT, usageError } from "./errors.js";

export function configPath(): string {
  const base =
    process.env.XDG_CONFIG_HOME ||
    (process.platform === "win32" && process.env.APPDATA) ||
    join(homedir(), ".config");
  return join(base, "postyard", "config.json");
}

/** An API key and the API it is sent to. */
export interface Credentials {
  apiKey: string;
  baseUrl: string;
}

/** The API of `POSTYARD_BASE_URL`, or the default one. */
export function baseUrlFromEnv(): string {
  return checkedBaseUrl(process.env.POSTYARD_BASE_URL || "https://api.postyard.dev");
}

/**
 * The key of `POSTYARD_API_KEY`, else of the file `postyard login` wrote. A saved key goes only to
 * the API it was saved for.
 */
export function loadCredentials(): Credentials {
  const apiKey = process.env.POSTYARD_API_KEY?.trim();
  if (apiKey) return { apiKey, baseUrl: baseUrlFromEnv() };
  const saved = readConfig();
  if (!saved) throw new CliError("no_api_key", "no API key: set POSTYARD_API_KEY or run `postyard login`", EXIT.auth);
  if (process.env.POSTYARD_BASE_URL && baseUrlFromEnv() !== saved.baseUrl) {
    throw new CliError(
      "config_base_url",
      `the saved API key is for ${saved.baseUrl}, not for POSTYARD_BASE_URL (${baseUrlFromEnv()}); run \`postyard login\` with that POSTYARD_BASE_URL, or set POSTYARD_API_KEY`,
      EXIT.auth,
    );
  }
  return saved;
}

/** Without https, others on the network could read the key. A server on this computer may do without. */
function checkedBaseUrl(text: string): string {
  let url: URL | undefined;
  try {
    url = new URL(text);
  } catch {
    // Refused below.
  }
  const loopback = url !== undefined && /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
  const allowed = url?.protocol === "https:" || (url?.protocol === "http:" && loopback);
  if (!url || !allowed || url.username || url.password || url.search || url.hash) {
    throw usageError("the API's address (POSTYARD_BASE_URL) must be an https:// URL, or http:// for localhost");
  }
  return url.href.replace(/\/+$/, "");
}

function readConfig(): Credentials | undefined {
  const path = configPath();
  let text: string;
  try {
    if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
      throw new CliError("config_permissions", `others can read ${path}; run: chmod 600 '${path}'`, EXIT.auth);
    }
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const saved = JSON.parse(text) as { api_key?: unknown; base_url?: unknown } | null;
    if (typeof saved?.api_key === "string" && typeof saved.base_url === "string") {
      return { apiKey: saved.api_key, baseUrl: checkedBaseUrl(saved.base_url) };
    }
  } catch {
    // Not JSON, or not an address a key may go to.
  }
  throw new CliError("config_invalid", `${path} is not valid; run \`postyard login\` again`, EXIT.auth);
}

/** Writes a new file and renames it, so the key is never in a file others can read. */
export function saveCredentials({ apiKey, baseUrl }: Credentials): string {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  // A directory that was already there keeps its mode.
  if (process.platform !== "win32") chmodSync(dirname(path), 0o700);
  const temporary = `${path}.${process.pid}`;
  try {
    writeFileSync(temporary, `${JSON.stringify({ base_url: baseUrl, api_key: apiKey }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
  return path;
}

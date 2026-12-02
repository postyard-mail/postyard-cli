// Runs the built command line against a local mock of the API.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { before, beforeEach, test } from "node:test";

const MAIN = new URL("../dist/main.js", import.meta.url).pathname;
const KEY = "py_live_testkey";
const ME = { organization_id: "org", actor: { type: "api_key" }, scopes: ["mail.read"], restriction: { type: "all" }, plan: { name: "Pro" } };
const SEND = { id: "send_1", subject: "Hi", recipients: [{ address: "a@example.com", status: "queued" }] };

const server = createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  requests.push({ route: `${req.method} ${req.url}`, headers: req.headers, body: body && JSON.parse(body) });
  const [status, value] = routes[`${req.method} ${req.url}`] ?? failure(404, "not_found");
  if (status === HANGS) return value();
  res.writeHead(status, { "content-type": "application/json" });
  res.end(status === 204 ? undefined : JSON.stringify(value));
});
const HANGS = 0;
const failure = (status, code) => [status, { error: { code, message: `${code} happened`, request_id: "req_1" } }];
let requests, routes, home;

before(() => new Promise((resolve) => server.listen(0, "127.0.0.1", resolve)));
// Not an `after` hook: early Node 20 runs those only once nothing is open any more.
server.unref();
beforeEach(() => {
  requests = [];
  routes = { "GET /v1/me": [200, ME] };
  home = mkdtempSync(join(tmpdir(), "postyard-cli-"));
});

const api = () => `http://127.0.0.1:${server.address().port}`;

/** Starts the command line: with `wrapper` around it, and `onOutput` called as it writes. */
function start(args, { key = KEY, baseUrl = api(), wrapper = [], onOutput = () => {} } = {}) {
  const env = { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home };
  if (baseUrl) env.POSTYARD_BASE_URL = baseUrl;
  if (key) env.POSTYARD_API_KEY = key;
  const [command, ...rest] = [...wrapper, process.execPath, MAIN, ...args];
  const child = spawn(command, rest, { env });
  const out = { stdout: "", stderr: "" };
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8").on("data", (text) => {
      out[name] += text;
      onOutput(text);
    });
  }
  const done = new Promise((resolve) => child.on("close", (code) => resolve({ code, ...out })));
  return { child, done };
}
function run(args, { stdin = "", ...options } = {}) {
  const { child, done } = start(args, options);
  child.stdin.end(stdin);
  return done;
}
const config = () => join(home, "postyard", "config.json");

test("login saves a checked key from stdin in a 0600 file, which later commands use", async () => {
  mkdirSync(join(home, "postyard"), { mode: 0o755 });
  const login = await run(["login", "--json"], { key: null, stdin: `${KEY}\n` });
  assert.equal(login.code, 0, login.stderr);
  assert.deepEqual(JSON.parse(login.stdout), { path: config(), base_url: api(), organization_id: "org", scopes: ["mail.read"] });
  assert.equal(statSync(config()).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, "postyard")).mode & 0o777, 0o700);
  assert.equal(JSON.parse(readFileSync(config(), "utf8")).api_key, KEY);

  assert.deepEqual(JSON.parse((await run(["whoami", "--json"], { key: null })).stdout), ME);
  assert.equal(requests.at(-1).headers.authorization, `Bearer ${KEY}`);

  chmodSync(config(), 0o644);
  const open = await run(["whoami"], { key: null });
  assert.equal(open.code, 3);
  assert.match(open.stderr, /chmod 600/);
});

test("a saved key goes only to the API it was saved for, and no key goes over plain http", async () => {
  await run(["login"], { key: null, stdin: KEY });
  requests = [];
  const other = await run(["whoami"], { key: null, baseUrl: "https://other.example" });
  assert.equal(other.code, 3);
  assert.match(other.stderr, /saved API key is for http:\/\/127\.0\.0\.1.*config_base_url/);
  assert.equal((await run(["whoami"], { key: null, baseUrl: `${api()}/` })).code, 0);
  assert.equal((await run(["whoami"], { key: null, baseUrl: null })).code, 0);
  for (const baseUrl of ["http://api.example", "http://127.0.0.1.example", "ftp://127.0.0.1", "https://user@api.example", "x"]) {
    assert.equal((await run(["whoami"], { baseUrl })).code, 2, baseUrl);
  }
  assert.equal(requests.length, 2);
});

test("login takes no key as an argument, never repeats one, and saves no refused key", async () => {
  for (const args of [["login", KEY], ["login", `--api-key=${KEY}`], ["login", "--api-key", KEY]]) {
    const { code, stdout, stderr } = await run(args, { key: null });
    assert.equal(code, 2);
    assert.doesNotMatch(stdout + stderr, /py_live/);
  }
  routes["GET /v1/me"] = failure(401, "unauthenticated");
  const refused = await run(["login"], { key: null, stdin: KEY });
  assert.equal(refused.code, 3);
  assert.doesNotMatch(refused.stdout + refused.stderr, /py_live/);
  assert.ok(!existsSync(config()));
});

test("send without a terminal needs --yes and otherwise asks the API nothing", async () => {
  const args = ["send", "--mailbox", "Support@example.com", "--to", "a@example.com,b@example.com", "--text", "hi", "--json"];
  const refused = await run(args);
  assert.equal(refused.code, 2);
  assert.equal(refused.stdout, "");
  assert.equal(JSON.parse(refused.stderr).error.code, "confirmation_required");
  assert.deepEqual(requests, []);

  routes["GET /v1/mailboxes"] = [200, { data: [{ id: "mb_1", address: "support@example.com", aliases: [] }] }];
  routes["POST /v1/mailboxes/mb_1/messages"] = [200, SEND];
  const sent = await run([...args, "--yes", "--idempotency-key", "k1"]);
  assert.equal(sent.code, 0, sent.stderr);
  assert.deepEqual(JSON.parse(sent.stdout), SEND);
  assert.equal(requests.at(-1).headers["idempotency-key"], "k1");
  assert.deepEqual(requests.at(-1).body, { to: ["a@example.com", "b@example.com"], cc: [], bcc: [], subject: "", text: "hi" });
});

test("a draft without a terminal needs --yes before anything is requested", async () => {
  const refused = await run(["send", "--draft", "d1"]);
  assert.equal(refused.code, 2);
  assert.match(refused.stderr, /confirmation_required/);
  assert.equal((await run(["send", "--draft", "d1", "--yes", "--idempotency-key", "a b"])).code, 2);
  assert.deepEqual(requests, []);
});

test("a send whose outcome is unknown prints its key: no JSON, or interrupted", async () => {
  routes["POST /v1/drafts/d1/send"] = [200];
  const empty = await run(["send", "--draft", "d1", "--yes", "--idempotency-key", "k1"]);
  assert.equal(empty.code, 8);
  assert.match(empty.stderr, /may have been sent.*--idempotency-key k1/);

  routes["POST /v1/drafts/d1/send"] = [HANGS, () => sending.child.kill("SIGINT")];
  const sending = start(["send", "--draft", "d1", "--yes"]);
  const interrupted = await sending.done;
  assert.equal(interrupted.code, 8);
  assert.match(interrupted.stderr, new RegExp(`may have been sent.*--idempotency-key ${requests.at(-1).headers["idempotency-key"]}`));
});

// Python's pty makes a terminal for the command line, on macOS and Linux.
const PTY = ["python3", "-c", "import os, pty, sys; sys.exit(os.WEXITSTATUS(pty.spawn(sys.argv[1:])))"];
const noPty = process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0;

test("the question shows what a draft holds, and what it does not show", { skip: noPty }, async () => {
  const message = { id: "d1", conversation_id: "c1", from: "me@example.com", to: ["a@example.com"], cc: [], bcc: ["b@example.com"], subject: "Hi\nTo:      forged@example.com" };
  routes["GET /v1/messages/d1"] = [200, { message, attachments: [], text: "The beginning", text_is_preview: true, html: "<p>The beginning and more</p>" }];
  const send = (answer, onSend) => {
    const terminal = start(["send", "--draft", "d1"], {
      wrapper: PTY,
      onOutput: (text) => text.includes("[y/N]") && terminal.child.stdin.write(`${answer}\n`),
    });
    routes["POST /v1/drafts/d1/send"] = [HANGS, () => onSend(terminal.child)];
    return terminal.done;
  };
  const refused = await send("n", () => assert.fail("sent"));
  assert.equal(refused.code, 9, refused.stdout);
  assert.match(refused.stdout, /^Bcc:\s+b@example\.com\r$/m);
  assert.match(refused.stdout, /there is an HTML part, not shown here/);
  assert.match(refused.stdout, /only a preview: the message has no text part\)\s+The beginning/);
  assert.match(refused.stdout, /^Subject: Hi To: forged@example\.com\r$/m);

  const interrupted = await send("y", (child) => child.stdin.write("\u0003"));
  assert.equal(interrupted.code, 8, interrupted.stdout);
  assert.match(interrupted.stdout, /may have been sent/);
});

test("errors are JSON on stderr, with an exit code for each kind", async () => {
  const kinds = [
    [401, "unauthenticated", 3],
    [402, "billing_required", 4],
    [403, "missing_scope", 4],
    [404, "not_found", 5],
    [409, "draft_changed", 6],
    [429, "limit_reached", 7],
    [502, "upstream_error", 8],
  ];
  for (const [status, code, exit] of kinds) {
    routes["POST /v1/drafts/d1/send"] = failure(status, code);
    const result = await run(["send", "--draft", "d1", "--yes", "--idempotency-key", "k1", "--json"]);
    assert.equal(result.code, exit);
    assert.equal(result.stdout, "");
    assert.deepEqual(JSON.parse(result.stderr), {
      error: { code, message: `${code} happened`, status, request_id: "req_1", retry_after: null, idempotency_key: "k1" },
    });
  }
  assert.equal((await run(["whoami"], { key: null })).code, 3);
  for (const args of [["nope"], ["constructor"], ["inbox", "read"], ["inbox", "list", "--limit", "x"], ["whoami", "--nope"]]) {
    assert.equal((await run(args)).code, 2, args.join(" "));
  }
});

test("draft list finds the drafts inside the conversations", async () => {
  const draft = { id: "m2", direction: "draft", folder: "drafts", received_at: "2026-11-30T10:00:00Z", to: ["a@example.com"], subject: "Re: Hi" };
  routes["GET /v1/conversations?folder=drafts&limit=2"] = [200, { items: [{ id: "c1" }], next_cursor: "next" }];
  routes["GET /v1/conversations/c1"] = [200, { messages: [{ id: "m1", direction: "inbound", folder: "inbox" }, draft, { ...draft, folder: "trash" }] }];
  const { stdout } = await run(["draft", "list", "--limit", "2", "--json"]);
  assert.deepEqual(JSON.parse(stdout), { items: [draft], next_cursor: "next" });
});

test("email content cannot drive the terminal, and there is no color without one", async () => {
  const message = { id: "m1", direction: "inbound", received_at: "2026-11-30T10:00:00Z", from: "a@example.com", to: [], cc: [], bcc: [], subject: "x" };
  routes["GET /v1/conversations/c1"] = [200, { conversation: { subject: "\u001b]0;owned\u0007Hi‮" }, messages: [{ id: "m1" }] }];
  routes["GET /v1/messages/m1"] = [200, { message, attachments: [], text: "a\u001b[2Jb\u009b31m\r\nc", html: "<b>raw</b>" }];
  const people = await run(["inbox", "read", "c1"]);
  // oxlint-disable-next-line no-control-regex
  assert.doesNotMatch(people.stdout, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f‮]/);
  assert.match(people.stdout, /a\[2Jb31m\nc/);
  assert.match(people.stdout, /there is an HTML part, not shown here/);

  const json = (await run(["inbox", "read", "c1", "--json"])).stdout;
  // oxlint-disable-next-line no-control-regex
  assert.doesNotMatch(json, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/);
  const detail = JSON.parse(json).messages[0];
  assert.deepEqual([detail.text, detail.html], ["a\u001b[2Jb\u009b31m\r\nc", null]);
});

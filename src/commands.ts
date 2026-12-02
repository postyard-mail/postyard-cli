import {
  type ConversationSummary,
  type DomainDetail,
  type DraftInput,
  type MessageDetail,
  type MessageView,
  Postyard,
  type SendView,
} from "@postyard-mail/sdk";
import type { Args, OptionSpec } from "./args.js";
import { baseUrlFromEnv, loadCredentials, saveCredentials } from "./config.js";
import { cancelled, CliError, EXIT, usageError } from "./errors.js";
import { ask, bold, cell, clean, fields, interactive, note, print, readStdin, table } from "./io.js";

/** What a command answers: `data` is printed with `--json`, `show` writes it for people. */
export interface Result {
  data: unknown;
  show: () => void;
}

export interface Command {
  summary: string;
  /** The positional arguments, all required. */
  positionals: string[];
  /** How the options look in the help. */
  usage?: string;
  options: OptionSpec;
  run: (args: Args) => Promise<Result>;
}

const FOLDERS = ["inbox", "sent", "drafts", "junk", "all"] as const;

const client = (credentials = loadCredentials()): Postyard => new Postyard(credentials);

// --- Lookups by address or name, so that a person need not copy ids ------------------------------

async function mailboxId(postyard: Postyard, idOrAddress: string): Promise<string> {
  if (!idOrAddress.includes("@")) return idOrAddress;
  const wanted = idOrAddress.toLowerCase();
  const { data } = await postyard.mailboxes.list();
  const found = data.find((m) => [m.address, ...m.aliases].some((address) => address.toLowerCase() === wanted));
  if (!found) throw new CliError("not_found", `no mailbox ${idOrAddress}`, EXIT.notFound);
  return found.id;
}

async function optionalMailboxId(postyard: Postyard, args: Args): Promise<string | undefined> {
  const mailbox = args.string("mailbox");
  return mailbox === undefined ? undefined : mailboxId(postyard, mailbox);
}

async function domainId(postyard: Postyard, idOrName: string): Promise<string> {
  if (!idOrName.includes(".")) return idOrName;
  const { data } = await postyard.domains.list();
  const found = data.find((d) => d.name === idOrName.toLowerCase());
  if (!found) throw new CliError("not_found", `no domain ${idOrName}`, EXIT.notFound);
  return found.id;
}

// --- Output for people ---------------------------------------------------------------------------

const when = (iso: string): string => iso.slice(0, 16).replace("T", " ");

function showMore(cursor: string | null | undefined): void {
  if (cursor) note(`More: --cursor ${cell(cursor)}`);
}

function showConversations(items: ConversationSummary[], cursor: string | null | undefined): void {
  table(
    ["ID", "LAST MESSAGE (UTC)", "UNREAD", "FROM", "SUBJECT"],
    items.map((c) => [
      c.id,
      when(c.last_message_at),
      c.unread ? "unread" : "",
      c.latest_from ?? c.participants[0] ?? "",
      c.subject,
    ]),
  );
  showMore(cursor);
}

/** The text of a body for people. A preview stands in for a missing text part and is not the body. */
function bodyForPeople({ text, text_is_preview }: Pick<MessageDetail, "text" | "text_is_preview">): string {
  if (!text) return "(no text)";
  const shown = clean(text).trimEnd();
  return text_is_preview ? `(only a preview: the message has no text part)\n\n${shown}` : shown;
}

function showMessage({ message: m, text, text_is_preview, html, attachments }: MessageDetail): void {
  print(bold("-".repeat(72)));
  fields([
    ["Message", m.id],
    ["State", [m.direction, m.is_read ? "" : "unread", m.is_handled ? "handled" : ""].filter(Boolean).join(", ")],
    ["Date", m.received_at],
    ["From", m.from],
    ["To", m.to.join(", ")],
    ["Cc", m.cc.join(", ")],
    ["Bcc", m.bcc.join(", ")],
    ["Subject", m.subject],
    ["Files", attachments.map((a) => `${a.name ?? "unnamed"} (${a.size} bytes, ${a.id})`).join(", ")],
    ["HTML", html ? "there is an HTML part, not shown here; --json --html prints it" : ""],
  ]);
  print(`\n${bodyForPeople({ text, text_is_preview })}\n`);
}

function showDraft(draft: MessageView): void {
  fields([
    ["Draft", draft.id],
    ["Conversation", draft.conversation_id],
    ["To", draft.to.join(", ")],
    ["Cc", draft.cc.join(", ")],
    ["Bcc", draft.bcc.join(", ")],
    ["Subject", draft.subject],
  ]);
  note("Nothing was sent.");
}

function showDomain({ domain, records }: DomainDetail): void {
  fields([
    ["Domain", domain.name],
    ["ID", domain.id],
    ["Status", domain.status],
  ]);
  print();
  table(
    ["TYPE", "HOST", "VALUE", "PRIORITY", "STATUS", "NEEDED FOR"],
    records.map((r) => [r.kind.toUpperCase(), r.host, r.value, String(r.priority ?? ""), r.status, r.requirement]),
  );
}

// --- Sending -------------------------------------------------------------------------------------

/** Without a terminal there is no one to ask, so `--yes` is needed. */
function needsConfirmation(args: Args): boolean {
  if (args.flag("yes")) return false;
  if (interactive()) return true;
  throw new CliError("confirmation_required", "sending needs --yes when there is no terminal to ask on", EXIT.usage);
}

/** Shows the message and asks. */
async function confirmSend(lines: [string, string | null | undefined][], body: string): Promise<void> {
  for (const [label, value] of lines) if (value) note(`${`${label}:`.padEnd(9)}${cell(value)}`);
  note(`\n${body}\n`);
  const answer = await ask("Send this message? [y/N] ");
  if (!/^y(es)?$/i.test(answer.trim())) throw cancelled();
}

/** Runs a send so that interrupting it still reports its key: the message may have been sent. */
async function interruptible(run: (signal: AbortSignal) => Promise<SendView>): Promise<SendView> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  // Once: a second Ctrl-C ends the process at once.
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, abort);
  try {
    return await run(controller.signal);
  } finally {
    for (const signal of ["SIGINT", "SIGTERM"]) process.off(signal, abort);
  }
}

async function draftInput(args: Args): Promise<DraftInput> {
  const to = args.list("to");
  if (to.length === 0) throw usageError("--to is missing");
  return {
    ...(args.string("from") === undefined ? {} : { from: args.string("from") }),
    to,
    cc: args.list("cc"),
    bcc: args.list("bcc"),
    subject: args.string("subject") ?? "",
    ...(await args.body()),
  };
}

async function send(args: Args): Promise<Result> {
  const idempotencyKey = args.string("idempotency-key");
  if (idempotencyKey !== undefined && !/^[\x21-\x7e]{1,255}$/.test(idempotencyKey)) {
    throw usageError("--idempotency-key must be 1 to 255 printable ASCII characters, without spaces");
  }
  const draft = args.string("draft");
  const postyard = client();
  let sent: SendView;
  if (draft !== undefined) {
    const compose = ["mailbox", "from", "subject", "text", "text-file", "html-file"].filter((o) => args.string(o) !== undefined);
    if (compose.length > 0 || ["to", "cc", "bcc"].some((o) => args.list(o).length > 0)) {
      throw usageError("--draft sends the draft as it is: leave the other message options out");
    }
    if (needsConfirmation(args)) {
      const detail = await postyard.messages.get(draft);
      const { message: m, html, attachments } = detail;
      await confirmSend(
        [
          ["From", m.from],
          ["To", m.to.join(", ")],
          ["Cc", m.cc.join(", ")],
          ["Bcc", m.bcc.join(", ")],
          ["Subject", m.subject],
          ["Files", attachments.map((a) => a.name ?? "unnamed").join(", ")],
          ["HTML", html ? `there is an HTML part, not shown here; postyard inbox read ${m.conversation_id} --json --html prints it` : ""],
        ],
        bodyForPeople(detail),
      );
    }
    sent = await interruptible((signal) => postyard.drafts.send(draft, { idempotencyKey, signal }));
  } else {
    const mailbox = args.required("mailbox");
    const input = await draftInput(args);
    if (needsConfirmation(args)) {
      const { text, html } = input;
      await confirmSend(
        [
          ["From", input.from ?? mailbox],
          ["To", input.to?.join(", ")],
          ["Cc", input.cc?.join(", ")],
          ["Bcc", input.bcc?.join(", ")],
          ["Subject", input.subject],
          ["HTML", html === undefined ? "" : text === undefined ? "only an HTML part, whose source is below" : "there is an HTML part too, not shown here"],
        ],
        clean(text ?? html ?? "").trimEnd(),
      );
    }
    const id = await mailboxId(postyard, mailbox);
    sent = await interruptible((signal) => postyard.messages.send(id, input, { idempotencyKey, signal }));
  }
  return {
    data: sent,
    show: () => {
      fields([["Send", sent.id], ["Subject", sent.subject]]);
      table(["RECIPIENT", "STATUS"], sent.recipients.map((r) => [r.address, r.status]));
    },
  };
}

// --- Commands ------------------------------------------------------------------------------------

const PAGE: OptionSpec = { limit: { type: "string" }, cursor: { type: "string" } };
const BODY: OptionSpec = { text: { type: "string" }, "text-file": { type: "string" }, "html-file": { type: "string" } };
const COMPOSE: OptionSpec = {
  mailbox: { type: "string" },
  from: { type: "string" },
  to: { type: "string", multiple: true },
  cc: { type: "string", multiple: true },
  bcc: { type: "string", multiple: true },
  subject: { type: "string" },
  ...BODY,
};
const BODY_USAGE = "(--text <text> | --text-file <path|-> | --html-file <path|->)";
const COMPOSE_USAGE = `--mailbox <id|address> --to <address>... [--cc <address>...] [--bcc <address>...] [--from <address>] [--subject <text>] ${BODY_USAGE}`;

export const commands: Record<string, Command> = {
  login: {
    summary: "Save an API key, read from stdin or a hidden prompt",
    positionals: [],
    options: {},
    run: async () => {
      const key = (process.stdin.isTTY ? await ask("API key: ", true) : await readStdin()).trim();
      if (!/^py_[\x21-\x7e]+$/.test(key)) throw usageError("that is not an API key (py_live_...)");
      const credentials = { apiKey: key, baseUrl: baseUrlFromEnv() };
      const me = await client(credentials).me.get();
      const path = saveCredentials(credentials);
      if (process.env.POSTYARD_API_KEY) note("POSTYARD_API_KEY is set and is used instead of the saved key.");
      return {
        data: { path, base_url: credentials.baseUrl, organization_id: me.organization_id, scopes: me.scopes },
        show: () => print(`Saved to ${path} for ${credentials.baseUrl}. Scopes: ${cell(me.scopes.join(", "))}`),
      };
    },
  },
  whoami: {
    summary: "Show the organization, scopes and plan of the API key",
    positionals: [],
    options: {},
    run: async () => {
      const me = await client().me.get();
      return {
        data: me,
        show: () =>
          fields([
            ["Organization", me.organization_id],
            ["Actor", me.actor.type],
            ["Scopes", me.scopes.join(", ")],
            ["Restriction", JSON.stringify(me.restriction)],
            ["Plan", me.plan.name],
          ]),
      };
    },
  },
  "mailboxes list": {
    summary: "List the mailboxes the key can reach",
    positionals: [],
    options: {},
    run: async () => {
      const list = await client().mailboxes.list();
      return {
        data: list,
        show: () =>
          table(
            ["ID", "ADDRESS", "NAME", "UNREAD", "STATUS"],
            list.data.map((m) => [m.id, m.address, m.display_name, String(m.unread_count), m.status]),
          ),
      };
    },
  },
  "inbox list": {
    summary: "List conversations, newest first",
    positionals: [],
    usage:
      "[--mailbox <id|address>] [--folder inbox|sent|drafts|junk|all] [--unread] [--unhandled] [--search <words>] [--since <RFC 3339>] [--limit <1-100>] [--cursor <cursor>]",
    options: {
      mailbox: { type: "string" },
      folder: { type: "string" },
      unread: { type: "boolean" },
      unhandled: { type: "boolean" },
      search: { type: "string" },
      since: { type: "string" },
      ...PAGE,
    },
    run: async (args) => {
      const [folder, limit] = [args.oneOf("folder", FOLDERS), args.integer("limit")];
      const postyard = client();
      const page = await postyard.conversations.list({
        mailbox_id: await optionalMailboxId(postyard, args),
        folder,
        unread_only: args.flag("unread") || undefined,
        include_handled: args.flag("unhandled") ? false : undefined,
        q: args.string("search"),
        since: args.string("since"),
        cursor: args.string("cursor"),
        limit,
      });
      return { data: page, show: () => showConversations(page.items, page.next_cursor) };
    },
  },
  "inbox read": {
    summary: "Show a conversation with its messages, oldest first. Marks nothing read",
    positionals: ["conversation-id"],
    usage: "[--html]",
    options: { html: { type: "boolean" } },
    run: async (args) => {
      const postyard = client();
      const { conversation, messages: views } = await postyard.conversations.get(args.at(0));
      const messages: MessageDetail[] = [];
      for (const { id } of views) messages.push(await postyard.messages.get(id));
      // The sender's raw HTML is large and not for people: only on request.
      const printed = args.flag("html") ? messages : messages.map((detail) => ({ ...detail, html: null }));
      return {
        data: { conversation, messages: printed },
        show: () => {
          print(bold(cell(conversation.subject)));
          messages.forEach(showMessage);
        },
      };
    },
  },
  "draft create": {
    summary: "Create a draft of a new message. Sends nothing",
    positionals: [],
    usage: COMPOSE_USAGE,
    options: COMPOSE,
    run: async (args) => {
      const mailbox = args.required("mailbox");
      const input = await draftInput(args);
      const postyard = client();
      const draft = await postyard.drafts.create(await mailboxId(postyard, mailbox), input);
      return { data: draft, show: () => showDraft(draft) };
    },
  },
  "draft reply": {
    summary: "Create a draft reply to a message. Sends nothing",
    positionals: ["message-id"],
    usage: `[--all] ${BODY_USAGE}`,
    options: { all: { type: "boolean" }, ...BODY },
    run: async (args) => {
      const input = { reply_all: args.flag("all"), ...(await args.body()) };
      const draft = await client().drafts.createReply(args.at(0), input);
      return { data: draft, show: () => showDraft(draft) };
    },
  },
  "draft list": {
    summary: "List drafts",
    positionals: [],
    usage: "[--mailbox <id|address>] [--limit <1-100>] [--cursor <cursor>]",
    options: { mailbox: { type: "string" }, ...PAGE },
    run: async (args) => {
      const limit = args.integer("limit");
      const postyard = client();
      // The API lists conversations: their drafts are among their messages.
      const page = await postyard.conversations.list({
        mailbox_id: await optionalMailboxId(postyard, args),
        folder: "drafts",
        cursor: args.string("cursor"),
        limit,
      });
      const items: MessageView[] = [];
      for (const { id } of page.items) {
        const { messages } = await postyard.conversations.get(id);
        items.push(...messages.filter((m) => m.direction === "draft" && m.folder === "drafts"));
      }
      return {
        data: { items, next_cursor: page.next_cursor ?? null },
        show: () => {
          table(
            ["ID", "DATE (UTC)", "TO", "SUBJECT"],
            items.map((m) => [m.id, when(m.received_at), m.to.join(", "), m.subject]),
          );
          showMore(page.next_cursor);
        },
      };
    },
  },
  "draft delete": {
    summary: "Delete a draft for good",
    positionals: ["draft-id"],
    options: {},
    run: async (args) => {
      await client().drafts.delete(args.at(0));
      return { data: { id: args.at(0), deleted: true }, show: () => print(`Deleted ${args.at(0)}`) };
    },
  },
  send: {
    summary: "Send a new message or a draft. Asks first, unless --yes",
    positionals: [],
    usage: `(--draft <draft-id> | ${COMPOSE_USAGE}) [--idempotency-key <key>] [--yes]`,
    options: {
      ...COMPOSE,
      draft: { type: "string" },
      "idempotency-key": { type: "string" },
      yes: { type: "boolean", short: "y" },
    },
    run: send,
  },
  "domains list": {
    summary: "List domains",
    positionals: [],
    options: {},
    run: async () => {
      const list = await client().domains.list();
      const yes = (value: boolean) => (value ? "yes" : "no");
      return {
        data: list,
        show: () =>
          table(
            ["ID", "NAME", "STATUS", "RECEIVES", "SENDS"],
            list.data.map((d) => [d.id, d.name, d.status, yes(d.can_receive), yes(d.can_send)]),
          ),
      };
    },
  },
  "domains add": {
    summary: "Add a domain and show the DNS records to publish",
    positionals: ["name"],
    options: {},
    run: async (args) => {
      const detail = await client().domains.create(args.at(0));
      return { data: detail, show: () => showDomain(detail) };
    },
  },
  "domains check": {
    summary: "Check a domain's DNS records now",
    positionals: ["id|name"],
    options: {},
    run: async (args) => {
      const postyard = client();
      const detail = await postyard.domains.check(await domainId(postyard, args.at(0)));
      return { data: detail, show: () => showDomain(detail) };
    },
  },
  "webhooks list": {
    summary: "List webhook endpoints",
    positionals: [],
    options: {},
    run: async () => {
      const list = await client().webhooks.list();
      return {
        data: list,
        show: () =>
          table(
            ["ID", "URL", "EVENTS", "STATE"],
            list.data.map((w) => [w.id, w.url, w.event_types.join(", "), w.disabled_at ? "disabled" : "active"]),
          ),
      };
    },
  },
  "webhooks create": {
    summary: "Create a webhook endpoint. Its signing secret is shown only once",
    positionals: ["url"],
    usage: "[--event <type>...] [--description <text>]",
    options: { event: { type: "string", multiple: true }, description: { type: "string" } },
    run: async (args) => {
      const events = args.list("event");
      const created = await client().webhooks.create({
        url: args.at(0),
        description: args.string("description"),
        ...(events.length > 0 ? { event_types: events } : {}),
      });
      return {
        data: created,
        show: () => {
          fields([
            ["ID", created.endpoint.id],
            ["URL", created.endpoint.url],
            ["Events", created.endpoint.event_types.join(", ")],
            ["Secret", created.secret],
          ]);
          note("Store the secret now. It is not shown again.");
        },
      };
    },
  },
};

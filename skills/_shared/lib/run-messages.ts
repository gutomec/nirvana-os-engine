// run-messages.ts — what the person tells work that is already running.
//
// Someone following a run (the desktop app's chief of staff, a bot, the CLI)
// remembers something the work needs while it runs. Waiting for the end and
// asking for a revision pays for the whole run twice, so the message goes to
// the work under way: `nrv job tell` writes it here, under the run folder's
// `_MESSAGES/`, with the brief rewritten beside it when the change alters what
// is delivered or how it is judged, and the run's events say it was sent.
//
// The worker reads it at its next step, in the session it is working in, by
// the hook its runtime runs between steps:
//   · Claude Code: a PostToolUse hook in the worker's own settings file
//     (run-workspace.ts), whose `additionalContext` the model reads after the
//     tool call it follows. Never in the person's own sessions.
//   · Codex: the engine's PostToolUse audit hook (`post codex`), installed and
//     trusted by `nrv install`; same `additionalContext`.
//   · Antigravity: the engine's PreInvocation hook, which adds a transient
//     message to every model call; there every message is re-sent each call.
// Claude Code and Codex keep what a hook added in the session, so a message
// goes once to each session that reads it: the first hook that claims the pair
// (a file created with `wx`) delivers it. A worker that starts after the
// message (a later step, a gate's revision round) gets it at its first step.
//
// The gate judges the delivery by the brief as it stands (`currentBrief`): the
// newest one sent here, followed by the messages sent since, so a change the
// person asked for is judged as asked, never as a failure to undo.
// Writing a message never touches the worker; reading one never fails a step.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { appendRunEvent, type RunActor } from "./run-events.ts";

export const MESSAGES_DIR = "_MESSAGES";
const DELIVERED_DIR = "delivered";
/** A message is a change to the work, not a new brief: longer text goes in the brief. */
export const MAX_MESSAGE_CHARS = 8000;
/** At most this many messages to one run; past it the work is better stopped and revised. */
export const MAX_MESSAGES_PER_RUN = 20;

const MESSAGE_ID_RE = /^m-[0-9a-z]{6,12}-[0-9a-f]{4}$/;

export interface RunMessage {
  id: string;
  text: string;
  sent_at: string;
  /** Who sent it, when an app or a bot says so ("desktop", "telegram", "cli"). */
  via?: string;
  /** The brief sent with it, a file in `_MESSAGES/`: it replaces the brief the run started from. */
  brief?: string;
  job?: string;
}

export const messagesDir = (runFolder: string) => path.join(runFolder, MESSAGES_DIR);

/** When the run was last taken up again after a stop: a message from before it may be the one that stopped it. */
const RESUMED_FILE = "resumed_at";
export function noteResumed(runFolder: string, now: Date = new Date()): void {
  if (!listRunMessages(runFolder).length) return;
  try { fs.writeFileSync(path.join(messagesDir(runFolder), RESUMED_FILE), now.toISOString(), "utf8"); } catch { /* the messages are then told as they were */ }
}
export function resumedAt(runFolder: string): string | null {
  try { return fs.readFileSync(path.join(messagesDir(runFolder), RESUMED_FILE), "utf8").trim() || null; } catch { return null; }
}

/** Every message of the run, oldest first. A file that cannot be read is skipped. */
export function listRunMessages(runFolder: string): RunMessage[] {
  let names: string[];
  try { names = fs.readdirSync(messagesDir(runFolder)); } catch { return []; }
  const out: RunMessage[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const id = name.slice(0, -5);
    if (!MESSAGE_ID_RE.test(id)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(messagesDir(runFolder), name), "utf8")) as RunMessage;
      if (parsed?.id === id && typeof parsed.text === "string" && typeof parsed.sent_at === "string") out.push(parsed);
    } catch { /* a write cut short */ }
  }
  return out.sort((a, b) => a.sent_at.localeCompare(b.sent_at) || a.id.localeCompare(b.id));
}

export class RunMessageRefusal extends Error {}

/**
 * Keeps a message for the run in `runFolder`, with the brief that replaces the
 * run's own when one is given, and says so in the run's events. Refused when
 * the text is empty or too long, or the run has had too many.
 */
export function sendRunMessage(
  runFolder: string,
  message: { text: string; via?: string; brief?: string | null; job?: string | null },
  now: Date = new Date(),
): RunMessage {
  const text = message.text.replace(/\r\n/g, "\n").trim();
  if (!text) throw new RunMessageRefusal("the message is empty");
  if (text.length > MAX_MESSAGE_CHARS) throw new RunMessageRefusal(`the message has ${text.length} characters; at most ${MAX_MESSAGE_CHARS}: put the rest in the brief (--brief-file)`);
  if (!fs.statSync(runFolder, { throwIfNoEntry: false })?.isDirectory()) throw new RunMessageRefusal(`the run folder ${runFolder} does not exist`);
  if (listRunMessages(runFolder).length >= MAX_MESSAGES_PER_RUN) throw new RunMessageRefusal(`the run already has ${MAX_MESSAGES_PER_RUN} messages: stop it and start the work again with the brief as it is now`);
  const dir = messagesDir(runFolder);
  fs.mkdirSync(path.join(dir, DELIVERED_DIR), { recursive: true });
  const id = `m-${now.getTime().toString(36)}-${randomBytes(2).toString("hex")}`;
  const record: RunMessage = { id, text, sent_at: now.toISOString() };
  if (message.via) record.via = message.via;
  if (message.job) record.job = message.job;
  const brief = message.brief?.replace(/\r\n/g, "\n").trim();
  if (brief) {
    record.brief = `${id}.brief.md`;
    fs.writeFileSync(path.join(dir, record.brief), `${brief}\n`, "utf8");
  }
  // Whole or not at all: a hook reading the folder never sees half a message.
  const tmp = path.join(dir, `.${id}.json.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(record, null, 2), "utf8");
  fs.renameSync(tmp, path.join(dir, `${id}.json`));
  const actor: RunActor = { kind: "person", id: message.via ?? "cli" };
  appendRunEvent(runFolder, {
    type: "message.sent",
    job: message.job ?? null,
    actor,
    data: { id, text: text.length > 2000 ? `${text.slice(0, 1997)}…` : text, brief_changed: Boolean(brief), ...(brief ? { brief_file: path.join(dir, record.brief!) } : {}) },
  }, now);
  return record;
}

/**
 * The brief the run is judged by now: the newest one sent with a message, else
 * the one it started from, followed by the messages sent from that one on,
 * which win over it where they differ. Without them a judge reading the brief
 * as it started fails the very change the person asked for, and its revision
 * rounds undo it (seen in a real run: pages rewritten about the mountains, as
 * told, were sent back to be about the sea).
 *
 * `until` and `since` keep only the messages sent before, or from, a moment: a
 * revision shares the run's folder, and its own messages come after the change
 * it was asked for.
 */
export function currentBrief(runFolder: string | null | undefined, original: string, when: { since?: Date; until?: Date } = {}): string {
  if (!runFolder) return original;
  const since = when.since?.toISOString();
  const until = when.until?.toISOString();
  const messages = listRunMessages(runFolder).filter((m) => (!since || m.sent_at >= since) && (!until || m.sent_at < until));
  if (!messages.length) return original;
  let base = original;
  let from = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (!messages[i]!.brief) continue;
    try {
      const text = fs.readFileSync(path.join(messagesDir(runFolder), messages[i]!.brief!), "utf8").trim();
      if (text) { base = text; from = i; }
    } catch { /* the brief it started from stands */ }
    break;
  }
  const changes = messages.slice(from).map((m) => `- [${m.sent_at}] ${m.text.replace(/\s*\n\s*/g, " ")}`);
  const again = resumedAt(runFolder);
  const stopped = again && messages.slice(from).some((m) => m.sent_at < again) ? ` The work was stopped and then taken up again (${again}): one sent before that which only asks to stop, wait or pause no longer holds.` : "";
  return `${base.trimEnd()}\n\n${CHANGES_HEADING}\n\nThey came after the brief above, while the work ran, and win over it where they differ.${stopped}\n\n${changes.join("\n")}\n`;
}

/** The section of the brief that holds the messages: never a "Done when", so it adds no criterion. */
export const CHANGES_HEADING = "## Changes the person sent while the work ran";

/**
 * The run folders a worker's messages are kept in: its own, and, for a
 * dispatch started from inside a run (`<run>/dispatches/<child run>`), each
 * run that asked for it, so a message to the run reaches the work it handed on.
 */
export function messageFolders(workspace: string | null | undefined): string[] {
  if (!workspace) return [];
  const out = [path.resolve(workspace)];
  let at = path.resolve(workspace);
  for (let i = 0; i < 8; i++) {
    const parent = path.dirname(at);
    if (path.basename(parent) !== "dispatches") break;
    at = path.dirname(parent);
    out.push(at);
  }
  return out;
}

/** A session id as a file name: anything else in it becomes `_`. */
const sessionFileKey = (session: string) => session.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "unknown";

/**
 * The messages this session has not had yet, each claimed for it: the first
 * caller that creates the claim delivers the message, so two hooks of one
 * session racing on parallel tool calls never deliver it twice.
 */
export function claimUndelivered(folders: string[], session: string): Array<{ folder: string; message: RunMessage }> {
  const out: Array<{ folder: string; message: RunMessage }> = [];
  for (const folder of folders) {
    for (const message of listRunMessages(folder)) {
      const claim = path.join(messagesDir(folder), DELIVERED_DIR, `${sessionFileKey(session)}--${message.id}`);
      try {
        fs.closeSync(fs.openSync(claim, "wx"));
        out.push({ folder, message });
      } catch { /* already delivered to this session, or the folder cannot be written */ }
    }
  }
  return out;
}

/** Every message of the worker's runs, oldest first, with the folder it is in. */
export function allMessages(folders: string[]): Array<{ folder: string; message: RunMessage }> {
  return folders
    .flatMap((folder) => listRunMessages(folder).map((message) => ({ folder, message })))
    .sort((a, b) => a.message.sent_at.localeCompare(b.message.sent_at));
}

/** What the worker reads: the messages, newest last, and the brief to read again when one changed it. */
export function deliveryText(items: Array<{ folder: string; message: RunMessage }>): string {
  if (!items.length) return "";
  const lines = [
    items.length === 1
      ? "A MESSAGE FROM THE PERSON YOU WORK FOR arrived while you work, sent through whoever follows this run for them."
      : `${items.length} MESSAGES FROM THE PERSON YOU WORK FOR arrived while you work, sent through whoever follows this run for them (oldest first).`,
    "They come after your brief and win over it where they differ. Take them into account from your next step: change course where they ask, keep what they do not touch, and do not start over unless they say so.",
  ];
  // A session that starts after a stop is given the messages of before it too.
  const old = items.filter(({ folder, message }) => message.sent_at < (resumedAt(folder) ?? ""));
  if (old.length) {
    lines.push(old.length === items.length
      ? "They were sent before this work was stopped and taken up again. The person has since asked for it to go on: what they say about the work still holds, and a request to stop, wait or pause no longer does."
      : "Those marked (before the stop) were sent before this work was stopped and taken up again. The person has since asked for it to go on: what they say about the work still holds, and a request to stop, wait or pause no longer does.");
  }
  let brief: string | null = null;
  for (const item of items) {
    const { folder, message } = item;
    lines.push("", `[${message.sent_at}]${old.includes(item) && old.length < items.length ? " (before the stop)" : ""} ${message.text}`);
    if (message.brief) brief = path.join(messagesDir(folder), message.brief);
  }
  if (brief) lines.push("", `The brief changed with this: read ${brief} now, whole. It replaces the brief you started from, and its "Done when" is what your delivery is judged by.`);
  return lines.join("\n");
}

/** Says in the run's events that a worker read a message. Never fails. */
export function markRead(items: Array<{ folder: string; message: RunMessage }>, runtime: string, session: string): void {
  for (const { folder, message } of items) {
    appendRunEvent(folder, { type: "message.read", job: message.job ?? null, actor: { kind: "worker", id: runtime }, data: { id: message.id, runtime, session } });
  }
}

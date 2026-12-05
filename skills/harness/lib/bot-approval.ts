// bot-approval.ts — work a bot starts waits for the person. When the MCP
// server runs for a bot (bot-turn.ts sets NIRVANA_BOT_* on it), `dispatch`
// and `revise` do not start a job: they ask the person, as a question of the
// bot's call (run-questions.ts), which the app, the phone and
// `nrv job answer` can answer. The approval lives in code, never in a prompt:
//
// - it is tied to the exact job the bot asked for, kept here when asked;
//   the bot cannot change it after the person saw it;
// - it starts that job once, whoever asks again;
// - it lasts APPROVAL_TIMEOUT_MIN; silence is a refusal.
//
// A connector of the person's that the bot may use only when asked
// (bot-connectors.ts) goes the same way, one use at a time: Claude Code asks
// the engine's permission tool, which asks the person. The person may approve
// that use, every use of that connector for the rest of the call, or neither.
//
// With `approvals.mode: skip` the person turned all of that off: the work
// starts at once and the connector's use goes through, each written in the
// call's events with how it was allowed.
import * as fs from "node:fs";
import * as path from "node:path";
import { answerQuestion, askQuestion, readAnswer, readQuestion, touchQuestion } from "../../_shared/lib/run-questions.ts";
import { appendRunEvent, type RunActor } from "../../_shared/lib/run-events.ts";
import { approvalsSkipped, BOT_ENV } from "./bot-turn.ts";

export { approvalsSkipped };

export const APPROVAL_TIMEOUT_MIN = 5;
export const APPROVE = "Approve";
export const REFUSE = "Refuse";
/** The answer that approves every use of a connector for the rest of the call. */
export const approveForCall = (label: string) => `Approve ${label} for this call`;
const APPROVALS_DIR = "_APPROVALS";
/** The connectors the person approved for the rest of the call. */
const GRANTS_FILE = "connectors.json";
/** What the person may answer, in their words, to mean yes. */
const YES = /^(approve|approved|yes|y|ok|okay|go|sim|s|aprovar|aprovo|aprovado|pode|claro)[.!]*$/i;

export interface BotCaller {
  id: string;
  name: string;
  /** The bot's call folder: its questions and events. */
  run: string;
  job: string | null;
  /** Where the call was made from: the work runs there. */
  cwd: string | null;
}

/** The bot this MCP server runs for, or null for anyone else. */
export function botCaller(env: NodeJS.ProcessEnv = process.env): BotCaller | null {
  const id = env[BOT_ENV.id];
  const run = env[BOT_ENV.run];
  if (!id || !run || !path.isAbsolute(run)) return null;
  return { id, name: env[BOT_ENV.name] || id, run, job: env[BOT_ENV.job] || null, cwd: env[BOT_ENV.cwd] || null };
}

/** The environment a job the person approved runs with: none of the bot's call. */
export function withoutBotEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const key of [...Object.values(BOT_ENV), "NIRVANA_RUN_WORKSPACE"]) delete out[key];
  return out;
}

/** The job the bot asked for, as the MCP server would start it. */
export interface PendingStart {
  kind: "dispatch" | "revise";
  script: string;
  args: string[];
  label: string;
  /** The job id it will have. */
  id?: string;
  cwd: string;
  /** The request or change, for the person to read. */
  request: string;
}

interface Approval extends PendingStart {
  question: string;
}

const approvalFile = (caller: BotCaller, question: string) => path.join(caller.run, APPROVALS_DIR, `${question}.json`);
/** Holds the id of the job the approval started, created once (exclusive create). */
const startedFile = (caller: BotCaller, question: string) => path.join(caller.run, APPROVALS_DIR, `${question}.started`);

function startedJob(caller: BotCaller, question: string): string | null {
  try { return fs.readFileSync(startedFile(caller, question), "utf8").trim() || null; } catch { return null; }
}

function readApproval(caller: BotCaller, question: string): Approval | null {
  try { return JSON.parse(fs.readFileSync(approvalFile(caller, question), "utf8")) as Approval; } catch { return null; }
}

function writeApproval(caller: BotCaller, approval: Approval): void {
  fs.mkdirSync(path.join(caller.run, APPROVALS_DIR), { recursive: true });
  fs.writeFileSync(approvalFile(caller, approval.question), JSON.stringify(approval, null, 2), { encoding: "utf8", mode: 0o600 });
}

const actorOf = (caller: BotCaller): RunActor => ({ kind: "bot", id: caller.id, name: caller.name });

/** Asks the person to approve the job. Null when the call already asked as often as a call may. */
export function askApproval(caller: BotCaller, start: PendingStart, now: Date = new Date()): string | null {
  const request = start.request.trim();
  const question = askQuestion(caller.run, {
    question: `${caller.name} wants to start ${start.label}${request ? `: "${request.length > 400 ? `${request.slice(0, 399)}…` : request}"` : ""}`,
    options: [APPROVE, REFUSE],
    default: REFUSE,
    why: "Starting work spends your tokens.",
    timeoutMin: APPROVAL_TIMEOUT_MIN,
    actor: actorOf(caller),
    job: caller.job,
  }, now);
  if (!question) return null;
  writeApproval(caller, { ...start, question: question.id });
  return question.id;
}

export type ApprovalState =
  | { state: "approved"; start: PendingStart; started?: string }
  | { state: "refused"; answer: string; by: "person" | "default" }
  | { state: "waiting"; deadline: string }
  | { state: "unknown" };

/** Where the approval stands; past its deadline, silence becomes the refusal. */
export function approvalState(caller: BotCaller, question: string, now: Date = new Date()): ApprovalState {
  const asked = readQuestion(caller.run, question);
  const approval = readApproval(caller, question);
  if (!asked || !approval) return { state: "unknown" };
  let answer = readAnswer(caller.run, question);
  if (!answer && now.getTime() >= Date.parse(asked.deadline)) {
    answer = answerQuestion(caller.run, question, { answer: asked.default, by: "default", job: caller.job }, now).answer;
  }
  if (!answer) {
    touchQuestion(caller.run, question, now);
    return { state: "waiting", deadline: asked.deadline };
  }
  const started = startedJob(caller, question);
  if (answer.by === "person" && YES.test(answer.answer.trim())) return { state: "approved", start: approval, ...(started ? { started } : {}) };
  return { state: "refused", answer: answer.answer, by: answer.by };
}

/** Claims the start of the approved job under this id, once: null when this caller may start it,
 *  else the id of the job a call before it started. */
export function claimStart(caller: BotCaller, question: string, job: string): string | null {
  try {
    fs.writeFileSync(startedFile(caller, question), job, { encoding: "utf8", flag: "wx", mode: 0o600 });
  } catch {
    return startedJob(caller, question) ?? job;
  }
  const approval = readApproval(caller, question);
  appendRunEvent(caller.run, { type: "note", job: caller.job, actor: actorOf(caller), data: { started: job, label: approval?.label ?? null } });
  return null;
}

/** A use of one of the person's connectors, for them to approve. */
export interface ToolUse {
  /** The runtime's name for the tool, `mcp__<server>__<tool>`. */
  tool: string;
  /** Its server's name, and the prefix its tools carry. */
  connector: string;
  prefix: string;
  /** The name the person reads. */
  label: string;
  input: unknown;
}

const grantsFile = (caller: BotCaller) => path.join(caller.run, APPROVALS_DIR, GRANTS_FILE);

function grants(caller: BotCaller): string[] {
  try {
    const data: unknown = JSON.parse(fs.readFileSync(grantsFile(caller), "utf8"));
    return Array.isArray(data) ? data.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

/** Did the person approve every use of this connector for the rest of the call? */
export function grantedForCall(caller: BotCaller, connector: string): boolean {
  return grants(caller).includes(connector);
}

export function grantForCall(caller: BotCaller, connector: string): void {
  const now = grants(caller);
  if (now.includes(connector)) return;
  fs.mkdirSync(path.join(caller.run, APPROVALS_DIR), { recursive: true });
  const temporary = `${grantsFile(caller)}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify([...now, connector]), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, grantsFile(caller));
}

/** What the tool was given, short enough for a question. */
function inputLine(input: unknown): string {
  if (!input || typeof input !== "object" || Object.keys(input).length === 0) return "";
  const text = JSON.stringify(input);
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/** Asks the person to approve the use. Null when the call already asked as often as a call may. */
export function askToolUse(caller: BotCaller, use: ToolUse, now: Date = new Date()): string | null {
  const tool = use.tool.startsWith(`${use.prefix}__`) ? use.tool.slice(use.prefix.length + 2) : use.tool;
  const input = inputLine(use.input);
  const question = askQuestion(caller.run, {
    question: `${caller.name} wants to use ${use.label} (${tool})${input ? `: ${input}` : ""}`,
    options: [APPROVE, approveForCall(use.label), REFUSE],
    default: REFUSE,
    why: `It acts on your ${use.label}, outside Nirvana.`,
    timeoutMin: APPROVAL_TIMEOUT_MIN,
    actor: actorOf(caller),
    job: caller.job,
  }, now);
  return question?.id ?? null;
}

export type ToolUseState = "approved" | "approved-for-call" | "refused" | "unanswered" | "waiting" | "unknown";

/** Where the person's answer stands; past its deadline, silence becomes the refusal. */
export function toolUseState(caller: BotCaller, question: string, label: string, now: Date = new Date()): ToolUseState {
  const asked = readQuestion(caller.run, question);
  if (!asked) return "unknown";
  let answer = readAnswer(caller.run, question);
  if (!answer && now.getTime() >= Date.parse(asked.deadline)) {
    answer = answerQuestion(caller.run, question, { answer: asked.default, by: "default", job: caller.job }, now).answer;
  }
  if (!answer) {
    touchQuestion(caller.run, question, now);
    return "waiting";
  }
  if (answer.by !== "person") return "unanswered";
  const said = answer.answer.trim();
  if (said === approveForCall(label)) return "approved-for-call";
  return YES.test(said) ? "approved" : "refused";
}

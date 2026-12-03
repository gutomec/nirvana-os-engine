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
import * as fs from "node:fs";
import * as path from "node:path";
import { answerQuestion, askQuestion, readAnswer, readQuestion, touchQuestion } from "../../_shared/lib/run-questions.ts";
import { appendRunEvent, type RunActor } from "../../_shared/lib/run-events.ts";
import { BOT_ENV } from "./bot-turn.ts";

export const APPROVAL_TIMEOUT_MIN = 5;
export const APPROVE = "Approve";
export const REFUSE = "Refuse";
const APPROVALS_DIR = "_APPROVALS";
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

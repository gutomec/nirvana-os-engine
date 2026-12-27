// run-questions.ts — a decision a worker hands to the person in the middle of a run.
//
// Only in a run started with someone following it (`nrv dispatch --ask-person`,
// which the desktop app and the phone bot pass) and with
// `orchestrator.decisions: ask`. The worker runs `nrv ask-person`: the question is a
// file under the run folder's `_QUESTIONS/`, the run's events say it was asked,
// and `nrv job questions` / `nrv job answer` read and answer it. The answer is
// published once, by linking a finished file into place: the person's answer
// and the professional default the worker named race for the same name, and
// whichever lands first is the answer. The worker never waits past the
// deadline (`orchestrator.question_timeout_min`); then its default stands.
//
// An approval (a gate, an action that leaves the machine, a paid service's
// spend) is the exception: silence never approves. Its default is always the
// refusal, whatever the asker named, so every path that applies the default
// (the deadline, a run nobody follows) refuses. A question is an approval when
// the asker says so (`kind: "approval"`, `nrv ask-person --kind approval`), or
// when the default it named would approve: that default is exactly what must
// not pass by silence. Only the default is read, never the question's text.
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { appendRunEvent, type RunActor } from "./run-events.ts";

export const QUESTIONS_DIR = "_QUESTIONS";
/** A run asks the person at most this many times; past it, every question takes its default. */
export const MAX_QUESTIONS_PER_RUN = 3;
/** The env variable that says someone follows this run and may answer. */
export const ASK_PERSON_ENV = "NIRVANA_ASK_PERSON";
/**
 * Someone follows this run (started with --ask-person), whoever settles its open points: an approval of
 * theirs, such as using their Chrome, is asked here also when orchestrator.decisions is auto.
 */
export const RUN_FOLLOWED_ENV = "NIRVANA_RUN_FOLLOWED";

export const APPROVE = "Approve";
export const REFUSE = "Refuse";
/** What a person may answer, in their words, to mean yes. */
export const APPROVING_ANSWER = /^(approve|approved|yes|y|ok|okay|go|sim|s|aprovar|aprovo|aprovado|pode|claro)[.!]*$/i;

export type QuestionKind = "approval";

export interface RunQuestion {
  id: string;
  /** "approval": unanswered, it is refused (see the top of this file). Absent: an ordinary decision. */
  kind?: QuestionKind;
  question: string;
  /** Choices the worker offers; the person may also answer in their own words. */
  options: string[];
  /** What the worker does when nobody answers: a professional default. */
  default: string;
  /** Why the answer matters, in a line. */
  why?: string;
  asked_at: string;
  /** After this the default stands. */
  deadline: string;
  asked_by?: RunActor;
}

export interface RunAnswer {
  id: string;
  answer: string;
  /** "person": someone answered. "default": the deadline passed. */
  by: "person" | "default";
  answered_at: string;
  /** Who answered, when an app or a bot says so ("desktop", "telegram", "cli"). */
  via?: string;
}

export interface QuestionState extends RunQuestion {
  status: "pending" | "answered";
  answer?: RunAnswer;
}

const QUESTION_ID_RE = /^q-[0-9a-z]{6,12}-[0-9a-f]{4}$/;

export const questionsDir = (runFolder: string) => path.join(runFolder, QUESTIONS_DIR);
const questionFile = (runFolder: string, id: string) => path.join(questionsDir(runFolder), `${id}.json`);
const answerFile = (runFolder: string, id: string) => path.join(questionsDir(runFolder), `${id}.answer.json`);

function readJson<T>(file: string): T | null {
  try { return JSON.parse(fs.readFileSync(file, "utf8")) as T; } catch { return null; }
}

/** Every question of the run, oldest first, with its answer when there is one. */
export function listQuestions(runFolder: string): QuestionState[] {
  let names: string[] = [];
  try { names = fs.readdirSync(questionsDir(runFolder)); } catch { return []; }
  const out: QuestionState[] = [];
  for (const name of names) {
    if (!name.endsWith(".json") || name.endsWith(".answer.json")) continue;
    const question = readJson<RunQuestion>(path.join(questionsDir(runFolder), name));
    if (!question || !QUESTION_ID_RE.test(question.id)) continue;
    const answer = readJson<RunAnswer>(answerFile(runFolder, question.id));
    out.push({ ...question, status: answer ? "answered" : "pending", ...(answer ? { answer } : {}) });
  }
  return out.sort((a, b) => a.asked_at.localeCompare(b.asked_at));
}

export function pendingQuestions(runFolder: string): QuestionState[] {
  return listQuestions(runFolder).filter((q) => q.status === "pending");
}

/** Writes the question and says so in the run's events. Null when the run already asked its share. */
export function askQuestion(
  runFolder: string,
  input: { question: string; options?: string[]; default: string; why?: string; timeoutMin: number; actor?: RunActor; job?: string | null; kind?: QuestionKind },
  now: Date = new Date(),
): RunQuestion | null {
  if (listQuestions(runFolder).length >= MAX_QUESTIONS_PER_RUN) return null;
  fs.mkdirSync(questionsDir(runFolder), { recursive: true });
  const approval = isApproval(input);
  let options = (input.options ?? []).map((o) => o.trim()).filter(Boolean).slice(0, 6).map((o) => o.slice(0, 200));
  if (approval && !options.length) options = [APPROVE, REFUSE];
  else if (approval && !options.some((o) => o.toLowerCase() === REFUSE.toLowerCase())) options = [...options.slice(0, 5), REFUSE];
  const question: RunQuestion = {
    id: `q-${now.getTime().toString(36)}-${randomBytes(2).toString("hex")}`,
    ...(approval ? { kind: "approval" as const } : {}),
    question: input.question.trim().slice(0, 600),
    options,
    default: approval ? REFUSE : input.default.trim().slice(0, 600),
    ...(input.why?.trim() ? { why: input.why.trim().slice(0, 300) } : {}),
    asked_at: now.toISOString(),
    deadline: new Date(now.getTime() + input.timeoutMin * 60_000).toISOString(),
    ...(input.actor ? { asked_by: input.actor } : {}),
  };
  publish(questionFile(runFolder, question.id), question, true);
  appendRunEvent(runFolder, { type: "question.asked", job: input.job, actor: input.actor, data: { ...question } }, now);
  return question;
}

/** Whether a question is an approval: said so, or its default would approve. */
export function isApproval(input: { kind?: string; default: string }): boolean {
  return input.kind === "approval" || APPROVING_ANSWER.test(input.default.trim());
}

/**
 * Publishes the answer if none is there yet. Returns the answer that stands:
 * this one, or the one that got there first.
 */
export function answerQuestion(
  runFolder: string,
  id: string,
  input: { answer: string; by: RunAnswer["by"]; via?: string; job?: string | null },
  now: Date = new Date(),
): { answer: RunAnswer; won: boolean } {
  if (!QUESTION_ID_RE.test(id) || !fs.existsSync(questionFile(runFolder, id))) throw new Error(`no question "${id}" in this run`);
  const answer: RunAnswer = { id, answer: input.answer.trim().slice(0, 2000), by: input.by, answered_at: now.toISOString(), ...(input.via ? { via: input.via } : {}) };
  const won = publish(answerFile(runFolder, id), answer, false);
  const standing = won ? answer : (readJson<RunAnswer>(answerFile(runFolder, id)) ?? answer);
  if (won) {
    appendRunEvent(runFolder, {
      type: "question.answered",
      job: input.job,
      actor: input.by === "person" ? { kind: "person", id: input.via ?? "person" } : { kind: "engine", id: "default" },
      data: { id, answer: answer.answer, by: answer.by },
    }, now);
  }
  return { answer: standing, won };
}

export function readAnswer(runFolder: string, id: string): RunAnswer | null {
  return readJson<RunAnswer>(answerFile(runFolder, id));
}

export function readQuestion(runFolder: string, id: string): RunQuestion | null {
  return QUESTION_ID_RE.test(id) ? readJson<RunQuestion>(questionFile(runFolder, id)) : null;
}

/** Marks the question as still being waited for: a file change, so the stall guard sees a live run. */
export function touchQuestion(runFolder: string, id: string, now: Date = new Date()): void {
  try { fs.utimesSync(questionFile(runFolder, id), now, now); } catch { /* gone: nothing to keep alive */ }
}

/**
 * Writes the whole file under a temporary name, then links it into place. A
 * link fails when the name exists, so with `exclusive` the first writer wins
 * and nobody ever reads half a file. Returns false when the name was taken.
 */
function publish(file: string, value: unknown, overwrite: boolean): boolean {
  const temporary = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  try {
    if (overwrite) {
      fs.renameSync(temporary, file);
      return true;
    }
    fs.linkSync(temporary, file);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  } finally {
    try { fs.unlinkSync(temporary); } catch { /* renamed away */ }
  }
}

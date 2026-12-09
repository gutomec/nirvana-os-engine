#!/usr/bin/env bun
// ask-person.ts — `nrv ask-person`: a worker hands one decision to the person and waits for the answer.
//
//   nrv ask-person "<question>" --default "<what you would pick>" [--option "<choice>"]... [--why "<why it matters>"] [--wait <s>]
//   nrv ask-person "<question>" --kind approval [--why "<why it matters>"] [--wait <s>]
//   nrv ask-person --wait-for <id> [--wait <s>]
//
// It prints the answer on stdout and exits 0. Without an answer within --wait
// seconds (default 45, at most 540) it exits 75 and says how to keep waiting:
// a host stops a command long before a person reads a notification, so the
// worker waits in steps (`--wait-for <id>`). At the deadline
// (`orchestrator.question_timeout_min`) the default it named becomes the answer.
//
// Outside a run whose starter follows it (`nrv dispatch --ask-person` sets
// NIRVANA_ASK_PERSON), or with orchestrator.decisions: auto, or past the run's
// share of questions, nobody would answer: it prints the default at once.
//
// An approval (`--kind approval`: a gate, an action that leaves the machine, a
// paid service's spend; or any question whose --default would approve) is
// never given by silence: its default is "Refuse" (run-questions.ts), at the
// deadline and wherever nobody can answer.
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import {
  answerQuestion, ASK_PERSON_ENV, askQuestion, isApproval, MAX_QUESTIONS_PER_RUN, readAnswer, readQuestion, REFUSE, touchQuestion,
} from "../../_shared/lib/run-questions.ts";
import { notifyDesktop } from "../lib/os-notify.ts";

const USAGE = [
  'usage: nrv ask-person "<question>" --default "<what you would pick>" [--option "<choice>"]... [--why "<why it matters>"] [--wait <s>]',
  '       nrv ask-person "<question>" --kind approval [--why "<why it matters>"] [--wait <s>]',
  "       nrv ask-person --wait-for <id> [--wait <s>]",
  "",
  "Prints the answer and exits 0. Exit 75: no answer yet; run `nrv ask-person --wait-for <id>` to keep waiting.",
  "At the deadline the default you named is the answer. Outside a run someone follows, the default comes back at once.",
  `--kind approval (a gate, an action outside the machine, a paid service's spend): unanswered, the answer is "${REFUSE}".`,
].join("\n");
const STILL_WAITING_EXIT = 75;
const WAIT_DEFAULT_S = 45;
const WAIT_MAX_S = 540;
const TOUCH_EVERY_MS = 20_000;

const { positional, flags } = parseArgs();
const list = (name: string): string[] => {
  const out: string[] = [];
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === `--${name}` && i + 1 < argv.length) out.push(argv[++i]!);
    else if (arg.startsWith(`--${name}=`)) out.push(arg.slice(name.length + 3));
  }
  return out;
};
const text = (value: unknown) => (typeof value === "string" ? value : "");
// Plain text on stderr: a worker reads these lines (the --wait-for id among
// them), and console.error paints them red under the FORCE_COLOR a worker's
// environment often carries, which glued escape codes to the id.
function note(line: string): void { process.stderr.write(`${line}\n`); }
const fail = (line: string, code: number = EXIT.INVALID_ARGS): never => { note(line); process.exit(code); };

if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }

const waitS = (() => {
  if (flags.wait === undefined) return WAIT_DEFAULT_S;
  const n = Number(flags.wait);
  if (!Number.isFinite(n) || n < 0) return fail(`ask-person: --wait is seconds, 0 to ${WAIT_MAX_S}`);
  return Math.min(WAIT_MAX_S, n);
})();

const runFolder = process.env[RUN_WORKSPACE_ENV] ?? "";
const followed = process.env[ASK_PERSON_ENV] === "1" && Boolean(runFolder);
const decisions = String(resolveSetting("orchestrator.decisions").value);
const actor = { kind: "worker" as const, id: process.env.NIRVANA_HOST_RUNTIME || "worker" };

function unanswered(kind: string | undefined): string {
  return kind === "approval"
    ? "(nobody answered in time: an approval is never given by silence, so it is refused; do not take the action)"
    : "(nobody answered in time; the default stands)";
}

/** Waits for the answer in steps; at the deadline the default stands. */
async function await_(id: string): Promise<never> {
  const question = readQuestion(runFolder, id) ?? fail(`ask-person: no question "${id}" in this run`, EXIT.INVALID_ARGS);
  const until = Date.now() + waitS * 1000;
  let touched = 0;
  for (;;) {
    const answer = readAnswer(runFolder, id);
    if (answer) {
      console.log(answer.answer);
      if (answer.by === "default") note(unanswered(question.kind));
      process.exit(EXIT.OK);
    }
    const now = Date.now();
    if (now >= Date.parse(question.deadline)) {
      const { answer: standing } = answerQuestion(runFolder, id, { answer: question.default, by: "default" });
      console.log(standing.answer);
      if (standing.by === "default") note(unanswered(question.kind));
      process.exit(EXIT.OK);
    }
    if (now >= until) {
      const left = Math.max(1, Math.round((Date.parse(question.deadline) - now) / 60_000));
      note(`No answer yet. Keep waiting with: nrv ask-person --wait-for ${id}`);
      note(question.kind === "approval"
        ? `(the person has about ${left} min more; then it is refused)`
        : `(the person has about ${left} min more; then your default stands: ${question.default})`);
      process.exit(STILL_WAITING_EXIT);
    }
    if (now - touched >= TOUCH_EVERY_MS) { touchQuestion(runFolder, id); touched = now; }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const waitFor = text(flags["wait-for"]);
if (waitFor) {
  if (!followed) fail("ask-person: --wait-for only works inside a run that asked the question", EXIT.INVALID_ARGS);
  await await_(waitFor);
}

const question = positional.join(" ").trim();
const kindFlag = text(flags.kind).trim();
if (kindFlag && kindFlag !== "approval") fail(`ask-person: --kind takes "approval" or nothing`);
const approval = isApproval({ kind: kindFlag, default: text(flags.default) });
// An approval's default is the refusal, whatever the worker named.
const fallback = approval ? REFUSE : text(flags.default).trim();
if (!question || !fallback) fail(USAGE);
const refusedHere = "an approval nobody can give is refused; do not take the action and record that in _DECISIONS.md";

if (!followed || decisions === "auto") {
  console.log(fallback);
  note(approval
    ? `(nobody can answer in this run: ${refusedHere})`
    : decisions === "auto"
      ? "(orchestrator.decisions is auto: decide yourself; record the decision in _DECISIONS.md)"
      : "(nobody follows this run to answer: go with your default and record it in _DECISIONS.md)");
  process.exit(EXIT.OK);
}

const timeoutMin = Number(resolveSetting("orchestrator.question_timeout_min").value) || 15;
const asked = askQuestion(runFolder, { question, options: list("option"), default: fallback, why: text(flags.why), timeoutMin, actor, ...(approval ? { kind: "approval" as const } : {}) });
if (!asked) {
  console.log(fallback);
  note(approval
    ? `(this run already asked its ${MAX_QUESTIONS_PER_RUN} questions: ${refusedHere})`
    : `(this run already asked its ${MAX_QUESTIONS_PER_RUN} questions: go with your default and record it in _DECISIONS.md)`);
  process.exit(EXIT.OK);
}
notifyDesktop("A run is waiting for you", question);
note(`Asked (${asked.id}). Waiting for the answer; ${approval ? `unanswered after ${timeoutMin} min it is refused` : `the default after ${timeoutMin} min: ${fallback}`}`);
await await_(asked.id);

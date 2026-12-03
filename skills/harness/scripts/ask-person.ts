#!/usr/bin/env bun
// ask-person.ts — `nrv ask-person`: a worker hands one decision to the person and waits for the answer.
//
//   nrv ask-person "<question>" --default "<what you would pick>" [--option "<choice>"]... [--why "<why it matters>"] [--wait <s>]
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
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import {
  answerQuestion, ASK_PERSON_ENV, askQuestion, MAX_QUESTIONS_PER_RUN, readAnswer, readQuestion, touchQuestion,
} from "../../_shared/lib/run-questions.ts";
import { notifyDesktop } from "../lib/os-notify.ts";

const USAGE = [
  'usage: nrv ask-person "<question>" --default "<what you would pick>" [--option "<choice>"]... [--why "<why it matters>"] [--wait <s>]',
  "       nrv ask-person --wait-for <id> [--wait <s>]",
  "",
  "Prints the answer and exits 0. Exit 75: no answer yet; run `nrv ask-person --wait-for <id>` to keep waiting.",
  "At the deadline the default you named is the answer. Outside a run someone follows, the default comes back at once.",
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

/** Waits for the answer in steps; at the deadline the default stands. */
async function await_(id: string): Promise<never> {
  const question = readQuestion(runFolder, id) ?? fail(`ask-person: no question "${id}" in this run`, EXIT.INVALID_ARGS);
  const until = Date.now() + waitS * 1000;
  let touched = 0;
  for (;;) {
    const answer = readAnswer(runFolder, id);
    if (answer) {
      console.log(answer.answer);
      if (answer.by === "default") note(`(nobody answered in time; the default stands)`);
      process.exit(EXIT.OK);
    }
    const now = Date.now();
    if (now >= Date.parse(question.deadline)) {
      const { answer: standing } = answerQuestion(runFolder, id, { answer: question.default, by: "default" });
      console.log(standing.answer);
      if (standing.by === "default") note(`(nobody answered in time; the default stands)`);
      process.exit(EXIT.OK);
    }
    if (now >= until) {
      const left = Math.max(1, Math.round((Date.parse(question.deadline) - now) / 60_000));
      note(`No answer yet. Keep waiting with: nrv ask-person --wait-for ${id}`);
      note(`(the person has about ${left} min more; then your default stands: ${question.default})`);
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
const fallback = text(flags.default).trim();
if (!question || !fallback) fail(USAGE);

if (!followed || decisions === "auto") {
  console.log(fallback);
  note(decisions === "auto"
    ? "(orchestrator.decisions is auto: decide yourself; record the decision in _DECISIONS.md)"
    : "(nobody follows this run to answer: go with your default and record it in _DECISIONS.md)");
  process.exit(EXIT.OK);
}

const timeoutMin = Number(resolveSetting("orchestrator.question_timeout_min").value) || 15;
const asked = askQuestion(runFolder, { question, options: list("option"), default: fallback, why: text(flags.why), timeoutMin, actor });
if (!asked) {
  console.log(fallback);
  note(`(this run already asked its ${MAX_QUESTIONS_PER_RUN} questions: go with your default and record it in _DECISIONS.md)`);
  process.exit(EXIT.OK);
}
notifyDesktop("A run is waiting for you", question);
note(`Asked (${asked.id}). Waiting for the answer; the default after ${timeoutMin} min: ${fallback}`);
await await_(asked.id);

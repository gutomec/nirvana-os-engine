#!/usr/bin/env bun
// chrome-gate-hook.ts — Claude Code's PreToolUse hook before Claude in Chrome's tools,
// where the person did not turn on autonomous mode (lib/claude-chrome.ts).
//
// The first use of the person's Chrome in a run asks them, as an approval: a
// yes lets every later use of the run through, a no or no answer at the deadline
// keeps Chrome out of it, and an approval is never given by silence. Where
// nobody follows the run to answer, it is refused at once. A person who turns
// on autonomous mode meanwhile is not asked.
import * as fs from "node:fs";
import * as path from "node:path";
import { resolveSetting } from "../lib/settings.ts";
import { RUN_WORKSPACE_ENV } from "../lib/run-workspace.ts";
import { autonomousAt, CHROME_GATE_FILE } from "../lib/claude-chrome.ts";
import {
  answerQuestion, APPROVE, APPROVING_ANSWER, ASK_PERSON_ENV, askQuestion, RUN_FOLLOWED_ENV, MAX_QUESTIONS_PER_RUN, readAnswer, readQuestion, REFUSE, touchQuestion,
} from "../lib/run-questions.ts";
import { notifyDesktop } from "../../harness/lib/os-notify.ts";

const TOUCH_EVERY_MS = 20_000;

function decide(decision: "allow" | "deny", reason: string): never {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason } }));
  process.exit(0);
}

const refused = (why: string) =>
  decide("deny", `${why} Do not reach the person's Chrome or browser another way: say in your summary what you would have done with it.`);

async function readInput(): Promise<{ tool_name?: string; tool_input?: Record<string, unknown>; cwd?: string }> {
  try {
    return JSON.parse(await Bun.stdin.text());
  } catch {
    return {};
  }
}

const input = await readInput();
if (autonomousAt(input.cwd || process.cwd())) decide("allow", "The person turned on autonomous mode.");

const runFolder = process.env[RUN_WORKSPACE_ENV] ?? "";
// Followed: started with --ask-person, whatever orchestrator.decisions says, since this is the person's own approval.
const followed = (process.env[RUN_FOLLOWED_ENV] === "1" || process.env[ASK_PERSON_ENV] === "1") && Boolean(runFolder);
if (!followed) refused("Using the person's Chrome needs their OK, and nobody follows this run to give it.");

const gate = path.join(runFolder, CHROME_GATE_FILE);
const approves = (answer: string) => answer.trim().toLowerCase() === APPROVE.toLowerCase() || APPROVING_ANSWER.test(answer.trim());

/** The question this run asked for Chrome, claimed by the first use that gets here; another use at the same moment waits for it. */
async function questionId(): Promise<string | null> {
  let fd: number | null = null;
  try {
    fd = fs.openSync(gate, "wx");
  } catch {
    for (let i = 0; i < 50; i++) {
      try {
        const id = JSON.parse(fs.readFileSync(gate, "utf8"))?.question;
        if (typeof id === "string" && id) return id;
        if (id === null) return null;
      } catch { /* being written */ }
      await Bun.sleep(200);
    }
    return null;
  }
  const page = input.tool_input && typeof input.tool_input.url === "string" ? ` It starts with ${String(input.tool_input.url).slice(0, 200)}.` : "";
  const timeoutMin = Number(resolveSetting("orchestrator.question_timeout_min").value) || 15;
  const asked = askQuestion(runFolder, {
    kind: "approval",
    question: "May this work use your Chrome? Claude Code would open pages and act in them in your own Chrome, signed in as you.",
    why: `The work wants Claude in Chrome (${input.tool_name ?? "a browser tool"}).${page}`,
    default: REFUSE,
    timeoutMin,
    actor: { kind: "worker", id: process.env.NIRVANA_HOST_RUNTIME || "claude-code" },
  });
  fs.writeSync(fd, JSON.stringify({ question: asked?.id ?? null }));
  fs.closeSync(fd);
  if (asked) notifyDesktop("A run is waiting for you", asked.question);
  return asked?.id ?? null;
}

const id = await questionId();
if (!id) refused(`This run already asked the person its ${MAX_QUESTIONS_PER_RUN} questions, so their Chrome was not used.`);
const question = readQuestion(runFolder, id!);
if (!question) refused("The question for the person's Chrome is gone, so it was not used.");

let touched = 0;
for (;;) {
  const answer = readAnswer(runFolder, id!);
  if (answer) {
    if (answer.by !== "default" && approves(answer.answer)) decide("allow", "The person allowed this run to use their Chrome.");
    refused(answer.by === "default" ? "Nobody answered in time, and an OK is never given by silence." : "The person did not allow this run to use their Chrome.");
  }
  if (Date.now() >= Date.parse(question!.deadline)) {
    answerQuestion(runFolder, id!, { answer: question!.default, by: "default" });
    continue;
  }
  if (Date.now() - touched >= TOUCH_EVERY_MS) { touchQuestion(runFolder, id!); touched = Date.now(); }
  await Bun.sleep(1000);
}

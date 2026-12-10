#!/usr/bin/env bun
// service.ts — `nrv service`: use an outside service the host lends this run
// (lib/host-services.ts). Written for a worker to run: every answer says what
// happened and what to do next.
//
//   nrv service list [--json]                       the services lent, in the person's order
//   nrv service find ["<what you need>"]            the tools that fit, with their arguments
//   nrv service find --service <id>                 one service's tool names
//   nrv service call <service> <tool> [--args '<JSON>' | --args-file <file> | --stdin] [--out <dir>] [--wait <s>]
//
// The engine knows no service and holds no key of the person's: the app that
// started the work does, and decides what needs their OK. When it says a call
// waits for one, this command puts the host's own question to the person as
// an approval of the run (run-questions.ts) and waits in steps, the way
// `nrv ask-person` does; the host lets the call through once the person
// approved it there. What this run's own record says of the answer allows
// nothing by itself.
//
// Exit: 0 done · 1 the tool failed or the host cannot be asked · 3 refused ·
// 4 wrong arguments · 75 no answer yet (run the same command again).
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import { appendRunEvent } from "../../_shared/lib/run-events.ts";
import {
  answerQuestion, APPROVING_ANSWER, ASK_PERSON_ENV, askQuestion, listQuestions, MAX_QUESTIONS_PER_RUN, readAnswer, readQuestion, REFUSE, touchQuestion,
} from "../../_shared/lib/run-questions.ts";
import {
  callHostTool, HOST_CALL_MS, hostApproval, hostDoor, HostDoorError, hostFiles, hostServices, type HostAnswer, type HostDoor,
} from "../../_shared/lib/host-services.ts";
import { notifyDesktop } from "../lib/os-notify.ts";

const USAGE = [
  "usage: nrv service <command>",
  "  list [--json]                            the outside services the host lends this run, in the person's order",
  '  find ["<what you need>"] [--service <id>]  the tools that fit, with their arguments; no words: each service\'s tool names',
  "  call <service> <tool> [--args '<JSON>' | --args-file <file> | --stdin] [--out <dir>] [--wait <s>]",
  "                                           use one tool; prints what it said and the paths of the files it made",
  "",
  "Exit 0 done · 1 the tool failed or the host cannot be asked · 3 refused · 4 wrong arguments · 75 no answer yet: run the same command again.",
].join("\n");
const REFUSED_EXIT = 3;
const STILL_WAITING_EXIT = 75;
const WAIT_DEFAULT_S = 45;
const WAIT_MAX_S = 540;
const TOUCH_EVERY_MS = 20_000;
const NOBODY_LENDS = "No host lends its services to this run. They are lent by the app that starts the work, when the person connected a service there.";

const { positional, flags } = parseArgs();
const text = (value: unknown): string => (typeof value === "string" ? value : "");
// Plain text on stderr: a worker reads these lines (see ask-person.ts).
function note(line: string): void { process.stderr.write(`${line}\n`); }
const fail = (line: string, code: number = EXIT.INVALID_ARGS): never => { note(line); process.exit(code); };

if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }
if (!positional.length) fail(USAGE);

const command = positional[0]!;
const door = hostDoor();
const runFolder = process.env[RUN_WORKSPACE_ENV] ?? "";

async function ask(lent: HostDoor, tool: "service_find" | "service_call", args: Record<string, unknown>, timeoutMs: number): Promise<HostAnswer> {
  try { return await callHostTool(lent, tool, args, timeoutMs); }
  catch (e) { return fail(`service: ${e instanceof HostDoorError ? e.message : (e as Error).message}`, EXIT.FAILURES); }
}

if (command === "list") {
  if (!door) {
    console.log(flags.json ? JSON.stringify({ services: [], rule: "" }) : NOBODY_LENDS);
    process.exit(EXIT.OK);
  }
  let listed: Awaited<ReturnType<typeof hostServices>> = null;
  try { listed = await hostServices(door, 30_000); }
  catch (e) { fail(`service: ${(e as Error).message}`, EXIT.FAILURES); }
  const services = listed?.services ?? [];
  if (flags.json) { console.log(JSON.stringify({ services, rule: listed?.rule ?? "" }, null, 2)); process.exit(EXIT.OK); }
  if (!services.length) { console.log("The person connected no outside service in the app that started this work."); process.exit(EXIT.OK); }
  for (const [at, service] of services.entries()) {
    const waits = service.waits ? ` (waits for the person's ${service.waits === "key" ? "key" : "sign-in"} in the app)` : "";
    console.log(`${at + 1}. ${service.name} (service "${service.id}")${service.uses.length ? `, for: ${service.uses.join(", ")}` : ""}${service.tools !== null ? `, ${service.tools} tools` : ""}${waits}`);
  }
  if (listed?.rule) console.log(listed.rule);
  console.log('Next: nrv service find "<what you need>"');
  process.exit(EXIT.OK);
}

if (command === "find") {
  if (!door) fail(NOBODY_LENDS, EXIT.FAILURES);
  const words = positional.slice(1).join(" ").trim();
  const only = text(flags.service).trim();
  const answer = await ask(door!, "service_find", { ...(words ? { query: words } : {}), ...(only ? { service: only } : {}) }, 60_000);
  console.log(answer.text);
  process.exit(answer.failed ? EXIT.FAILURES : EXIT.OK);
}

if (command !== "call") fail(USAGE);
if (!door) fail(NOBODY_LENDS, EXIT.FAILURES);

const service = text(positional[1]).trim();
const tool = text(positional[2]).trim();
if (!service || !tool || positional.length > 3) fail(USAGE);

const waitS = (() => {
  if (flags.wait === undefined) return WAIT_DEFAULT_S;
  const n = Number(flags.wait);
  if (!Number.isFinite(n) || n < 0) return fail(`service: --wait is seconds, 0 to ${WAIT_MAX_S}`);
  return Math.min(WAIT_MAX_S, n);
})();

/** The tool's arguments: one JSON object, from the flag, a file or stdin. */
async function givenArgs(): Promise<Record<string, unknown>> {
  const sources = [flags.args !== undefined, flags["args-file"] !== undefined, flags.stdin === true].filter(Boolean).length;
  if (sources > 1) fail("service: give the arguments one way: --args, --args-file or --stdin");
  let raw = "";
  if (flags.stdin === true) raw = await Bun.stdin.text();
  else if (flags["args-file"] !== undefined) {
    try { raw = fs.readFileSync(text(flags["args-file"]), "utf8"); }
    catch { fail(`service: --args-file: cannot read "${text(flags["args-file"])}"`); }
  } else if (flags.args !== undefined) raw = text(flags.args);
  if (!raw.trim()) return {};
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return fail("service: the arguments are not valid JSON. Quote them for your shell, or write them to a file and pass --args-file <file>."); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return fail("service: the arguments are one JSON object, such as '{\"text\":\"Hello\"}'");
  return value as Record<string, unknown>;
}

const refuse = (why: string): never => {
  note(`Refused: ${why}`);
  note("Go on without the service and say so in your delivery; record it in _DECISIONS.md.");
  process.exit(REFUSED_EXIT);
};

/** Puts the host's question to the person and returns once they approved; every other end exits. */
async function personsOk(approval: { question: string; why: string }): Promise<void> {
  // The question as the run's record keeps it (run-questions.ts trims and cuts it).
  const words = approval.question.slice(0, 600);
  const followed = process.env[ASK_PERSON_ENV] === "1" && Boolean(runFolder);
  const earlier = runFolder ? listQuestions(runFolder).find((q) => q.question === words) : undefined;
  let id = earlier?.id ?? "";
  if (!earlier) {
    if (!followed) refuse(`${service} asks the person before a tool that changes or spends something, and nobody follows this run to answer. The person turns that asking off for ${service} in the app's settings.`);
    if (String(resolveSetting("orchestrator.decisions").value) === "auto") refuse(`${service} asks the person before a tool that changes or spends something, and orchestrator.decisions is auto: an approval nobody can give is refused.`);
    const timeoutMin = Number(resolveSetting("orchestrator.question_timeout_min").value) || 15;
    const asked = askQuestion(runFolder, {
      question: words, default: REFUSE, why: approval.why, timeoutMin, kind: "approval",
      actor: { kind: "worker", id: process.env.NIRVANA_HOST_RUNTIME || "worker" },
    });
    if (!asked) refuse(`this run already asked its ${MAX_QUESTIONS_PER_RUN} questions, and ${service} needs the person's OK.`);
    id = asked!.id;
    notifyDesktop("A run is waiting for you", words);
    note(`Asked the person (${id}). Unanswered after ${timeoutMin} min it is refused.`);
  }
  const question = readQuestion(runFolder, id) ?? fail(`service: the question "${id}" is gone from this run`, EXIT.FAILURES);
  const until = Date.now() + waitS * 1000;
  let touched = 0;
  for (;;) {
    const answer = readAnswer(runFolder, id)
      ?? (Date.now() >= Date.parse(question.deadline) ? answerQuestion(runFolder, id, { answer: REFUSE, by: "default" }).answer : null);
    if (answer) {
      if (answer.by === "person" && APPROVING_ANSWER.test(answer.answer.trim())) return;
      refuse(answer.by === "default" ? "nobody answered in time, and an approval is never given by silence." : `the person did not allow ${service} for this work.`);
    }
    const now = Date.now();
    if (now >= until) {
      const left = Math.max(1, Math.round((Date.parse(question.deadline) - now) / 60_000));
      note("No answer yet. Run the same command again to keep waiting.");
      note(`(the person has about ${left} min more; then it is refused)`);
      process.exit(STILL_WAITING_EXIT);
    }
    if (now - touched >= TOUCH_EVERY_MS) { touchQuestion(runFolder, id); touched = now; }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

const args = await givenArgs();
const call = { service, tool, arguments: args };
let answer = await ask(door!, "service_call", call, HOST_CALL_MS);
const approval = hostApproval(answer);
if (approval) {
  await personsOk(approval);
  answer = await ask(door!, "service_call", call, HOST_CALL_MS);
  // The run's record says approved and the host still waits: the answer did not reach it from the person.
  if (hostApproval(answer)) refuse(`the host did not take that answer as the person's: they approve ${service} in the app that started this work, or from the phone paired with it.`);
}

const made = hostFiles(answer.data);
const saved: string[] = [];
if (made.length) {
  const out = path.resolve(text(flags.out).trim() || path.join(runFolder || process.cwd(), "services"));
  fs.mkdirSync(out, { recursive: true });
  for (const file of made) {
    // Copied, never moved: what the host keeps is the host's to remove.
    const name = path.basename(file.path);
    let target = path.join(out, name);
    for (let n = 2; fs.existsSync(target); n++) target = path.join(out, `${path.parse(name).name}-${n}${path.parse(name).ext}`);
    try {
      fs.copyFileSync(file.path, target, fs.constants.COPYFILE_EXCL);
      saved.push(target);
      console.log(`Saved ${target} (${file.mime}, ${fs.statSync(target).size} bytes)`);
    } catch (e) {
      note(`service: a file the tool made could not be copied (${(e as Error).message})`);
    }
  }
}
if (answer.text.trim()) console.log(answer.text);
if (runFolder) {
  try {
    appendRunEvent(runFolder, {
      type: "note",
      actor: { kind: "worker", id: process.env.NIRVANA_HOST_RUNTIME || "worker" },
      data: { kind: "service_called", service, tool, ok: !answer.failed, files: saved.map((file) => path.relative(runFolder, file)) },
    });
  } catch { /* the run's events are a record, not a condition */ }
}
process.exit(answer.failed ? EXIT.FAILURES : EXIT.OK);

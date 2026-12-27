#!/usr/bin/env bun
// bot.ts — `nrv bot`: hand a part of the work to one of the person's own bots
// (nirvana-bots.ts), to an agent they keep in OpenBot (Nightly Labs) or to a
// Bot of Hermes Agent's Bot Mode. Written for an agent to run: every answer
// says what happened and what to do next.
//
//   nrv bot list                                  who can be called, and what each one is for
//   nrv bot ask "<agent>" "<task>" [--out <dir>]  send the task, wait, copy the files it made
//   nrv bot ask … --detach                        the same as a background job (`nrv job`)
//   nrv bot status <deliveryId> [--out <dir>]     pick up a call that waited for its person
//   nrv bot create "<name>" --runtime <r>         a new bot of the person's own
//   nrv bot show <id>                             one of the person's bots, with its instructions
//   nrv bot edit <id> [--name …] [--runtime …]    change its name, what it does, runtime, model or instructions
//   nrv bot remove <id>                           remove one of the person's own bots
//   nrv bot connectors <id>                       the person's connectors it may use, and the ones its runtime offers
//   nrv bot connectors <id> --set                 gives it the connectors in NIRVANA_BOT_CONNECTORS (JSON)
//
// A detached call is a job like a dispatch: its folder (~/.nirvana/state/
// bot-calls/<job>) holds the files it made, its events and its questions, so
// whoever follows jobs (the app, `nrv job events`) sees the bot at work, and
// the approvals one of the person's bots asks for (bot-approval.ts) are
// answered with `nrv job answer`.
//
// Only an agent with Local scripts on in OpenBot answers. The person turns
// that on, per agent; the engine never does. A Hermes Bot answers through
// `hermes -p <bot> -z`, one turn; `--host hermes` or `--host openbot` picks
// the host when a name exists in both.
//
// Exit: 0 done · 1 failed, timed out or unreachable · 2 the agent waits for its
// person · 4 wrong arguments.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { nirvanaHome } from "../../_shared/lib/deps-home.ts";
import { creationRefusal, currentRole } from "../../_shared/lib/dispatch-depth.ts";
import { finishJob, getJob, JOB_ID_RE, listJobs, newJobId, noteJob, openJobStore } from "../../_shared/lib/job-store.ts";
import { appendRunEvent, type RunActor } from "../../_shared/lib/run-events.ts";
import {
  BOT_RUNTIMES, botsDir, botSoul, createBot, findBot, nirvanaBots, removeBot, setBotConnectors, soulIsWritten, updateBot, type BotChanges, type NirvanaBot,
} from "../../_shared/lib/nirvana-bots.ts";
import { availableConnectors, connectorLabel } from "../../_shared/lib/bot-connectors.ts";
import { JOB_ID_ENV, startDetachedJob } from "../lib/job-launch.ts";
import { madeFiles, runBotTurn, type BotTurnResult } from "../lib/bot-turn.ts";
import { emitAudit } from "../../_shared/lib/audit-emit.ts";
import {
  askOpenBot, openBotReachable, openBotSpecialists, parseDuration, resumeOpenBot, type OpenBotCallResult,
} from "../../_shared/lib/openbot-call.ts";
import { askHermesBot, hermesBinary, hermesBots, type HermesCallResult } from "../../_shared/lib/hermes-bots.ts";

const USAGE = [
  "usage: nrv bot <command>",
  "  list                                    your bots, the OpenBot agents and the Hermes Bots that can be called, with what each is for",
  '  ask "<agent>" "<task>" [--out <dir>]    send the task, wait for the answer, copy the files it made',
  "  ask … --detach                          the same call as a background job; follow it with nrv job",
  "  status <deliveryId> [--out <dir>]       pick up a call that waited for its person or ran out of time",
  `  create "<name>" --runtime <${BOT_RUNTIMES.join("|")}> [--description "<what it does>"] [--model <id>] [--effort <level>] [--id <id>]`,
  "                                          a bot of your own, in BOTS_DIR (~/bots)",
  "  show <id>                               one of your bots, with its instructions (SOUL.md)",
  '  edit <id> [--name "<name>"] [--description "<what it does>"] [--runtime <r>] [--model <id>|--no-model] [--effort <level>|--no-effort] [--instructions <file>|--default-instructions]',
  "                                          change it; NIRVANA_BOT_CHANGES (JSON) takes the same, soul for the instructions",
  "  remove <id>                             remove one of your bots (its calls' files stay)",
  "  connectors <id>                         the connectors of yours it may use, and the ones its runtime offers",
  "  connectors <id> --set                   gives it the connectors in NIRVANA_BOT_CONNECTORS: [{name, url?, access: ask|allowed}]",
  "  --timeout <90s|10m|2h>                  how long to wait (default 30m)   --json  machine-readable",
  "  --host <nirvana|openbot|hermes>         where the agent lives, when the name exists in more than one",
].join("\n");

const HOW_TO_OPEN = "The person opens an agent in OpenBot: Agent settings → Rules → Permissions → Local scripts. No command does it.";

const { positional, flags } = parseArgs();
const [cmd, ...rest] = positional;
const json = flags.json === true;
const say = (line = "") => { if (!json) console.log(line); };
const fail = (line: string, code: number = EXIT.FAILURES): never => { console.error(line); process.exit(code); };

function timeoutMs(): number {
  if (flags.timeout === undefined) return 30 * 60_000;
  const ms = typeof flags.timeout === "string" ? parseDuration(flags.timeout) : null;
  if (!ms) fail("bot: --timeout is a duration such as 90s, 10m or 2h", EXIT.INVALID_ARGS);
  return ms!;
}

const slug = (name: string): string => name.normalize("NFKD").replace(/[^\w]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() || "agent";

function report(result: OpenBotCallResult): never {
  emitAudit({
    event: "x_bot_called", host: "openbot", agent_id: result.agent?.id ?? null, agent: result.agent?.name ?? null,
    state: result.state, delivery_id: result.deliveryId, files: result.files.length, seconds: result.seconds,
  });
  const code = result.state === "done" ? EXIT.OK : result.state === "needs-person" ? EXIT.CONFIRMATION_REQUIRED : EXIT.FAILURES;
  endOwnJob(code, result.state === "done" ? "delivered" : result.state === "needs-person" ? "indeterminate" : result.state === "timed-out" ? "stalled" : "failed", jobFolder);
  if (json) { console.log(JSON.stringify({ ok: result.state === "done", ...result })); process.exit(code); }
  const who = result.agent?.name ?? "The agent";
  if (result.state === "done") {
    say(`${who} finished in ${result.seconds} s.`);
    if (result.files.length) {
      say(`Files it made, copied here (${result.files.length}):`);
      for (const f of result.files) say(`  ${f}`);
    } else {
      say("It made no file in its workspace. Its answer is all there is.");
    }
    say("");
    say("Its answer:");
    say(result.answer?.trim() || "(empty)");
  } else if (result.state === "needs-person") {
    say(`${who} waits for its person and the work is not done.`);
    for (const q of result.waitingFor) say(`  It asks: ${q}`);
    say("The person answers in OpenBot. Then: nrv bot status " + result.deliveryId);
    say("Until then, go on without it and say so in your delivery.");
  } else if (result.state === "timed-out") {
    say(`${who} was still working after ${result.seconds} s. It keeps going in OpenBot.`);
    say("Pick the result up later: nrv bot status " + result.deliveryId);
  } else {
    console.error(`bot: ${result.reason ?? "the call failed"}`);
    if (result.answer) console.error(result.answer.trim());
  }
  process.exit(code);
}

const host = typeof flags.host === "string" ? flags.host : null;
if (host && host !== "nirvana" && host !== "openbot" && host !== "hermes") fail("bot: --host is nirvana, openbot or hermes", EXIT.INVALID_ARGS);

/** The background job this process is, when `--detach` started it. */
const jobId = process.env[JOB_ID_ENV] && JOB_ID_RE.test(process.env[JOB_ID_ENV]!) ? process.env[JOB_ID_ENV]! : null;
/** A run that called this bot (a dispatch's worker): the bot shows among who is at work there. */
const parentRun = !jobId && process.env.NIRVANA_RUN_WORKSPACE ? process.env.NIRVANA_RUN_WORKSPACE : null;
const callsDir = () => path.join(nirvanaHome(), "state", "bot-calls");
/** This call's folder, once `ask` knows it. */
let jobFolder: string | null = null;

/** Ends this process's job, when it is one, with the call's outcome. */
function endOwnJob(code: number, state: string, folder: string | null, cost?: number | null): void {
  if (!jobId) return;
  try { finishJob(openJobStore(), jobId, { exit_code: code, state, outputs_dir: folder, cost_usd: cost ?? null }); } catch { /* the job then reads as lost */ }
}

/** The call's start and end, in the call's own folder (a job) or in the run that asked. */
function callEvent(folder: string | null, type: "run.started" | "agent.started" | "agent.finished" | "run.finished", actor: RunActor, data: Record<string, unknown>): void {
  if (folder) appendRunEvent(folder, { type, job: jobId, actor, data });
  if (parentRun && (type === "agent.started" || type === "agent.finished")) appendRunEvent(parentRun, { type, actor, data });
}

const copyFiles = (from: string, files: string[], to: string): string[] => {
  const copied: string[] = [];
  for (const file of files) {
    try {
      fs.mkdirSync(path.dirname(path.join(to, file)), { recursive: true });
      fs.copyFileSync(path.join(from, file), path.join(to, file));
      copied.push(path.join(to, file));
    } catch { /* one file that will not copy does not stop the rest */ }
  }
  return copied;
};

function reportNirvana(bot: NirvanaBot, result: BotTurnResult, folder: string, outDir: string | null): never {
  const copied = outDir && result.files.length ? copyFiles(folder, result.files, outDir) : [];
  emitAudit({
    event: "x_bot_called", host: "nirvana", agent_id: bot.id, agent: bot.name, state: result.state, delivery_id: jobId,
    files: result.files.length, seconds: result.seconds, cost_usd: result.costUsd,
  });
  const code = result.state === "done" ? EXIT.OK : EXIT.FAILURES;
  endOwnJob(code, result.state === "done" ? "delivered" : "failed", folder, result.costUsd);
  if (json) {
    console.log(JSON.stringify({ ok: result.state === "done", host: "nirvana", bot: { id: bot.id, name: bot.name }, job: jobId, folder, ...result, copied }));
    process.exit(code);
  }
  if (result.state === "done") {
    say(`${bot.name} finished in ${result.seconds} s.${typeof result.costUsd === "number" ? ` Cost: US$ ${result.costUsd.toFixed(4)}.` : ""}`);
    if (result.files.length) {
      say(`Files it made (${result.files.length}), in ${outDir && copied.length ? outDir : folder}:`);
      for (const f of result.files) say(`  ${f}`);
    } else {
      say("It made no file. Its answer is all there is.");
    }
    say("");
    say("Its answer:");
    say(result.answer?.trim() || "(empty)");
  } else {
    console.error(`bot: ${bot.name} could not finish: ${result.reason ?? "the turn failed"}`);
    if (result.answer) console.error(result.answer.trim());
  }
  process.exit(code);
}

/** Is another call of this bot running now? Then this one starts its own session. */
function busy(bot: NirvanaBot): boolean {
  try {
    return listJobs(openJobStore(), { status: "running", limit: 200 }).some((job) =>
      job.id !== jobId && job.command[0] === "bot" && job.command[1] === "ask" && findBot(job.command[2] ?? "")?.id === bot.id);
  } catch {
    return false;
  }
}

function reportHermes(result: HermesCallResult): never {
  emitAudit({
    event: "x_bot_called", host: "hermes", agent_id: result.bot?.id ?? null, agent: result.bot?.name ?? null,
    state: result.state, delivery_id: null, files: result.files.length, seconds: result.seconds,
    cost_usd: result.usage?.cost_usd ?? null,
  });
  const code = result.state === "done" ? EXIT.OK : EXIT.FAILURES;
  endOwnJob(code, result.state === "done" ? "delivered" : result.state === "timed-out" ? "stalled" : "failed", jobFolder, result.usage?.cost_usd ?? null);
  if (json) { console.log(JSON.stringify({ ok: result.state === "done", host: "hermes", ...result })); process.exit(code); }
  const who = result.bot?.name ?? "The Bot";
  if (result.state === "done") {
    say(`${who} finished in ${result.seconds} s.${typeof result.usage?.cost_usd === "number" ? ` Cost: US$ ${result.usage.cost_usd.toFixed(4)} (${result.usage.cost_status ?? "estimated"}).` : ""}`);
    if (result.files.length) {
      say(`Files in the folder it worked in (${result.files.length}):`);
      for (const f of result.files) say(`  ${f}`);
    } else {
      say("It made no file. Its answer is all there is.");
    }
    say("");
    say("Its answer:");
    say(result.answer?.trim() || "(empty)");
  } else if (result.state === "timed-out") {
    say(`${who} was still working after ${result.seconds} s and was stopped.`);
    if (result.resume) {
      say("Continue that turn where it stopped (same session):");
      say(`  ${result.resume}`);
    } else {
      say(`${result.reason ?? "It cannot be continued"}. Ask again with a longer --timeout, or with a smaller task.`);
    }
    for (const f of result.files) say(`  left behind: ${f}`);
  } else {
    console.error(`bot: ${result.reason ?? "the call failed"}`);
    if (result.answer) console.error(result.answer.trim());
  }
  process.exit(code);
}

if (cmd === "list") {
  const own = !host || host === "nirvana" ? nirvanaBots() : [];
  const agents = host === "hermes" || host === "nirvana" ? [] : openBotSpecialists();
  const running = openBotReachable();
  const bots = host === "openbot" || host === "nirvana" ? [] : hermesBots();
  const hermesHere = Boolean(hermesBinary());
  if (json) {
    console.log(JSON.stringify({ ok: true, nirvana: { dir: botsDir(), bots: own }, reachable: running, agents, hermes: { installed: hermesHere, bots } }));
    process.exit(EXIT.OK);
  }
  if (!own.length && !agents.length && !bots.length) {
    say("No bot of yours, no OpenBot agent and no Hermes Bot can be called from this computer.");
    say(`Make one of your own: nrv bot create "<name>" --runtime ${BOT_RUNTIMES[0]} --description "<what it does>"`);
    say(HOW_TO_OPEN);
    say("A Hermes profile is callable once it is a Bot in Bot Mode's roster.");
    process.exit(EXIT.OK);
  }
  if (own.length) {
    say(`Your bots (${own.length}):`);
    for (const b of own) say(`  "${b.name}" (${b.id}, ${b.runtime}${b.model ? ` ${b.model}` : ""}): ${b.description || "no description"}`);
  }
  if (agents.length) {
    if (own.length) say("");
    say(`OpenBot agents that can be called (${agents.length})${running ? "" : " — OpenBot is closed now, so a call will not go through until it opens"}:`);
    for (const a of agents) say(`  "${a.name}"${a.provider ? ` (${a.provider})` : ""}: ${a.description || "no description"}`);
  }
  if (bots.length) {
    if (own.length || agents.length) say("");
    say(`Hermes Bots that can be called (${bots.length})${hermesHere ? "" : " — the hermes command is not on PATH, so a call will not go through"}:`);
    for (const b of bots) say(`  "${b.name}" (${b.id}): ${b.description || "no description"}`);
  }
  say("");
  say('Hand one a part of the work: nrv bot ask "<name>" "<what you need>" --out <folder>');
  process.exit(EXIT.OK);
}

if (cmd === "ask") {
  // A runtime called for a piece makes the piece itself: a bot would be one more agent nobody counted.
  if (currentRole() === "exec") fail("bot: refused: a call to another runtime makes its piece itself and hands it to no one");
  const [reference, given] = rest;
  // The task may come in the environment: a caller's words never pass through a shell that way.
  const task = given ?? process.env.NIRVANA_BOT_TASK ?? "";
  if (!reference || !task.trim() || rest.length > 2) fail(USAGE, EXIT.INVALID_ARGS);
  // Your own bots first; then OpenBot, as before; a Hermes Bot when asked for, or when OpenBot has no agent of that name.
  const want = reference.replace(/^@/, "").trim().toLowerCase();
  const own = host === null || host === "nirvana" ? findBot(reference) : null;
  if (host === "nirvana" && !own) fail(`bot: you have no bot "${reference}". nrv bot list shows them.`);
  const inOpenBot = !own && host !== "hermes" && openBotSpecialists().some((a) => a.name.toLowerCase() === want || a.id.toLowerCase() === want);
  const inHermes = !own && host !== "openbot" && hermesBots().some((b) => b.id === want || b.name.toLowerCase() === want);
  const which = own ? "nirvana" : host === "hermes" || (!inOpenBot && inHermes) ? "hermes" : "openbot";

  if (flags.detach !== undefined) {
    // A bot nobody has is said now, not by a job that fails a moment later.
    if (!own && !inOpenBot && !inHermes) fail(`bot: there is no bot "${reference}": not one of yours, not an OpenBot agent, not a Hermes Bot. nrv bot list shows them.`);
    // The same call, as a job: this script again, without --detach, in the background.
    const argv = process.argv.slice(2).filter((a) => a !== "--detach" && !a.startsWith("--detach="));
    if (given === undefined) argv.splice(argv.indexOf(reference) + 1, 0, task);
    const db = openJobStore();
    const started = startDetachedJob(db, { script: import.meta.path, args: argv, command: ["bot", ...argv], cwd: process.cwd() });
    if (!started.ok) fail(`bot: the call could not start in the background: ${started.error}`);
    const name = own?.name ?? reference;
    if (json) { console.log(JSON.stringify({ ok: true, job: started.job.id, host: which, bot: { id: own?.id ?? reference, name } })); process.exit(EXIT.OK); }
    say(`${name} is on it, as job ${started.job.id}.`);
    say(`Follow it: nrv job events ${started.job.id} --follow · its answer: nrv job wait ${started.job.id}`);
    process.exit(EXIT.OK);
  }

  // A job keeps its call in a folder of its own; so does a call to one of your bots, which works there.
  jobFolder = jobId ? path.join(callsDir(), jobId) : own ? path.join(callsDir(), newJobId().replace(/^job-/, "call-")) : null;
  if (jobFolder) {
    fs.mkdirSync(jobFolder, { recursive: true });
    if (jobId) try { noteJob(openJobStore(), jobId, { run_dir: jobFolder, outputs_dir: jobFolder }); } catch { /* the job then shows no folder */ }
  }
  const outFlag = typeof flags.out === "string" ? path.resolve(flags.out) : null;
  if (own) reportNirvana(own, runBotTurn(own, task, { folder: jobFolder!, cwd: process.cwd(), job: jobId, timeoutMs: timeoutMs(), resume: !busy(own) }), jobFolder!, outFlag);

  const actor: RunActor = { kind: "bot", id: reference, name: reference };
  callEvent(jobFolder, "run.started", actor, { host: which, task });
  callEvent(jobFolder, "agent.started", actor, { host: which });
  const finish = (state: string, answer: string | null, seconds: number, files: number) => {
    if (jobFolder && answer?.trim()) fs.writeFileSync(path.join(jobFolder, "_ANSWER.md"), `${answer.trim()}\n`, "utf8");
    callEvent(jobFolder, "agent.finished", actor, { ok: state === "done", seconds, files });
    callEvent(jobFolder, "run.finished", actor, { state, seconds, ...(answer?.trim() ? { answer: answer.trim() } : {}) });
  };
  if (which === "hermes") {
    const outDir = jobFolder ?? outFlag ?? path.resolve(path.join("from-hermes", slug(reference)));
    const result = await askHermesBot(reference, task, { outDir, timeoutMs: timeoutMs() });
    finish(result.state, result.answer, result.seconds, result.files.length);
    if (jobFolder && outFlag) copyFiles(jobFolder, madeFiles(jobFolder), outFlag);
    reportHermes(result);
  }
  const outDir = jobFolder ?? outFlag ?? path.resolve(path.join("from-openbot", slug(reference)));
  const result = await askOpenBot(reference, task, { outDir, timeoutMs: timeoutMs() });
  finish(result.state, result.answer, result.seconds, result.files.length);
  if (jobFolder && outFlag) copyFiles(jobFolder, madeFiles(jobFolder), outFlag);
  report(result);
}

if (cmd === "create") {
  const refused = creationRefusal("bot");
  if (refused) fail(`bot: ${refused}`);
  // The name and description may come in the environment, as JSON: a caller's words never pass through a shell that way.
  let spec: { name?: unknown; description?: unknown; runtime?: unknown; model?: unknown; effort?: unknown; id?: unknown } = {};
  if (process.env.NIRVANA_BOT_SPEC) {
    try { spec = JSON.parse(process.env.NIRVANA_BOT_SPEC); } catch { fail("bot: NIRVANA_BOT_SPEC is not JSON", EXIT.INVALID_ARGS); }
  }
  const text = (value: unknown) => (typeof value === "string" ? value : undefined);
  const name = rest[0] ?? text(spec.name);
  const runtime = text(flags.runtime) ?? text(spec.runtime);
  if (!name || rest.length > 1 || !runtime) fail(USAGE, EXIT.INVALID_ARGS);
  try {
    const bot = createBot({ name: name!, description: text(flags.description) ?? text(spec.description) ?? "", runtime: runtime!, model: text(flags.model) ?? text(spec.model) ?? null, effort: text(flags.effort) ?? text(spec.effort) ?? null, id: text(flags.id) ?? text(spec.id) });
    if (json) { console.log(JSON.stringify({ ok: true, bot })); process.exit(EXIT.OK); }
    say(`Made ${bot.name} (${bot.id}), on ${bot.runtime}, in ${bot.dir}.`);
    say(`Its instructions are ${path.join(bot.dir, "SOUL.md")}; change them as you like.`);
    say(`Ask it something: nrv bot ask ${bot.id} "<what you need>"`);
    process.exit(EXIT.OK);
  } catch (e) {
    fail(`bot: ${(e as Error).message}`, EXIT.INVALID_ARGS);
  }
}

if (cmd === "show") {
  const [id] = rest;
  if (!id || rest.length > 1) fail(USAGE, EXIT.INVALID_ARGS);
  const bot = findBot(id);
  if (!bot) fail(`bot: you have no bot "${id}". nrv bot list shows them.`);
  const soul = botSoul(bot!);
  if (json) { console.log(JSON.stringify({ ok: true, bot, soul, soul_written: soulIsWritten(bot!, soul) })); process.exit(EXIT.OK); }
  say(`${bot!.name} (${bot!.id}), on ${bot!.runtime}${bot!.model ? ` with ${bot!.model}` : ""}${bot!.effort ? ` at effort ${bot!.effort}` : ""}${bot!.connectors.length ? `, with ${bot!.connectors.length} connector(s)` : ""}.`);
  if (bot!.description) say(bot!.description);
  say("");
  say(`Its instructions (${path.join(bot!.dir, "SOUL.md")}${soulIsWritten(bot!, soul) ? ", as Nirvana wrote them" : ", as you wrote them"}):`);
  say(soul.trimEnd());
  process.exit(EXIT.OK);
}

if (cmd === "edit") {
  const [id] = rest;
  if (!id || rest.length > 1) fail(USAGE, EXIT.INVALID_ARGS);
  const bot = findBot(id);
  if (!bot) fail(`bot: you have no bot "${id}". nrv bot list shows them.`);
  // A person's words may come in the environment, as JSON: they never pass through a shell that way.
  let changes: BotChanges = {};
  if (process.env.NIRVANA_BOT_CHANGES) {
    try { changes = JSON.parse(process.env.NIRVANA_BOT_CHANGES) as BotChanges; } catch { fail("bot: NIRVANA_BOT_CHANGES is not JSON", EXIT.INVALID_ARGS); }
    if (!changes || typeof changes !== "object" || Array.isArray(changes)) fail("bot: NIRVANA_BOT_CHANGES is an object", EXIT.INVALID_ARGS);
  }
  for (const key of ["name", "description", "runtime", "model", "effort"] as const) if (typeof flags[key] === "string") changes[key] = flags[key];
  if (flags["no-model"] === true) changes.model = null;
  if (flags["no-effort"] === true) changes.effort = null;
  if (flags["default-instructions"] === true) changes.soul = null;
  if (typeof flags.instructions === "string") {
    try { changes.soul = fs.readFileSync(path.resolve(flags.instructions), "utf8"); } catch { fail(`bot: cannot read ${flags.instructions}`, EXIT.INVALID_ARGS); }
  }
  if (Object.keys(changes).length === 0) fail(USAGE, EXIT.INVALID_ARGS);
  try {
    const saved = updateBot(bot!.id, changes);
    if (json) { console.log(JSON.stringify({ ok: true, bot: saved })); process.exit(EXIT.OK); }
    say(`${saved.name} (${saved.id}) is on ${saved.runtime}${saved.model ? ` with ${saved.model}` : ""}${saved.effort ? ` at effort ${saved.effort}` : ""}. Its instructions are ${path.join(saved.dir, "SOUL.md")}.`);
    process.exit(EXIT.OK);
  } catch (e) {
    fail(`bot: ${(e as Error).message}`, EXIT.INVALID_ARGS);
  }
}

if (cmd === "remove") {
  const [id] = rest;
  if (!id || rest.length > 1) fail(USAGE, EXIT.INVALID_ARGS);
  const bot = findBot(id);
  if (!bot || !removeBot(bot.id)) fail(`bot: you have no bot "${id}". nrv bot list shows them.`);
  if (json) { console.log(JSON.stringify({ ok: true, removed: bot!.id })); process.exit(EXIT.OK); }
  say(`Removed ${bot!.name} (${bot!.id}). The files its calls made stay in ${callsDir()}.`);
  process.exit(EXIT.OK);
}

if (cmd === "connectors") {
  const [id] = rest;
  if (!id || rest.length > 1) fail(USAGE, EXIT.INVALID_ARGS);
  const bot = findBot(id);
  if (!bot) fail(`bot: you have no bot "${id}". nrv bot list shows them.`);
  if (flags.set !== undefined) {
    let given: unknown;
    try { given = JSON.parse(process.env.NIRVANA_BOT_CONNECTORS ?? ""); } catch { fail("bot: NIRVANA_BOT_CONNECTORS is not JSON", EXIT.INVALID_ARGS); }
    try {
      const saved = setBotConnectors(bot!.id, given);
      if (json) { console.log(JSON.stringify({ ok: true, bot: { id: saved.id, name: saved.name, runtime: saved.runtime }, connectors: saved.connectors })); process.exit(EXIT.OK); }
      say(saved.connectors.length ? `${saved.name} may use: ${saved.connectors.map((c) => `${connectorLabel(c.name)} (${c.access})`).join(", ")}.` : `${saved.name} has no connector of yours now.`);
      process.exit(EXIT.OK);
    } catch (e) {
      fail(`bot: ${(e as Error).message}`, EXIT.INVALID_ARGS);
    }
  }
  const offered = await availableConnectors(bot!.runtime);
  if (json) {
    console.log(JSON.stringify({ ok: true, bot: { id: bot!.id, name: bot!.name, runtime: bot!.runtime }, connectors: bot!.connectors, available: offered.connectors, ...(offered.connectors ? {} : { reason: offered.reason }) }));
    process.exit(EXIT.OK);
  }
  say(bot!.connectors.length ? `${bot!.name} may use: ${bot!.connectors.map((c) => `${connectorLabel(c.name)} (${c.access})`).join(", ")}.` : `${bot!.name} has no connector of yours.`);
  if (!offered.connectors) { say(offered.reason); process.exit(EXIT.OK); }
  say("");
  say(`What ${bot!.runtime} offers (${offered.connectors.length}):`);
  for (const c of offered.connectors) say(`  "${c.name}": ${c.status}${c.status === "needs-auth" ? " (sign in to it in Claude Code: /mcp)" : ""}`);
  process.exit(EXIT.OK);
}

if (cmd === "status") {
  const [deliveryId] = rest;
  if (!deliveryId || rest.length > 1) fail(USAGE, EXIT.INVALID_ARGS);
  report(await resumeOpenBot(deliveryId, { outDir: typeof flags.out === "string" ? path.resolve(flags.out) : undefined, timeoutMs: timeoutMs() }));
}

fail(USAGE, cmd ? EXIT.INVALID_ARGS : EXIT.OK);

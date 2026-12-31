#!/usr/bin/env bun
// schedule.ts — `nrv schedule`: work that starts at a set time, again and again, or when a file arrives.
//
//   nrv schedule add <when> <what> [--name "<name>"] [--project <dir>] [--dry-run] [--json]
//     when  --at "2026-12-24 09:00" | --at 09:00 | --in 2h
//           --every 30m|2h|1d|1w [--from "2026-12-07 09:00"]
//           --cron "0 9 * * 1-5"
//           --folder <dir> [--files "*.pdf, *.docx"] [--daily <n>]
//     what  --squad <slug> | --business <slug> | --auto | --agent-x, with --brief "<text>" | --brief-file <file>,
//           [--runtime <name> [--model <id>]] [--max-budget <usd>] [--safe] [--intake <name>=<value>]...
//           --bot <bot> --task "<text>" [--host nirvana|openbot|hermes]
//   nrv schedule list [--project <dir>] [--json]
//   nrv schedule show <id> [--json]
//   nrv schedule edit <id> [any of add's flags]
//   nrv schedule pause <id> | resume <id> | remove <id> [--json]
//   nrv schedule run <id> [--json]         start it now, out of turn
//   nrv schedule tick [--json]             start what is due: the computer's timer runs this every minute
//   nrv schedule system [status|install|remove] [--json]
//
// An app passes a schedule as JSON in NIRVANA_SCHEDULE_SPEC ({name, when,
// action, cwd}) instead of the flags, so free text never goes on a command
// line. Times are the computer's local time. What a schedule starts is an
// ordinary job (`nrv job`), started in its project folder; a dispatch that names
// no runtime runs on the runtime of the session that scheduled it.
import * as fs from "node:fs";
import * as path from "node:path";
import type { Database } from "bun:sqlite";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { currentRole } from "../../_shared/lib/dispatch-depth.ts";
import { getJob, jobStoreFile, openJobStore } from "../../_shared/lib/job-store.ts";
import {
  anyActive, checkAction, checkStart, createSchedule, getSchedule, listFires, listSchedules, prepareSchedules, removeSchedule, setEnabled, updateSchedule,
  type Schedule, type ScheduleAction, type ScheduleTarget,
} from "../../_shared/lib/schedule-store.ts";
import { folderLook } from "../../_shared/lib/schedule-arrivals.ts";
import { describeWhen, formatLocal, parseEvery, parseMoment, upcoming, type When } from "../../_shared/lib/schedule-time.ts";
import { fireSchedule, scheduleFolder, tick } from "../lib/schedule-fire.ts";
import { installSystem, removeSystem, systemKind, systemStatus, tickEnvironment, type SystemStatus, type TickCommand } from "../lib/schedule-system.ts";

const USAGE = [
  "nrv schedule — work that starts at a set time, again and again, or when a file arrives (the computer's local time)",
  "",
  "  add <when> <what> [--name \"<name>\"] [--project <dir>] [--dry-run] [--json]",
  "    when:  --at \"2026-12-24 09:00\" | --at 09:00 | --in 2h",
  "           --every 30m|2h|1d|1w [--from \"2026-12-07 09:00\"]   (the first time: --from, else the next minute)",
  "           --cron \"<minute> <hour> <day> <month> <weekday>\"   (\"0 9 * * 1-5\": weekdays at 09:00)",
  "           --folder <dir> [--files \"*.pdf, *.docx\"] [--daily <n>]   (when a file arrives in the folder)",
  "    what:  --squad <slug> | --business <slug> | --auto | --agent-x  with  --brief \"<text>\" | --brief-file <file>",
  "           [--runtime <name> [--model <id>]] [--max-budget <usd>] [--safe] [--intake <name>=<value>]",
  "           --bot <bot> --task \"<text>\" [--host nirvana|openbot|hermes]",
  "  list [--project <dir>] [--json]           the schedules, the soonest first",
  "  show <id> [--json]                        one schedule, its next times and what it started",
  "  edit <id> [any of add's flags]            change it; a new when counts from now",
  "  pause <id> | resume <id> | remove <id>    resuming counts from now: what came due while paused does not run",
  "  run <id>                                  start it now, out of turn (its next time stays)",
  "  tick                                      start what is due; the computer's timer runs it every minute",
  "  system [status|install|remove]            that timer: launchd, systemd, cron or Task Scheduler",
  "",
  "Work comes due at most every 5 minutes. An occurrence missed while the computer was off runs once when it is",
  "back; one that comes while the last is still running is skipped. NIRVANA_SCHEDULE_SPEC (JSON: name, when,",
  "action, cwd) replaces the flags for an app.",
  "",
  "With --folder, the work starts a minute or two after a file arrives whole, with the paths of the files in its",
  "brief. Those already there do not count, nor subfolders, links, hidden files and downloads under way. Files that",
  "come while it runs go together in the next one. At most --daily works in 24 hours (default 20). run <id> takes",
  "every file the folder holds now.",
].join("\n");

const argv = process.argv.slice(2);
const { positional, flags } = parseArgs(argv);
const json = Boolean(flags.json);
const cmd = positional[0] ?? "list";

function say(line = ""): void {
  if (!json) console.log(line);
}

function fail(message: string, code: number = EXIT.FAILURES): never {
  if (json) console.log(JSON.stringify({ ok: false, error: message }));
  else console.error(`✗ nrv schedule: ${message}`);
  process.exit(code);
}

if (flags.help || flags.h || cmd === "help") {
  console.log(USAGE);
  process.exit(EXIT.OK);
}

// A schedule starts its work later, from the computer's timer, with none of the
// marks that say who asked for it: made from inside a running work, it would be
// a way past the rule of who may open what (dispatch-depth.ts). Reading is free.
{
  const role = currentRole();
  const reads = cmd === "list" || cmd === "show" || (cmd === "system" && (positional[1] ?? "status") === "status");
  if (role && !reads) fail(`refused: this is a running ${role}, and work in progress schedules nothing. If the request needs something to run later, say so in your account of the work: the person schedules it`);
}

let db: Database;
try {
  db = prepareSchedules(openJobStore());
} catch (e) {
  fail(`the schedules live in the job store (${jobStoreFile()}), which could not be opened: ${(e as Error).message}`);
}

const realpath = (dir: string) => {
  try { return fs.realpathSync(dir); } catch { return path.resolve(dir); }
};

/** Every value of a flag that may repeat (--intake). */
function repeated(name: string): string[] {
  const values: string[] = [];
  argv.forEach((arg, i) => {
    if (arg === `--${name}` && argv[i + 1] !== undefined) values.push(argv[i + 1]!);
    else if (arg.startsWith(`--${name}=`)) values.push(arg.slice(name.length + 3));
  });
  return values;
}

const text = (name: string): string | undefined => (typeof flags[name] === "string" ? (flags[name] as string) : undefined);

// ── reading a schedule from the flags or the app's JSON ─────────────────

/** The `when` the flags say, or undefined when they say none. */
function whenFromFlags(now: Date, base?: When): When | undefined {
  const given = ["at", "in", "every", "cron", "folder"].filter(name => flags[name] !== undefined);
  if (given.length > 1) fail(`say when once: --${given.join(", --")} were all given`, EXIT.INVALID_ARGS);
  const daily = text("daily") !== undefined ? Number(text("daily")) : undefined;
  if (text("folder")) return { kind: "folder", folder: /^~($|[\\/])/.test(text("folder")!) ? text("folder")! : path.resolve(text("folder")!), files: text("files"), daily };
  if (text("files") !== undefined || daily !== undefined) {
    if (given.length || base?.kind !== "folder") fail("--files and --daily go with --folder", EXIT.INVALID_ARGS);
    return { ...base, files: text("files") ?? base.files, daily: daily ?? base.daily };
  }
  try {
    if (text("at")) return { kind: "at", at: parseMoment(text("at")!, now).toISOString() };
    if (text("in")) {
      const every = parseEvery(text("in")!);
      const minutes = every.count * { minutes: 1, hours: 60, days: 1440, weeks: 10080 }[every.unit];
      return { kind: "at", at: new Date(now.getTime() + minutes * 60_000).toISOString() };
    }
    if (text("every")) {
      // The first time: --from, else the next whole minute, so "every 2h" starts now.
      const from = text("from") ? parseMoment(text("from")!, now) : new Date(Math.floor(now.getTime() / 60_000) * 60_000 + 60_000);
      return { kind: "every", every: parseEvery(text("every")!), from: from.toISOString() };
    }
    if (text("cron")) return { kind: "cron", cron: text("cron")! };
  } catch (e) {
    fail((e as Error).message, EXIT.INVALID_ARGS);
  }
  if (given.length) fail(`--${given[0]} needs a value`, EXIT.INVALID_ARGS);
  return undefined;
}

/** The action the flags say, over `base` when editing; undefined when they say nothing about it. */
function actionFromFlags(base?: ScheduleAction): ScheduleAction | undefined {
  const targets: ScheduleTarget[] = [];
  if (text("squad")) targets.push({ kind: "squad", slug: text("squad")! });
  if (text("business")) targets.push({ kind: "business", slug: text("business")! });
  if (flags.auto) targets.push({ kind: "auto" });
  if (flags["agent-x"]) targets.push({ kind: "agent-x" });
  if (targets.length + (text("bot") ? 1 : 0) > 1) fail("the work goes to one target: a squad, a business, auto, agent-x or a bot", EXIT.INVALID_ARGS);
  const intake = repeated("intake");
  const touched = targets.length || text("bot") || ["brief", "brief-file", "task", "runtime", "model", "max-budget", "host"].some(text) || flags.safe || flags["no-safe"] || intake.length;
  if (!touched) return undefined;

  if (text("bot") || (!targets.length && base?.kind === "bot")) {
    const previous = base?.kind === "bot" ? base : undefined;
    return {
      kind: "bot",
      bot: text("bot") ?? previous?.bot ?? "",
      task: text("task") ?? previous?.task ?? "",
      host: (text("host") as "nirvana" | "openbot" | "hermes" | undefined) ?? previous?.host ?? null,
    };
  }
  const previous = base?.kind === "dispatch" ? base : undefined;
  const target = targets[0] ?? previous?.target;
  if (!target) fail("say who does the work: --squad, --business, --auto, --agent-x or --bot", EXIT.INVALID_ARGS);
  let brief = text("brief") ?? previous?.brief ?? "";
  if (text("brief-file")) {
    try { brief = fs.readFileSync(text("brief-file")!, "utf8"); } catch (e) { fail(`--brief-file: ${(e as Error).message}`, EXIT.INVALID_ARGS); }
  }
  const budget = text("max-budget");
  const answers = { ...(previous?.intake ?? {}) };
  for (const pair of intake) {
    const eq = pair.indexOf("=");
    if (eq < 1) fail(`--intake takes <name>=<value>, not "${pair}"`, EXIT.INVALID_ARGS);
    answers[pair.slice(0, eq).trim()] = pair.slice(eq + 1);
  }
  return {
    kind: "dispatch",
    target,
    brief,
    runtime: text("runtime") ?? previous?.runtime ?? null,
    // Another runtime drops the old one's model: it was that vendor's.
    model: text("model") ?? (text("runtime") && text("runtime") !== previous?.runtime ? null : previous?.model ?? null),
    max_budget_usd: budget !== undefined ? Number(budget) : (previous?.max_budget_usd ?? null),
    safe: flags["no-safe"] ? false : Boolean(flags.safe) || Boolean(previous?.safe),
    intake: answers,
  };
}

interface Spec {
  name?: string;
  when?: When;
  action?: ScheduleAction;
  cwd?: string;
}

/** What the person asked for: the app's JSON, else the flags. */
function readSpec(now: Date, base?: Schedule): Spec {
  const raw = process.env.NIRVANA_SCHEDULE_SPEC;
  if (raw) {
    try {
      const spec = JSON.parse(raw) as Spec;
      if (!spec || typeof spec !== "object") throw new Error("not an object");
      return spec;
    } catch (e) {
      fail(`NIRVANA_SCHEDULE_SPEC is not a schedule in JSON: ${(e as Error).message}`, EXIT.INVALID_ARGS);
    }
  }
  return {
    name: text("name"),
    when: whenFromFlags(now, base?.when),
    action: actionFromFlags(base?.action),
    cwd: text("project") ? path.resolve(text("project")!) : undefined,
  };
}

/** The checks that need the library, the runtimes and the bots: what `nrv dispatch` and `nrv bot ask` would refuse. */
async function checkRunnable(action: ScheduleAction, cwd: string): Promise<ScheduleAction> {
  if (action.kind === "bot") {
    const { findBot } = await import("../../_shared/lib/nirvana-bots.ts");
    const { openBotSpecialists } = await import("../../_shared/lib/openbot-call.ts");
    const { hermesBots } = await import("../../_shared/lib/hermes-bots.ts");
    const want = action.bot.replace(/^@/, "").trim().toLowerCase();
    const own = action.host == null || action.host === "nirvana" ? findBot(action.bot) : null;
    const known = Boolean(own)
      || (action.host !== "hermes" && action.host !== "nirvana" && openBotSpecialists(undefined, cwd).some(a => a.name.toLowerCase() === want || a.id.toLowerCase() === want))
      || (action.host !== "openbot" && action.host !== "nirvana" && hermesBots().some(b => b.id === want || b.name.toLowerCase() === want));
    if (!known) fail(`there is no bot "${action.bot}": nrv bot list shows them`, EXIT.INVALID_ARGS);
    return action;
  }
  const { listRuntimes } = await import("../../_shared/lib/host-agent-driver.ts");
  const { canonicalRuntimeName, detectSessionHost, readAppRuntimePolicy } = await import("../lib/runtime-rules.ts");
  const runtimes = listRuntimes().map(r => r.name as string);
  let runtime = action.runtime ? canonicalRuntimeName(action.runtime) : null;
  if (runtime && !runtimes.includes(runtime)) fail(`unknown runtime "${action.runtime}". Valid: ${runtimes.join(", ")}`, EXIT.INVALID_ARGS);
  // Under the computer's timer no session is around to name one: the one that scheduled it runs it. Unless a
  // host app's settings send work to the best or the cheapest model: that is chosen each time it runs.
  if (!readAppRuntimePolicy()?.pick) runtime ??= detectSessionHost();
  const target = action.target;
  if (target.kind === "squad" || target.kind === "business") {
    const { enumerate, resolveScope } = await import("../../_shared/lib/scope.ts");
    const { paths } = await import("../../_shared/lib/bun-helpers.ts");
    const kind = target.kind === "squad" ? "squads" : "businesses";
    const hit = enumerate(resolveScope({ cwd }), kind).find(e => e.slug === target.slug && !e.overridden);
    const dir = hit?.dir ?? path.join(kind === "squads" ? paths.SQUADS_DIR : paths.BUSINESSES_DIR, target.slug);
    if (!fs.existsSync(dir)) fail(`${target.kind} "${target.slug}" is not installed (nrv list-${kind} lists them)`, EXIT.INVALID_ARGS);
  }
  return { ...action, runtime: runtime ?? null };
}

// ── what the person sees ────────────────────────────────────────────────

const tickCommand = (): TickCommand => ({
  bun: process.execPath,
  args: [...ENGINE_BUN_ARGS, path.join(import.meta.dir, "schedule.ts"), "tick"],
  env: tickEnvironment(),
  log: path.join(path.dirname(jobStoreFile()), "schedule.log"),
});

/** The computer's timer follows the schedules: there while one is active, gone when none is. */
function syncSystem(): SystemStatus & { error?: string } {
  const kind = systemKind();
  try {
    return anyActive(db) ? installSystem(tickCommand(), kind) : removeSystem(kind);
  } catch (e) {
    return { ...systemStatus(kind), error: (e as Error).message };
  }
}

function view(schedule: Schedule) {
  return {
    ...schedule, description: describeWhen(schedule.when), last: listFires(db, schedule.id, 1)[0] ?? null,
    ...(schedule.when.kind === "folder" ? { look: folderLook(db, schedule.id) } : {}),
  };
}

function doing(action: ScheduleAction): string {
  if (action.kind === "bot") return `bot ${action.bot}`;
  const target = action.target;
  const who = target.kind === "auto" ? "the squad Nirvana chooses" : target.kind === "agent-x" ? "the generalist" : `${target.kind} ${target.slug}`;
  return `${who}${action.runtime ? ` on ${action.runtime}` : ""}`;
}

function describe(schedule: Schedule): void {
  const look = schedule.when.kind === "folder" ? folderLook(db, schedule.id) : null;
  const watching = look && (look.error ? `the folder ${look.error}` : look.waiting ? `${look.waiting} waiting` : "watching");
  const state = schedule.status === "paused" ? "paused" : schedule.status === "done" ? "done" : watching ? watching : schedule.next_at ? `next ${formatLocal(new Date(schedule.next_at))}` : "";
  say(`${schedule.id}  ${schedule.name}`);
  say(`  ${describeWhen(schedule.when)} · ${state}`);
  say(`  ${doing(schedule.action)}, in ${schedule.cwd}`);
}

function systemLine(status: SystemStatus & { error?: string }): string {
  if (status.error) return `The computer's timer could not be set (${status.error}). Until it is, the work comes due only while an app that ticks is open, or with nrv schedule tick.`;
  if (status.kind === "off") return "No system timer here: the work comes due while an app that ticks is open, or with nrv schedule tick.";
  if (status.installed && status.lingering === false) return `The computer starts it (systemd), but ${status.note}.`;
  if (status.installed) return `The computer starts it (${status.kind}), with no app open; while it sleeps, the work waits for it to wake.`;
  return "No schedule is active, so the computer's timer is off.";
}

function nextTimes(schedule: Schedule, count: number): string[] {
  if (!schedule.enabled || !schedule.next_at) return [];
  const first = new Date(schedule.next_at);
  return [first, ...upcoming(schedule.when, first, count - 1)].map(d => d.toISOString());
}

// ── the subcommands ─────────────────────────────────────────────────────

function find(id: string | undefined): Schedule {
  if (!id) fail(`${cmd} needs a schedule id: nrv schedule list shows them`, EXIT.INVALID_ARGS);
  const schedule = getSchedule(db, id) ?? listSchedules(db).find(s => s.id.endsWith(id));
  if (!schedule) fail(`there is no schedule "${id}": nrv schedule list shows them`, EXIT.INVALID_ARGS);
  return schedule;
}

const now = new Date();

switch (cmd) {
  case "add": {
    const spec = readSpec(now);
    if (!spec.when) fail("say when: --at, --in, --every, --cron or --folder", EXIT.INVALID_ARGS);
    if (!spec.action) fail("say what: --squad, --business, --auto or --agent-x with --brief, or --bot with --task", EXIT.INVALID_ARGS);
    const cwd = realpath(spec.cwd ?? process.cwd());
    if (!fs.existsSync(cwd)) fail(`the project folder ${cwd} is not there`, EXIT.INVALID_ARGS);
    let action: ScheduleAction;
    try {
      action = checkAction(spec.action);
    } catch (e) {
      fail((e as Error).message, EXIT.INVALID_ARGS);
    }
    action = await checkRunnable(action, cwd);
    if (flags["dry-run"]) {
      // Checked as add checks it, and nothing kept: what an app shows before the person confirms.
      let when: When;
      try { when = checkStart(spec.when, cwd, now); } catch (e) { fail((e as Error).message, EXIT.INVALID_ARGS); }
      if (when.kind === "folder") {
        if (json) console.log(JSON.stringify({ ok: true, dry_run: true, when, action, description: describeWhen(when), next: [] }));
        else say(`${describeWhen(when)}, at most ${when.daily} times in 24 hours`);
        process.exit(EXIT.OK);
      }
      const next = upcoming(when, new Date(now.getTime() - 1), 5).map(d => d.toISOString());
      if (json) console.log(JSON.stringify({ ok: true, dry_run: true, when, action, description: describeWhen(when), next }));
      else say(`${describeWhen(when)}: ${next.map(n => formatLocal(new Date(n))).join(", ")}`);
      process.exit(EXIT.OK);
    }
    let schedule: Schedule;
    try {
      schedule = createSchedule(db, { name: spec.name, when: spec.when, action: action!, cwd, now });
    } catch (e) {
      fail((e as Error).message, EXIT.INVALID_ARGS);
    }
    const system = syncSystem();
    if (json) {
      console.log(JSON.stringify({ ok: true, schedule: view(schedule), next: nextTimes(schedule, 5), system }));
      process.exit(EXIT.OK);
    }
    say(`Scheduled ${schedule.id}: "${schedule.name}", ${describeWhen(schedule.when)}.`);
    const next = nextTimes(schedule, 3).map(n => formatLocal(new Date(n)));
    if (next.length) say(`  next: ${next.join(", then ")}`);
    if (schedule.when.kind === "folder") say(`  what is there now does not count; at most ${schedule.when.daily} works in 24 hours`);
    say(`  it starts ${doing(schedule.action)}, in ${schedule.cwd}`);
    say(systemLine(system));
    process.exit(EXIT.OK);
  }

  case "edit": {
    const current = find(positional[1]);
    const spec = readSpec(now, current);
    let action = spec.action;
    const cwd = spec.cwd ? realpath(spec.cwd) : current.cwd;
    if (action) {
      try { action = checkAction(action); } catch (e) { fail((e as Error).message, EXIT.INVALID_ARGS); }
      action = await checkRunnable(action, cwd);
    }
    let schedule: Schedule;
    try {
      schedule = updateSchedule(db, current.id, { name: spec.name, when: spec.when, action, cwd: spec.cwd ? cwd : undefined, now });
    } catch (e) {
      fail((e as Error).message, EXIT.INVALID_ARGS);
    }
    const system = syncSystem();
    if (json) console.log(JSON.stringify({ ok: true, schedule: view(schedule), next: nextTimes(schedule, 5), system }));
    else { say("Changed:"); describe(schedule); }
    process.exit(EXIT.OK);
  }

  case "pause":
  case "resume": {
    const schedule = setEnabled(db, find(positional[1]).id, cmd === "resume", now);
    const system = syncSystem();
    if (json) console.log(JSON.stringify({ ok: true, schedule: view(schedule), next: nextTimes(schedule, 5), system }));
    else { say(cmd === "pause" ? "Paused:" : "Resumed:"); describe(schedule); }
    process.exit(EXIT.OK);
  }

  case "remove": {
    const schedule = find(positional[1]);
    removeSchedule(db, schedule.id);
    fs.rmSync(scheduleFolder(schedule.id), { recursive: true, force: true });
    const system = syncSystem();
    if (json) console.log(JSON.stringify({ ok: true, removed: schedule.id, system }));
    else say(`Removed ${schedule.id} ("${schedule.name}"). Work it already started goes on.`);
    process.exit(EXIT.OK);
  }

  case "run": {
    const schedule = find(positional[1]);
    const fire = fireSchedule(db, schedule, { due: null, now });
    if (json) console.log(JSON.stringify({ ok: fire.outcome === "started", fire }));
    else if (fire.outcome === "started") say(`Started "${schedule.name}" now, as job ${fire.job_id}. Follow it: nrv job events ${fire.job_id} --follow`);
    else console.error(`✗ nrv schedule: "${schedule.name}" did not start: ${fire.detail}`);
    process.exit(fire.outcome === "started" ? EXIT.OK : EXIT.FAILURES);
  }

  case "tick": {
    // The timer's log is appended to forever: it keeps its last part.
    const log = tickCommand().log;
    try { if (fs.statSync(log).size > 1_000_000) fs.writeFileSync(log, fs.readFileSync(log, "utf8").slice(-200_000)); } catch { /* no log yet */ }
    const fired = tick(db, { now });
    if (json) console.log(JSON.stringify({ ok: true, fired: fired.map(({ schedule, fire }) => ({ ...fire, name: schedule.name })) }));
    else {
      for (const { schedule, fire } of fired) {
        const what = fire.outcome === "started" ? `started job ${fire.job_id}` : `${fire.outcome}: ${fire.detail}`;
        console.log(`${now.toISOString()} ${schedule.id} "${schedule.name}": ${what}`);
      }
    }
    // A one-time schedule that ran leaves nothing to come: the timer goes when nothing is left.
    if (fired.length && !anyActive(db)) syncSystem();
    process.exit(EXIT.OK);
  }

  case "show": {
    const schedule = find(positional[1]);
    const fires = listFires(db, schedule.id, 20).map(fire => {
      const job = fire.job_id ? getJob(db, fire.job_id) : null;
      return { ...fire, job: job ? { status: job.status, state: job.state, ended_at: job.ended_at } : null };
    });
    if (json) {
      console.log(JSON.stringify({ ok: true, schedule: view(schedule), next: nextTimes(schedule, 5), fires }));
      process.exit(EXIT.OK);
    }
    describe(schedule);
    const next = nextTimes(schedule, 5).map(n => formatLocal(new Date(n)));
    if (next.length) say(`  coming: ${next.join(", ")}`);
    if (schedule.action.kind === "dispatch") say(`  brief: ${schedule.action.brief.split("\n")[0]}`);
    else say(`  task: ${schedule.action.task.split("\n")[0]}`);
    if (fires.length) say("  what it started:");
    for (const fire of fires) {
      const late = fire.due_at && new Date(fire.fired_at).getTime() - new Date(fire.due_at).getTime() > 5 * 60_000 ? ` (due ${formatLocal(new Date(fire.due_at))})` : "";
      const result = fire.outcome === "started" ? `job ${fire.job_id}${fire.job ? `, ${fire.job.status === "finished" ? (fire.job.state ?? "finished") : fire.job.status}` : ""}` : `${fire.outcome}: ${fire.detail}`;
      say(`    ${formatLocal(new Date(fire.fired_at))}${late}  ${result}`);
      if (fire.files) say(`      ${fire.files.count === 1 ? "file" : `${fire.files.count} files`}: ${fire.files.names.slice(0, 5).join(", ")}${fire.files.count > 5 ? ", …" : ""}`);
    }
    process.exit(EXIT.OK);
  }

  case "list": {
    const inside = text("project") ? realpath(text("project")!) : null;
    const schedules = listSchedules(db).filter(s => !inside || realpath(s.cwd) === inside);
    const system = systemStatus();
    if (json) {
      console.log(JSON.stringify({ ok: true, schedules: schedules.map(view), system }));
      process.exit(EXIT.OK);
    }
    if (!schedules.length) say("No schedules. Add one: nrv schedule add --every 1d --squad <slug> --brief \"<what to do>\"");
    for (const schedule of schedules) describe(schedule);
    if (schedules.some(s => s.status === "active")) say(`\n${systemLine(system)}`);
    process.exit(EXIT.OK);
  }

  case "system": {
    const sub = positional[1] ?? "status";
    if (!["status", "install", "remove"].includes(sub)) fail("system takes status, install or remove", EXIT.INVALID_ARGS);
    let status: SystemStatus & { error?: string };
    try {
      status = sub === "install" ? installSystem(tickCommand()) : sub === "remove" ? removeSystem() : systemStatus();
    } catch (e) {
      fail((e as Error).message);
    }
    if (json) console.log(JSON.stringify({ ok: true, system: status }));
    else say(`${status.kind}: ${status.installed ? "installed" : "not installed"}${status.where ? ` (${status.where})` : ""}${status.note ? `. ${status.note}` : ""}`);
    process.exit(EXIT.OK);
  }

  default:
    fail(`unknown subcommand "${cmd}"\n${USAGE}`, EXIT.INVALID_ARGS);
}

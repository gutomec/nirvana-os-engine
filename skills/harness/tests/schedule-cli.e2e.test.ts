// schedule-cli.e2e.test.ts — 0.19.12: `nrv schedule` starts real work.
//
// A scheduled dispatch and a scheduled bot call start as `nrv dispatch
// --detach` and `nrv bot ask --detach` do, and end as ordinary jobs whose rows
// name the schedule. The squad's worker and the bot's runtime are a fake
// `claude` on PATH; the job store, the ledger and the library are in a temp
// folder, and the computer's timer is off, so the test moves a schedule's time
// itself and calls the tick the timer would.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { openJobStore } from "../../_shared/lib/job-store.ts";
import { getSchedule, prepareSchedules } from "../../_shared/lib/schedule-store.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
/** The schedules count in local time: the commands run in this zone, and the test reads hours in it. */
const ZONE = "America/Sao_Paulo";
const hourIn = (iso: string) => Number(new Date(iso).toLocaleString("en-US", { timeZone: ZONE, hour: "2-digit", hourCycle: "h23" }));
const SCHEDULE = path.join(SKILLS, "harness", "scripts", "schedule.ts");
const JOB = path.join(SKILLS, "harness", "scripts", "job.ts");
const BOT = path.join(SKILLS, "harness", "scripts", "bot.ts");

const PASSING_HTML = [
  "<!doctype html><html><head><title>Month close</title></head><body><main>",
  "<h1>Month close</h1><p>This local fixture contains enough structured content for deterministic validation.</p>",
  "<p>The manifest, quality gate and publication stages all run without network access or an external runtime.</p>",
  "</main></body></html>",
].join("");

// A squad's worker delivers a page in its workspace; a bot's turn answers.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const args = Bun.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
await Bun.stdin.text();
if (process.env.FAKE_ARGV) fs.writeFileSync(process.env.FAKE_ARGV, JSON.stringify(args), "utf8");
const ms = Number(process.env.FAKE_SLEEP_MS || "0");
if (ms) await new Promise((r) => setTimeout(r, ms));
if (process.env.NIRVANA_RUN_WORKSPACE) {
  const out = path.join(process.env.NIRVANA_RUN_WORKSPACE, "deliverables");
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "close.html"), ${JSON.stringify(PASSING_HTML)}, "utf8");
}
const session = args.includes("--resume") ? at("--resume") : args.includes("--session-id") ? at("--session-id") : "sess-fake";
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Done: the news of the day, in five lines.", session_id: session, total_cost_usd: 0.02 }));
`;

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

function fixture() {
  const root = makeTempRoot("nrv-schedule-"); roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const project = path.join(root, "project");
  for (const d of [home, project]) fs.mkdirSync(d, { recursive: true });
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  const squadDir = path.join(home, "squads", "ledger");
  fs.mkdirSync(path.join(squadDir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(squadDir, "agents", "closer.md"), "# closer\n", "utf8");
  fs.writeFileSync(path.join(squadDir, "squad.yaml"), [
    "name: ledger", "version: 1.0.0", 'protocol: "5.0"', "description: Closes the month and states its total.",
    "experimental_domains: true", "components:", "  agents: [closer.md]", "  tasks: []", "  workflows: []", "capabilities:",
    "  - id: finance.close.execute", "    description: Close the month and state the total.", "    domains: [finance]", "    produces: [report]",
    '    examples: ["close the month"]', "    invoke:", "      type: agent", "      ref: closer", "",
  ].join("\n"), "utf8");
  const jobs = path.join(root, "jobs.sqlite");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR|BOTS_DIR)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), NIRVANA_SKILLS_DIR: SKILLS,
    BOTS_DIR: path.join(home, "bots"), NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
    HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_JOB_DB: jobs, NIRVANA_SCHEDULE_SYSTEM: "off", TZ: ZONE,
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false", NIRVANA_NOTIFY_ON_FINISH: "off",
    NIRVANA_ORCA_BOTS_DIR: path.join(root, "orca-bots"), NIRVANA_OPENBOT_DIR: path.join(root, "OpenBot"), NIRVANA_OPENBOT_DB: path.join(root, "openbot.db"),
    NIRVANA_HERMES_HOME: path.join(root, "hermes"), NIRVANA_HERMES_BIN: path.join(root, "no-hermes"), NRV_HOST_ANCESTRY: "0",
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  return { root, project, env, jobs };
}

type Fx = ReturnType<typeof fixture>;
const run = (fx: Fx, script: string, args: string[], extra: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [script, ...args], { cwd: fx.project, encoding: "utf8", env: { ...fx.env, ...extra }, timeout: 170_000 });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
};
const schedule = (fx: Fx, args: string[], extra: Record<string, string> = {}) => run(fx, SCHEDULE, args, extra);
const json = (r: { code: number; out: string; err: string }) => {
  expect(r.code, r.out + r.err).toBe(0);
  return JSON.parse(r.out);
};
const waitFor = (fx: Fx, job: string) => json(run(fx, JOB, ["wait", job, "--timeout", "150", "--json"])).job;

/** A schedule's next moment, read with the store closed again: Windows does not delete a database a test left open. */
function nextAt(fx: Fx, id: string): string | null {
  const db = prepareSchedules(openJobStore(fx.jobs));
  try { return getSchedule(db, id)!.next_at; } finally { db.close(); }
}

/** The time passes: the schedule's next moment is now behind us. */
function comeDue(fx: Fx, id: string): string {
  const db = prepareSchedules(openJobStore(fx.jobs));
  const past = new Date(Date.now() - 60_000).toISOString();
  db.query("UPDATE schedules SET next_at = ? WHERE id = ?").run(past, id);
  db.close();
  return past;
}

describe("nrv schedule", () => {
  test("a scheduled dispatch starts when it comes due, as a job that names its schedule, and never twice at once", () => {
    const fx = fixture();
    const added = json(schedule(fx, ["add", "--cron", "0 9 * * *", "--squad", "ledger", "--brief", "Close the studio's November books.", "--runtime", "claude-code", "--json"]));
    const id = added.schedule.id as string;
    expect(id).toMatch(/^sch-\d{8}-\d{6}-[0-9a-f]{6}$/);
    expect(added.schedule).toMatchObject({ name: "Close the studio's November books.", status: "active", description: "every day at 09:00", cwd: fx.project });
    expect(added.next).toHaveLength(5);
    expect(added.system).toMatchObject({ kind: "off", installed: false });
    expect(json(schedule(fx, ["list", "--json"])).schedules.map((s: { id: string }) => s.id)).toEqual([id]);

    // Nothing is due yet.
    expect(json(schedule(fx, ["tick", "--json"])).fired).toEqual([]);
    const due = comeDue(fx, id);
    const fired = json(schedule(fx, ["tick", "--json"])).fired;
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ schedule_id: id, outcome: "started", due_at: due });
    const job = waitFor(fx, fired[0].job_id);
    expect(job).toMatchObject({ status: "finished", state: "delivered", schedule_id: id, cwd: fx.project });
    expect(job.command).toContain("--squad=ledger");
    expect(job.command).toContain("--runtime=claude-code");
    const next = nextAt(fx, id)!;
    expect(new Date(next).getTime()).toBeGreaterThan(Date.now());
    expect(hourIn(next)).toBe(9);
    expect(json(schedule(fx, ["tick", "--json"])).fired).toEqual([]);

    const shown = json(schedule(fx, ["show", id, "--json"]));
    expect(shown.fires[0]).toMatchObject({ outcome: "started", job_id: job.id, job: { status: "finished", state: "delivered" } });

    // Out of turn: it starts now and keeps its next moment; again while it runs, it does not start.
    const now1 = json(schedule(fx, ["run", id, "--json"], { FAKE_SLEEP_MS: "6000" }));
    expect(now1.fire).toMatchObject({ outcome: "started", due_at: null });
    const again = schedule(fx, ["run", id]);
    expect(again.code).toBe(1);
    expect(again.err).toContain(`the last one, job ${now1.fire.job_id}, was still running`);
    expect(nextAt(fx, id)).toBe(next);
    expect(waitFor(fx, now1.fire.job_id)).toMatchObject({ state: "delivered", schedule_id: id });

    expect(json(schedule(fx, ["pause", id, "--json"])).schedule.status).toBe("paused");
    comeDue(fx, id);
    expect(json(schedule(fx, ["tick", "--json"])).fired).toEqual([]);
    const resumed = json(schedule(fx, ["resume", id, "--json"])).schedule;
    expect(resumed.status).toBe("active");
    expect(new Date(resumed.next_at).getTime()).toBeGreaterThan(Date.now());
    expect(schedule(fx, ["list"]).out).toContain("every day at 09:00 · next ");

    expect(json(schedule(fx, ["remove", id, "--json"])).removed).toBe(id);
    expect(json(schedule(fx, ["list", "--json"])).schedules).toEqual([]);
  }, 240_000);

  test("a file that arrives in a folder starts the work, with its path in the brief", () => {
    const fx = fixture();
    const inbox = path.join(fx.root, "contracts in");
    fs.mkdirSync(inbox);
    fs.writeFileSync(path.join(inbox, "old.pdf"), "was here");
    const refused = schedule(fx, ["add", "--folder", fx.project, "--squad", "ledger", "--brief", "Read the contract."]);
    expect(refused.code).toBe(4);
    expect(refused.err).toContain("where the work writes its own files");
    const dry = json(schedule(fx, ["add", "--folder", inbox, "--files", "pdf", "--squad", "ledger", "--brief", "Read the contract.", "--dry-run", "--json"]));
    expect(dry).toMatchObject({ next: [], when: { kind: "folder", files: "*.pdf", daily: 20 } });
    const added = json(schedule(fx, ["add", "--folder", inbox, "--files", "pdf", "--daily", "5", "--squad", "ledger", "--brief", "Read the contract.", "--runtime", "claude-code", "--safe", "--json"]));
    const id = added.schedule.id as string;
    expect(added.schedule).toMatchObject({ status: "active", next_at: null, look: { waiting: 0, error: null } });
    fs.writeFileSync(path.join(inbox, "new lease.pdf"), "the lease");
    expect(json(schedule(fx, ["tick", "--json"])).fired).toEqual([]);
    expect(schedule(fx, ["list"]).out).toContain("1 waiting");
    // The time passes: the file has kept its size since it was first seen.
    const db = prepareSchedules(openJobStore(fx.jobs));
    db.query("UPDATE schedule_files SET seen_at = seen_at - 60000 WHERE state = 'waiting'").run();
    db.close();
    const argv = path.join(fx.root, "argv.json");
    const fired = json(schedule(fx, ["tick", "--json"], { FAKE_ARGV: argv })).fired;
    expect(fired).toMatchObject([{ schedule_id: id, outcome: "started", files: { count: 1, names: ["new lease.pdf"] } }]);
    expect(waitFor(fx, fired[0].job_id)).toMatchObject({ status: "finished", state: "delivered", schedule_id: id });
    // Restricted, the worker is granted the folder the file is in.
    const args = JSON.parse(fs.readFileSync(argv, "utf8")) as string[];
    expect(args.filter((_, i) => args[i - 1] === "--add-dir")).toContain(fs.realpathSync(inbox));
    const brief = fs.readFileSync(path.join(path.dirname(fx.jobs), "schedules", id, "brief.md"), "utf8");
    expect(brief).toStartWith("Read the contract.\n");
    expect(brief).toContain(JSON.stringify(path.join(fs.realpathSync(inbox), "new lease.pdf")));
    expect(brief).not.toContain("old.pdf");
    expect(json(schedule(fx, ["tick", "--json"])).fired).toEqual([]);
    expect(schedule(fx, ["show", id]).out).toContain("file: new lease.pdf");
    expect(json(schedule(fx, ["edit", id, "--daily", "2", "--json"])).schedule.when).toMatchObject({ kind: "folder", files: "*.pdf", daily: 2 });
  }, 120_000);

  test("a scheduled bot call is a job of the bot, and the app's JSON keeps free text off the command line", () => {
    const fx = fixture();
    const bot = json(run(fx, BOT, ["create", "News reader", "--runtime", "claude-code", "--json"])).bot;
    const spec = { name: "Today's \"news\"", when: { kind: "every", every: { count: 1, unit: "days" }, from: new Date(Date.now() + 3_600_000).toISOString() }, action: { kind: "bot", bot: bot.id, task: "Summarize today's news;\nin five lines, with 'quotes'." }, cwd: fx.project };
    const added = json(schedule(fx, ["add", "--json"], { NIRVANA_SCHEDULE_SPEC: JSON.stringify(spec) }));
    expect(added.schedule).toMatchObject({ name: 'Today\'s "news"', action: { kind: "bot", bot: bot.id, task: spec.action.task } });
    const started = json(schedule(fx, ["run", added.schedule.id, "--json"])).fire;
    const job = waitFor(fx, started.job_id);
    expect(job).toMatchObject({ status: "finished", schedule_id: added.schedule.id });
    expect(job.command.slice(0, 4)).toEqual(["bot", "ask", bot.id, spec.action.task]);
  }, 120_000);

  test("what cannot run is refused before it is kept, and a dry run keeps nothing", () => {
    const fx = fixture();
    const refused = (args: string[], words: string, extra: Record<string, string> = {}) => {
      const r = schedule(fx, args, extra);
      expect(r.code, r.out + r.err).toBe(4);
      expect(r.out + r.err).toContain(words);
    };
    refused(["add", "--every", "1d", "--squad", "nobody", "--brief", "Close the month of November."], 'squad "nobody" is not installed');
    refused(["add", "--every", "1d", "--squad", "ledger", "--brief", "Close the month of November.", "--runtime", "typewriter"], 'unknown runtime "typewriter"');
    refused(["add", "--at", "2020-01-01 09:00", "--auto", "--brief", "Close the month of November."], "has already passed");
    refused(["add", "--auto", "--brief", "Close the month of November."], "say when");
    refused(["add", "--every", "1d", "--squad", "ledger", "--bot", "ana", "--task", "x"], "one target");
    refused(["add", "--every", "3m", "--auto", "--brief", "Close the month of November."], "shortest period is 5 minutes");
    refused(["add", "--every", "1d", "--bot", "nobody-here", "--task", "Read the news."], 'there is no bot "nobody-here"');
    refused(["add", "--json"], "NIRVANA_SCHEDULE_SPEC", { NIRVANA_SCHEDULE_SPEC: "{not json" });

    const dry = json(schedule(fx, ["add", "--cron", "30 8 * * 1-5", "--squad", "ledger", "--brief", "Close the day for the studio.", "--runtime", "claude-code", "--dry-run", "--json"]));
    expect(dry).toMatchObject({ dry_run: true, description: "on weekdays at 08:30", action: { runtime: "claude-code" } });
    expect(dry.next).toHaveLength(5);
    expect(json(schedule(fx, ["list", "--json"])).schedules).toEqual([]);

    const kept = json(schedule(fx, ["add", "--every", "2h", "--auto", "--brief", "Read the inbox and sort it.", "--json"])).schedule;
    const r = schedule(fx, ["edit", kept.id, "--cron", "* * * * *"]);
    expect(r.code).toBe(4);
    expect(r.err).toContain("more often than every 5 minutes");
    const edited = json(schedule(fx, ["edit", kept.id, "--brief", "Read the inbox and sort it by sender.", "--json"])).schedule;
    expect(edited.action).toMatchObject({ kind: "dispatch", target: { kind: "auto" }, brief: "Read the inbox and sort it by sender." });
    expect(edited.when).toEqual(kept.when);
    const system = json(schedule(fx, ["system", "--json"])).system;
    expect(system).toMatchObject({ kind: "off", installed: false });
  }, 120_000);
});

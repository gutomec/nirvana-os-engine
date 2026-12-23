// team-jobs.test.ts — 0.18.10: dispatches as jobs, the delivery notice of a
// team, and Orca as an assisted team host.
//
// Every host is a fixture: an Orca bots folder written here, a stand-in
// `hermes` and a stand-in `orca` that record their calls, a local stand-in for
// OpenBot's Local scripts API, and a temp job store. The real Hermes, OpenBot
// and Orca are never touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  cancelJob, cancelJobsOfPids, createJob, finishJob, getJob, JOB_CANCELLED_EXIT, JOB_STILL_RUNNING_EXIT, JOB_WAIT_MAX_S, jobOutcome, jobStoreFile, listJobs,
  noteJob, openJobStore, refreshJob, stateFromExit, waitJob,
} from "../lib/job-store.ts";
import { compileMember, loadTeam, sharedRules, teamFileOf, type TeamLibrary } from "../lib/team.ts";
import { deliveryFiles } from "../lib/team-cost.ts";
import { askHermesBot, hermesResumesOneShot } from "../lib/hermes-bots.ts";
import { fitField, ORCA_OFFER_LIMITS, orcaOffer, orcaTeamStatus, shellArg, syncOrcaTeam } from "../lib/orca-team.ts";
import { openPart, workFolder, writeJson } from "../../harness/lib/work-record.ts";
import { writeFakeCli } from "../../harness/tests/helpers/fake-cli.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const TEAM_CLI = path.join(SKILLS, "harness", "scripts", "team.ts");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-team-jobs-")));
const bin = path.join(root, "bin");
const bots = path.join(root, "orca-bots");
const hermesHome = path.join(root, "hermes");
const calls = path.join(root, "calls.jsonl");
const automation = path.join(root, "openbot-automation");
const fakeHermes = path.join(bin, process.platform === "win32" ? "hermes.cmd" : "hermes");
const ENV: Record<string, string | undefined> = {
  NIRVANA_ORCA_BOTS_DIR: bots, NIRVANA_HERMES_HOME: hermesHome, NIRVANA_HERMES_BIN: fakeHermes, HERMES_HOME: undefined, HERMES_SESSION_PROFILE: undefined,
  NIRVANA_HOME: path.join(root, "home"), NIRVANA_OPENBOT_AUTOMATION_DIR: automation, NIRVANA_OPENBOT_DIR: path.join(root, "OpenBot"),
  NIRVANA_OPENBOT_DB: path.join(root, "openbot.db"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"), FAKE_CALLS: calls,
};
const saved: Record<string, string | undefined> = {};

// The stand-in `hermes`: records argv and stdin. `--version` answers
// FAKE_HERMES_VERSION; a one-shot writes its usage report, then sleeps.
const HERMES = String.raw`
import * as fs from "node:fs";
const a = Bun.argv.slice(2);
const stdin = a[0] === "send" ? await Bun.stdin.text() : "";
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ bin: "hermes", argv: a, stdin }) + "\n");
if (a[0] === "--version") { console.log("Hermes Agent v" + (process.env.FAKE_HERMES_VERSION || "0.20.5") + " (2026.8.19)"); process.exit(0); }
if (a[0] === "--help") { console.log("usage: hermes [-z PROMPT] [--usage-file PATH]"); process.exit(0); }
if (a[0] === "send") process.exit(0);
const at = a.indexOf("--usage-file");
if (at > 0) fs.writeFileSync(a[at + 1], JSON.stringify({ estimated_cost_usd: 0.01, cost_status: "estimated", session_id: "sess-42" }));
if (a.includes("-z")) await new Promise((r) => setTimeout(r, 30000));
process.exit(0);
`;
const ORCA = String.raw`
import * as fs from "node:fs";
fs.appendFileSync(process.env.FAKE_CALLS, JSON.stringify({ bin: "orca", argv: Bun.argv.slice(2) }) + "\n");
process.exit(0);
`;

let server: ReturnType<typeof Bun.serve>;
const routineRuns: Array<{ path: string; body: any }> = [];

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const d of [bots, hermesHome, automation]) fs.mkdirSync(d, { recursive: true });
  writeFakeCli(bin, "hermes", HERMES);
  writeFakeCli(bin, "orca", ORCA);
  server = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (req.headers.get("authorization") !== "Bearer secret") return Response.json({ error: "bad token" }, { status: 401 });
      if (url.pathname === "/v1/agents") return Response.json([{ id: "agent-boss", name: "Crew Director" }]);
      if (/^\/v1\/agents\/[^/]+\/routines\/[^/]+\/run$/.test(url.pathname) && req.method === "POST") {
        routineRuns.push({ path: url.pathname, body: await req.json() });
        return Response.json({ runId: "r1" });
      }
      return Response.json({ error: "no route" }, { status: 404 });
    },
  });
  fs.writeFileSync(path.join(automation, "url"), `http://127.0.0.1:${server.port}\n`);
  fs.writeFileSync(path.join(automation, "token"), "secret\n");
});
afterAll(() => {
  server.stop(true);
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(root, { recursive: true, force: true });
});

const callLog = (): Array<{ bin: string; argv: string[]; stdin?: string }> =>
  (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const lib: TeamLibrary = { employeeFile: () => null, cloneDir: () => null };

function team(slug: string, extra = "") {
  const dir = path.join(root, "teams", slug);
  fs.mkdirSync(path.dirname(teamFileOf(dir)), { recursive: true });
  fs.writeFileSync(teamFileOf(dir), `
team: ${slug}
display_name: "Crew"
output_root: ${JSON.stringify(path.join(root, "out", slug))}
orchestrator: director
members:
  - id: director
    name: "Crew Director"
    tier: lead
    expert: { role: "Runs the project from the request to the delivery", delivers: "The brief and the delivery", done_when: "Every part exists and is listed" }
  - id: writer
    name: "Crew Writer"
    reports_to: director
    expert: { role: "Writes the copy", delivers: "${"The copy, every line concrete and sourced. ".repeat(20).trim()}", done_when: "Every line is concrete" }
${extra}`);
  const { spec, problems } = loadTeam(teamFileOf(dir), lib);
  expect(problems).toEqual([]);
  return { spec: spec!, dir };
}

async function teamCli(args: string[], cwd: string = root) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  env.PATH = `${bin}${path.delimiter}${process.env.PATH ?? ""}`;
  const proc = Bun.spawn([process.execPath, TEAM_CLI, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, status] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, status };
}

// ── 1. The job store ─────────────────────────────────────────────────

describe("the job store", () => {
  test("a job runs, learns its project, ends with the dispatch's exit code and state", () => {
    const db = openJobStore(path.join(root, "unit-jobs.sqlite"));
    const job = createJob(db, { command: ["dispatch", "--squad=s:c", "x", "--exec"], cwd: root, pid: process.pid });
    expect(job.status).toBe("running");
    expect(jobOutcome(job).code).toBe(JOB_STILL_RUNNING_EXIT);
    noteJob(db, job.id, { project: "p-1", outputs_dir: "/tmp/out" });
    const ended = finishJob(db, job.id, { exit_code: 2, cost_usd: 0.5 })!;
    expect(ended).toMatchObject({ status: "finished", exit_code: 2, state: "withheld", project: "p-1", outputs_dir: "/tmp/out", cost_usd: 0.5 });
    expect(jobOutcome(ended).code).toBe(2);
    // An end is recorded once: a later finish does not overwrite it.
    expect(finishJob(db, job.id, { exit_code: 0 })!.exit_code).toBe(2);
    expect(stateFromExit(76)).toBe("stalled");
    db.close();
  });

  test("a detached child adopts its parent's row; a gone process is lost; cancel marks first, then kills", () => {
    const db = openJobStore(path.join(root, "unit-jobs.sqlite"));
    const parent = createJob(db, { command: ["dispatch"], cwd: root, detached: true });
    expect(createJob(db, { id: parent.id, command: ["other"], cwd: "/", pid: 4242 })).toMatchObject({ id: parent.id, pid: 4242, detached: true, command: ["dispatch"] });
    expect(refreshJob(db, getJob(db, parent.id)!, () => false).status).toBe("lost");
    const live = createJob(db, { command: ["dispatch"], cwd: root, pid: 777 });
    const killed: number[] = [];
    const r = cancelJob(db, live.id, (pid) => killed.push(pid));
    expect(r.cancelled).toBe(true);
    expect(killed).toEqual([777]);
    expect(jobOutcome(r.job!).code).toBe(JOB_CANCELLED_EXIT);
    expect(cancelJob(db, live.id, () => { throw new Error("not again"); }).cancelled).toBe(false);
    expect(listJobs(db, { status: "cancelled" }).map((j) => j.id)).toContain(live.id);
    db.close();
  });

  test("the jobs that ran inside a stopped job's processes are cancelled with it; a finished one and one outside are left as they are", () => {
    const db = openJobStore(path.join(root, "unit-jobs-inside.sqlite"));
    const inside = createJob(db, { command: ["dispatch"], cwd: root, pid: 5001 });
    const done = createJob(db, { command: ["dispatch"], cwd: root, pid: 5002 });
    finishJob(db, done.id, { exit_code: 0, state: "delivered" });
    const outside = createJob(db, { command: ["dispatch"], cwd: root, pid: 5003 });
    expect(cancelJobsOfPids(db, [5001, 5002, 1, -4]).map((job) => job.id)).toEqual([inside.id]);
    expect(getJob(db, inside.id)).toMatchObject({ status: "cancelled", state: "cancelled", exit_code: JOB_CANCELLED_EXIT });
    expect(getJob(db, done.id)).toMatchObject({ status: "finished", state: "delivered" });
    expect(getJob(db, outside.id)!.status).toBe("running");
    expect(cancelJobsOfPids(db, [])).toEqual([]);
    db.close();
  });

  test("wait returns at its timeout while the job runs, and at once when it ends", async () => {
    const db = openJobStore(path.join(root, "unit-jobs.sqlite"));
    const job = createJob(db, { command: ["dispatch"], cwd: root, pid: process.pid });
    const t0 = Date.now();
    const a = await waitJob(db, job.id, 300, { pollMs: 50 });
    expect(a.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(2000);
    setTimeout(() => finishJob(db, job.id, { exit_code: 0 }), 100);
    const b = await waitJob(db, job.id, 5000, { pollMs: 50 });
    expect(b).toMatchObject({ timedOut: false, job: { status: "finished", state: "delivered" } });
    expect((await waitJob(db, "job-00000000-000000-000000", 100)).job).toBeNull();
    db.close();
  });

  test("the store lives under ~/.nirvana/state unless moved, and a test never reaches it", () => {
    expect(jobStoreFile({ NIRVANA_JOB_DB: "/x/j.sqlite" })).toBe("/x/j.sqlite");
    expect(jobStoreFile({ NODE_ENV: "test" })).toBe(path.join(os.tmpdir(), "nrv-test-jobs.sqlite"));
    expect(jobStoreFile({ NIRVANA_HOME: "/h" } as NodeJS.ProcessEnv).endsWith(path.join(".nirvana", "state", "jobs.sqlite"))).toBe(true);
    expect(JOB_WAIT_MAX_S).toBeLessThan(600);
  });
});

// ── 2. What members are told ─────────────────────────────────────────

describe("the team instructions", () => {
  test("members on Hermes, OpenBot and Orca start a squad part with --detach and wait with nrv job wait", () => {
    const { spec } = team("rules");
    for (const host of ["hermes", "openbot", "orca"] as const) {
      const text = sharedRules(spec, host).join("\n");
      expect(text, host).toContain("--detach");
      expect(text, host).toContain("nrv job wait <job id>");
      expect(text, host).toContain(`exit ${JOB_STILL_RUNNING_EXIT}`);
    }
    expect(sharedRules(spec, "claude-code").join("\n")).not.toContain("--detach");
  });

  test("the orchestrator's last step is nrv team finish", () => {
    const { spec } = team("rules");
    const boss = compileMember(spec, spec.members[0], { host: "hermes", lib });
    expect(boss).toContain("8. **Finish.**");
    expect(boss).toContain("nrv team finish --team rules <project folder>");
    expect(compileMember(spec, spec.members[1], { host: "hermes", lib })).not.toContain("nrv team finish");
  });
});

// ── 3. A Hermes one-shot that ran out of time ────────────────────────

describe("askHermesBot on a turn stopped at its limit", () => {
  const bot = () => {
    const dir = path.join(hermesHome, "profiles", "crew-helper");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "profile.yaml"), "ui_meta:\n  hermes-bots:\n    title: Helper\n    description: helps\n");
  };

  test("Hermes 0.21.2 and newer: the command that resumes the session", async () => {
    bot();
    process.env.FAKE_HERMES_VERSION = "0.21.2";
    const r = await askHermesBot("crew-helper", "Do it.", { outDir: path.join(root, "ask"), timeoutMs: 1500 });
    expect(r.state).toBe("timed-out");
    expect(r.resume).toContain("hermes -p crew-helper");
    expect(r.resume).toContain("--resume sess-42 -z");
    delete process.env.FAKE_HERMES_VERSION;
  }, 20_000);

  test("an older Hermes: no resume, and the reason names the version", async () => {
    bot();
    process.env.FAKE_HERMES_VERSION = "0.20.5";
    const r = await askHermesBot("crew-helper", "Do it.", { outDir: path.join(root, "ask"), timeoutMs: 1500 });
    expect(r.state).toBe("timed-out");
    expect(r.resume).toBeNull();
    expect(r.reason).toContain("0.20.5");
    expect(r.reason).toContain("0.21.2");
    delete process.env.FAKE_HERMES_VERSION;
  }, 20_000);

  test("the version gate", () => {
    expect(hermesResumesOneShot([0, 21, 2])).toBe(true);
    expect(hermesResumesOneShot([0, 23, 5])).toBe(true);
    expect(hermesResumesOneShot([1, 0, 0])).toBe(true);
    expect(hermesResumesOneShot([0, 21, 1])).toBe(false);
    expect(hermesResumesOneShot([0, 20, 9])).toBe(false);
    expect(hermesResumesOneShot(null)).toBe(false);
  });
});

// ── 4. nrv team finish ───────────────────────────────────────────────

describe("nrv team finish", () => {
  test("the files delivery.md names, and what is not a file", () => {
    const folder = path.join(root, "proj");
    const files = deliveryFiles([
      "- Copy: `copy/landing.md`",
      "- Squad part: `finance/ledger/` (delivered, project `20261128-1530-ledger`)",
      "- Report: [report](report/final.html)",
      `- Absolute: ${path.join(root, "abs.txt")}`,
      "- Change it with `nrv revise <project id> \"<change>\"`",
      "- See https://example.com/x.html",
    ].join("\n"), folder);
    expect(files).toEqual([
      path.join(root, "abs.txt"), path.join(folder, "copy", "landing.md"), path.join(folder, "finance", "ledger"), path.join(folder, "report", "final.html"),
    ].sort());
  });

  test("refuses without delivery.md, and names each missing file; sends nothing", async () => {
    const { spec } = team("finish-crew", "notify:\n  hermes: telegram\n");
    const folder = path.join(spec.output_root, "p1");
    fs.mkdirSync(folder, { recursive: true });
    fs.rmSync(calls, { force: true });
    const none = await teamCli(["finish", folder, "--dir", path.join(root, "teams", "finish-crew")]);
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("delivery.md does not exist");
    fs.writeFileSync(path.join(folder, "delivery.md"), "# Delivery\n- `copy/landing.md`\n- `copy/missing.md`\n");
    fs.mkdirSync(path.join(folder, "copy"), { recursive: true });
    fs.writeFileSync(path.join(folder, "copy", "landing.md"), "copy\n");
    const missing = await teamCli(["finish", folder, "--dir", path.join(root, "teams", "finish-crew")]);
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(`missing: ${path.join(folder, "copy", "missing.md")}`);
    expect(missing.stderr).not.toContain("landing.md");
    expect(callLog().filter((c) => c.argv[0] === "send")).toEqual([]);
    expect(fs.existsSync(path.join(folder, "_COST.json"))).toBe(false);
  });

  test("the parts its squads delivered are judged together before it is delivered", async () => {
    const { spec, dir } = team("finish-judged");
    const folder = path.join(spec.output_root, "20261218-brand");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "copy.md"), "copy\n");
    fs.writeFileSync(path.join(folder, "delivery.md"), "# Delivery\n- `copy.md`\n");
    const project = path.join(root, "judged-project");
    fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "name: judged\n");
    const judgment = workFolder("20261218-brand", project);
    const finish = () => teamCli(["finish", folder, "--dir", dir], project);
    openPart(judgment, { project: "p", run_id: null, outputs_root: folder, project_root: folder, workers: [{ kind: "squad", slug: "copy", dir: folder, session_file: null }], brief: "Write the copy." });
    const early = await finish();
    expect(early.status).toBe(1);
    expect(early.stderr).toContain(`nrv work judge 20261218-brand --request-file ${path.join(folder, "brief.md")}`);
    writeJson(path.join(judgment, "work.json"), { last: { state: "delivered", gate: "pass", at: new Date().toISOString() } });
    const r = await finish();
    expect(r.status, r.stdout + r.stderr).toBe(0);
  });

  test("a complete delivery: cost written, desktop notice, hermes send and the OpenBot routine", async () => {
    const { spec, dir } = team("finish-ok", "notify:\n  hermes: telegram:-100123\n  openbot: { routine: rt-1 }\n");
    const folder = path.join(spec.output_root, "p1");
    fs.mkdirSync(path.join(folder, "copy"), { recursive: true });
    fs.writeFileSync(path.join(folder, "copy", "landing.md"), "copy\n");
    fs.writeFileSync(path.join(folder, "delivery.md"), "# Delivery\n- `copy/landing.md`\n");
    fs.rmSync(calls, { force: true });
    routineRuns.length = 0;
    const r = await teamCli(["finish", "--dir", dir]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("delivery.md and its 1 file(s) are there");
    expect(r.stdout).toContain("desktop: off");
    expect(fs.existsSync(path.join(folder, "_COST.json"))).toBe(true);
    const send = callLog().find((c) => c.argv[0] === "send")!;
    expect(send.argv).toEqual(["send", "--to", "telegram:-100123", "--file", "-", "--quiet"]);
    expect(send.stdin).toContain(`Folder: ${folder}`);
    expect(r.stdout).toContain("✓ hermes send --to telegram:-100123: sent");
    expect(routineRuns).toHaveLength(1);
    expect(routineRuns[0].path).toBe("/v1/agents/agent-boss/routines/rt-1/run");
    expect(routineRuns[0].body.payload).toContain("Crew delivered a project.");
    expect(r.stdout).toContain("✓ OpenBot routine rt-1 of Crew Director: started");
  });

  test("with no channel in team.yaml, nothing is sent beyond the desktop notice", async () => {
    const { spec, dir } = team("finish-quiet");
    const folder = path.join(spec.output_root, "p1");
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, "brief.md"), "brief\n");
    fs.writeFileSync(path.join(folder, "delivery.md"), "Everything is in `brief.md`.\n");
    fs.rmSync(calls, { force: true });
    routineRuns.length = 0;
    const r = await teamCli(["finish", "--dir", dir]);
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(callLog()).toEqual([]);
    expect(routineRuns).toEqual([]);
    expect(r.stdout).toContain("names no other channel");
  });

  test("a notify block of the wrong shape is a problem of the team file", () => {
    const dir = path.join(root, "teams", "bad-notify");
    fs.mkdirSync(path.dirname(teamFileOf(dir)), { recursive: true });
    fs.writeFileSync(teamFileOf(dir), "team: bad\norchestrator: a\nmembers:\n  - id: a\n    expert: { role: r, delivers: d, done_when: w }\nnotify:\n  hermes: 'not a target!'\n  openbot: { agent: x }\n");
    const { problems } = loadTeam(teamFileOf(dir), lib);
    expect(problems.some((p) => p.startsWith("notify.hermes"))).toBe(true);
    expect(problems.some((p) => p.startsWith("notify.openbot"))).toBe(true);
  });
});

// ── 5. Orca as a team host ───────────────────────────────────────────

describe("Orca as an assisted team host", () => {
  const ORCA_FILES = { "AGENTS.md": "Orca writes this file.\n", "CLAUDE.md": "@AGENTS.md\n", "SOUL.md": "Seeded by Orca.\n" };
  const acceptCard = (slug: string, name: string) => {
    const dir = path.join(bots, slug);
    fs.mkdirSync(dir, { recursive: true });
    for (const [f, t] of Object.entries(ORCA_FILES)) fs.writeFileSync(path.join(dir, f), t);
    fs.writeFileSync(path.join(dir, "bot.json"), JSON.stringify({ id: `id-${slug}`, name, agent: "claude", members: [] }, null, 2));
    fs.writeFileSync(path.join(dir, "MEMORY.md"), "# Memory\n\nOne line per fact, newest first. Longer notes go in memory/<topic>.md.\n- 2026-11-22 An older fact.\n");
    return dir;
  };
  const snapshot = (dir: string) => Object.fromEntries(["AGENTS.md", "CLAUDE.md", "SOUL.md", "bot.json"].map((f) => [f, fs.readFileSync(path.join(dir, f), "utf8")]));

  test("a card fits Orca's limits and quotes for the bot's shell", () => {
    const { spec } = team("orca-unit");
    const o = orcaOffer(spec, spec.members[1], "darwin");
    const field = (flag: string) => o.argv[o.argv.indexOf(flag) + 1];
    expect(o.argv.slice(0, 4)).toEqual(["orca", "bot", "create", "--offer"]);
    expect(field("--name")).toBe("Crew Writer");
    expect(field("--purpose").length).toBeLessThanOrEqual(ORCA_OFFER_LIMITS.purpose);
    expect(field("--does").length).toBeLessThanOrEqual(ORCA_OFFER_LIMITS.does);
    expect(field("--does").endsWith("…")).toBe(true);
    expect(field("--reports")).toBe("Here, to Crew Director.");
    expect(o.command).toContain("--name 'Crew Writer'");
    expect(shellArg("it's $HOME", "darwin")).toBe(`'it'\\''s $HOME'`);
    expect(shellArg("it's $HOME", "win32")).toBe("'it''s $HOME'");
    expect(fitField("a ".repeat(300), 20).length).toBeLessThanOrEqual(20);
  });

  test("first sync: one card per missing member, nothing written, orca never called; second: notes; third: no change", async () => {
    const { spec, dir } = team("orca-crew");
    fs.rmSync(calls, { force: true });
    const first = await teamCli(["sync", "--host", "orca", "--dir", dir]);
    expect(first.status, first.stdout + first.stderr).toBe(0);
    expect(first.stdout).toContain("Orca: 0 of 2 member(s)");
    expect(first.stdout.match(/orca bot create --offer --name/g)).toHaveLength(2);
    expect(first.stdout).toContain("run this command again");
    const pending = await teamCli(["status", "--dir", dir]);
    expect(pending.stdout).toContain("Orca card pending");

    // The owner presses Create bot on both cards; Orca makes the bots.
    const director = acceptCard("crew-director", "Crew Director");
    const writer = acceptCard("crew-writer", "Crew Writer");
    const before = snapshot(writer);
    const second = await teamCli(["sync", "--host", "orca", "--dir", dir]);
    expect(second.status, second.stdout + second.stderr).toBe(0);
    expect(second.stdout).toContain("Orca: 2 of 2 member(s)");
    expect(second.stdout).toContain("New group → pick Crew Director, Crew Writer");
    expect(second.stdout).toContain("Who answers your messages → Crew Director");
    const note = fs.readFileSync(path.join(writer, "memory", "nirvana-team-orca-crew.md"), "utf8");
    expect(note).toContain("<!-- nirvana-os:orca-team:v1 orca-crew -->");
    expect(note).toContain("orca orchestration send --to bot:<name>");
    expect(note).toContain("--detach");
    const memory = fs.readFileSync(path.join(writer, "MEMORY.md"), "utf8");
    const lines = memory.split("\n").filter((l) => l.includes("memory/nirvana-team-orca-crew.md"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^- \d{4}-\d{2}-\d{2} You are Crew Writer in the team Crew; /);
    // Newest first: before the older fact.
    expect(memory.indexOf(lines[0])).toBeLessThan(memory.indexOf("An older fact."));
    expect(snapshot(writer)).toEqual(before);

    const third = await teamCli(["sync", "--host", "orca", "--dir", dir]);
    expect(third.stdout).toContain("(current)");
    expect(fs.readFileSync(path.join(writer, "MEMORY.md"), "utf8")).toBe(memory);
    expect(fs.readFileSync(path.join(director, "MEMORY.md"), "utf8").split("\n").filter((l) => l.includes("nirvana-team-orca-crew")).length).toBe(1);
    expect(callLog().filter((c) => c.bin === "orca")).toEqual([]);

    const ready = await teamCli(["status", "--dir", dir]);
    expect(ready.stdout.match(/Orca ready/g)).toHaveLength(2);
    expect(orcaTeamStatus(spec, new Set()).map((x) => x.state)).toEqual(["ready", "ready"]);

    const removed = await teamCli(["remove", "--dir", dir]);
    expect(removed.stdout).toContain("2 Orca bot(s)");
    expect(removed.stdout).toContain("orca bot memory forget --fact");
    expect(fs.existsSync(path.join(writer, "memory", "nirvana-team-orca-crew.md"))).toBe(false);
    expect(snapshot(writer)).toEqual(before);
  });

  test("a bot whose name is in another team is reported, not written", () => {
    const { spec } = team("orca-other");
    const r = syncOrcaTeam(spec, lib);
    // The bots of the previous test were released; dress one for another team.
    const dir = path.join(bots, "crew-writer");
    fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
    fs.writeFileSync(path.join(dir, "memory", "nirvana-team-someone.md"), "<!-- nirvana-os:orca-team:v1 someone -->\n");
    const again = syncOrcaTeam(spec, lib);
    expect(again.taken.map((t) => [t.member.name, t.team])).toEqual([["Crew Writer", "someone"]]);
    expect(r.missing).toHaveLength(0);
  });

  test("--host orca is no longer refused", async () => {
    const { dir } = team("orca-host");
    const r = await teamCli(["sync", "--host", "orca", "--dir", dir]);
    expect(r.status).not.toBe(4);
  });
});

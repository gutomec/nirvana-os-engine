// run-seat.test.ts — 0.19.29: a run says who is on its team, who works now and what each delivered.
//
// The engine writes the roster (`_TEAM.json`) when a business or squad worker
// starts; the worker says which member it works as with `nrv seat`, which writes
// `team.planned`, `agent.started` and `agent.finished` into `_EVENTS.jsonl` and
// the current member into `_SEAT.json`; the tool hook signs each activity with
// it; the engine finishes the last member when the worker returns; the credit
// of a seat carries the files it declares. Hermetic: canned workers, temp folders.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { readRunEvents, runEventsFromAudit, type RunEvent } from "../../_shared/lib/run-events.ts";
import { currentSeat, endSeat, planTeam, readRoster, SEAT_FILE, startSeat, TEAM_FILE, writeTeam } from "../../_shared/lib/run-seat.ts";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { isTemporary, readSteps, STEP_FILES_FILE, STEPS_FILE } from "../../_shared/lib/run-steps.ts";
import { creditSoloRun, participationFile, runBusinessSolo, SEAT_FILES_CREDITED, type BusinessSoloArgs } from "../lib/business-solo.ts";
import { runSquadHeadless } from "../lib/squad-exec.ts";
import { runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const SEAT = path.join(SKILLS, "harness", "scripts", "seat.ts");
const HOOK = path.join(SKILLS, "_shared", "scripts", "audit-emit-from-hook.ts");

const roots: string[] = [];
const temp = (prefix: string) => { const dir = makeTempRoot(prefix); roots.push(dir); return dir; };
const savedLogs = process.env.HARNESS_LOGS_DIR;
beforeEach(() => { process.env.HARNESS_LOGS_DIR = path.join(temp("nrv-seat-logs-"), "logs"); });
afterEach(() => {
  if (savedLogs === undefined) delete process.env.HARNESS_LOGS_DIR; else process.env.HARNESS_LOGS_DIR = savedLogs;
  while (roots.length) removeDir(roots.pop()!);
});

/** The environment of a test process: the person's own NIRVANA_ variables never leak in. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NIRVANA_NOTIFY_ON_FINISH: "off", ...extra };
}

const events = (run: string): RunEvent[] => readRunEvents(run).events;
const shape = (run: string) => events(run).map((e) => [e.type, e.actor?.id]);
const TEAM = [{ id: "al-ceo", name: "Chief executive" }, { id: "al-copy", name: "Copy chief" }];

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

describe("the roster and the member at work", () => {
  test("a plan names the members in order, with their names from the roster", () => {
    const run = temp("nrv-seat-");
    expect(writeTeam(run, TEAM)).toBe(true);
    expect(readRoster(run)).toEqual(TEAM);
    const r = planTeam(run, ["al-copy", "al-ceo", "al-copy"], "claude-code");
    expect(r.ok).toBe(true);
    const [planned, ...rest] = events(run);
    expect(rest).toEqual([]);
    expect(planned).toMatchObject({
      type: "team.planned", actor: { kind: "worker", id: "claude-code" },
      data: { members: [{ kind: "employee", id: "al-copy", name: "Copy chief" }, { kind: "employee", id: "al-ceo", name: "Chief executive" }] },
    });
  });

  test("starting a member writes agent.started and records it as current", () => {
    const run = temp("nrv-seat-");
    writeTeam(run, TEAM);
    const now = new Date("2026-12-12T10:00:00.000Z");
    expect(startSeat(run, "al-ceo", now)).toMatchObject({ ok: true, changed: true, previous: null, member: { id: "al-ceo", name: "Chief executive" } });
    expect(events(run)).toMatchObject([{ type: "agent.started", actor: { kind: "employee", id: "al-ceo", name: "Chief executive" }, data: { seat: true } }]);
    expect(currentSeat(run)).toEqual({ id: "al-ceo", name: "Chief executive", since: now.toISOString() });
    expect(JSON.parse(fs.readFileSync(path.join(run, SEAT_FILE), "utf8"))).toEqual({ id: "al-ceo", name: "Chief executive", since: now.toISOString() });
  });

  test("switching finishes the member before, then starts the next; the same member again writes nothing", () => {
    const run = temp("nrv-seat-");
    writeTeam(run, TEAM);
    startSeat(run, "al-ceo");
    expect(startSeat(run, "al-copy")).toMatchObject({ ok: true, changed: true, previous: { id: "al-ceo" } });
    expect(startSeat(run, "al-copy")).toMatchObject({ ok: true, changed: false });
    expect(shape(run)).toEqual([["agent.started", "al-ceo"], ["agent.finished", "al-ceo"], ["agent.started", "al-copy"]]);
    expect(events(run)[1]).toMatchObject({ actor: { kind: "employee", name: "Chief executive" }, data: { ok: true } });
    expect(currentSeat(run)?.id).toBe("al-copy");
  });

  test("done finishes the current member and clears it; with none, nothing happens", () => {
    const run = temp("nrv-seat-");
    writeTeam(run, TEAM);
    startSeat(run, "al-copy");
    expect(endSeat(run)).toEqual({ id: "al-copy", name: "Copy chief" });
    expect(fs.existsSync(path.join(run, SEAT_FILE))).toBe(false);
    expect(endSeat(run)).toBeNull();
    expect(endSeat(path.join(run, "gone"))).toBeNull();
    expect(shape(run)).toEqual([["agent.started", "al-copy"], ["agent.finished", "al-copy"]]);
  });

  test("a slug outside the roster is refused and nothing is written; without a roster a slug is its own name", () => {
    const run = temp("nrv-seat-");
    writeTeam(run, TEAM);
    expect(startSeat(run, "nobody")).toEqual({ ok: false, unknown: ["nobody"], known: ["al-ceo", "al-copy"] });
    expect(planTeam(run, ["al-ceo", "nobody"], "codex")).toEqual({ ok: false, unknown: ["nobody"], known: ["al-ceo", "al-copy"] });
    expect(events(run)).toEqual([]);
    expect(currentSeat(run)).toBeNull();

    const bare = temp("nrv-seat-bare-");
    expect(startSeat(bare, "writer")).toMatchObject({ ok: true, member: { id: "writer", name: "writer" } });
    expect(startSeat(bare, "Not A Slug")).toEqual({ ok: false, unknown: ["Not A Slug"], known: null });
  });

  test("a new roster is a new worker: a member an earlier one left current is finished", () => {
    const run = temp("nrv-seat-");
    writeTeam(run, TEAM);
    startSeat(run, "al-copy");
    writeTeam(run, [{ id: "lead", name: "Lead" }]);
    expect(currentSeat(run)).toBeNull();
    expect(shape(run)).toEqual([["agent.started", "al-copy"], ["agent.finished", "al-copy"]]);
    expect(readRoster(run)).toEqual([{ id: "lead", name: "Lead" }]);
  });

  test("the roster and the member at work are run state, never a deliverable", () => {
    expect(isRunStateFile(TEAM_FILE)).toBe(true);
    expect(isRunStateFile(path.join("deliverables", SEAT_FILE))).toBe(true);
    expect(isRunStateFile(STEPS_FILE)).toBe(true);
    expect(isRunStateFile(STEP_FILES_FILE)).toBe(true);
  });
});

describe("what each turn changed", () => {
  const paths = (run: string) => readSteps(run).map((s) => [s.seat, s.files.map((f) => `${f.change} ${f.path}`)]);

  test("a file counts for the member at work when it was written, whatever is declared later", () => {
    const run = temp("nrv-steps-");
    writeTeam(run, TEAM);
    write(path.join(run, "deliverables", "before.md"), "there before anyone");
    startSeat(run, "al-ceo", new Date(), { now: "Reading the request." });
    write(path.join(run, "deliverables", "plan.md"), "plan");
    startSeat(run, "al-copy", new Date(), { did: "Chose three parts.", now: "Writing the page." });
    write(path.join(run, "deliverables", "page.md"), "page");
    write(path.join(run, "deliverables", "plan.md"), "plan, with a date");
    startSeat(run, "al-ceo", new Date(), { did: "Wrote the page." });
    fs.renameSync(path.join(run, "deliverables", "page.md"), path.join(run, "deliverables", "home.md"));
    endSeat(run, new Date(), { did: "Renamed the page." });
    expect(paths(run)).toEqual([
      ["al-ceo", ["new deliverables/plan.md"]],
      ["al-copy", ["new deliverables/page.md", "changed deliverables/plan.md"]],
      ["al-ceo", ["new deliverables/home.md"]],
    ]);
    expect(readSteps(run).map((s) => [s.name, s.did, s.total])).toEqual([
      ["Chief executive", "Chose three parts.", 1], ["Copy chief", "Wrote the page.", 2], ["Chief executive", "Renamed the page.", 1],
    ]);
    const told = events(run).filter((e) => e.type === "agent.started" || e.type === "agent.finished").map((e) => e.data);
    expect(told).toEqual([
      { seat: true, now: "Reading the request." },
      { ok: true, did: "Chose three parts.", files: ["deliverables/plan.md"], files_total: 1 },
      { seat: true, now: "Writing the page." },
      { ok: true, did: "Wrote the page.", files: ["deliverables/page.md", "deliverables/plan.md"], files_total: 2 },
      { seat: true },
      { ok: true, did: "Renamed the page.", files: ["deliverables/home.md"], files_total: 1 },
    ]);
  });

  test("a file copied in with its old date counts too; what the engine and the programs write does not", () => {
    const run = temp("nrv-steps-");
    const library = temp("nrv-steps-lib-");
    write(path.join(library, "logo.svg"), "<svg/>");
    fs.utimesSync(path.join(library, "logo.svg"), new Date("2020-01-01"), new Date("2020-01-01"));
    writeTeam(run, TEAM);
    startSeat(run, "al-copy");
    fs.copyFileSync(path.join(library, "logo.svg"), path.join(run, "logo.svg"));
    fs.utimesSync(path.join(run, "logo.svg"), new Date("2020-01-01"), new Date("2020-01-01"));
    write(path.join(run, "_SUMMARY.md"), "summary");
    write(path.join(run, "cards", "x.md"), "card");
    write(path.join(run, "node_modules", "a", "index.js"), "x");
    write(path.join(run, ".venv", "lib.py"), "x");
    write(path.join(run, "deliverables", "_work", "draft.png"), "x");
    endSeat(run);
    const [step] = readSteps(run);
    expect(step!.files).toEqual([
      { path: "logo.svg", size: 6, change: "new" },
      { path: "deliverables/_work/draft.png", size: 1, change: "new", draft: true },
    ]);
    // The event names what is delivered; the draft is only counted.
    expect(events(run).at(-1)!.data).toEqual({ ok: true, files: ["logo.svg"], files_total: 2 });
  });

  test("a file written outside the run folder counts by the member's own write calls", () => {
    const run = temp("nrv-steps-");
    const project = temp("nrv-steps-app-");
    const file = path.join(project, "src", "app.ts");
    writeTeam(run, TEAM);
    startSeat(run, "al-copy");
    write(file, "export {};");
    const hook = spawnSync(process.execPath, [HOOK, "pre", "claude-code"], {
      input: JSON.stringify({ session_id: "s1", tool_name: "Write", tool_input: { file_path: file } }), encoding: "utf8",
      env: cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_HOST_RUNTIME: "claude-code", HARNESS_LOGS_DIR: path.join(run, ".harness-logs") }),
    });
    expect(hook.status).toBe(0);
    endSeat(run);
    expect(readSteps(run)[0]!.files.map((f) => path.resolve(f.path))).toEqual([path.resolve(run, path.relative(run, file))]);
  });

  test("a delivery sent outside the run folder is measured too, whoever wrote it and with what", () => {
    const run = temp("nrv-steps-");
    const out = temp("nrv-steps-out-");
    const at = (name: string) => path.join(out, name).split(path.sep).join("/");
    writeTeam(run, TEAM, out);
    startSeat(run, "al-ceo");
    write(path.join(out, "guide.md"), "# Guide, first draft\n");
    write(path.join(out, "_SUMMARY.md"), "What was done.\n");
    startSeat(run, "al-copy");
    write(path.join(out, "guide.md"), "# Guide\n");
    write(path.join(run, "notes.md"), "Seen.\n");
    endSeat(run);
    expect(readSteps(run).map((s) => s.files.map((f) => [f.path, f.change]))).toEqual([[[at("guide.md"), "new"]], [[at("guide.md"), "changed"], ["notes.md", "new"]]]);
    // In its own folder, the roster keeps no place.
    writeTeam(run, TEAM, path.join(run, "deliverables"));
    expect(JSON.parse(fs.readFileSync(path.join(run, TEAM_FILE), "utf8"))).not.toHaveProperty("outputs");
  });

  test("a tool's own temporary file is nobody's work, unless the run lives in the temporary folder", () => {
    const temporary = path.resolve("/somewhere/tmp");
    expect(isTemporary(path.join(temporary, "x", "s.css"), path.resolve("/home/ana/run"), [temporary])).toBe(true);
    expect(isTemporary(path.resolve("/home/ana/app/s.css"), path.resolve("/home/ana/run"), [temporary])).toBe(false);
    expect(isTemporary(path.join(temporary, "x", "s.css"), path.join(temporary, "run"), [temporary])).toBe(false);
  });

  test("the member at work may say again what it does now, and the turn goes on", () => {
    const run = temp("nrv-steps-");
    writeTeam(run, TEAM);
    startSeat(run, "al-copy", new Date(), { now: "Writing the first page." });
    expect(startSeat(run, "al-copy", new Date(), { now: "Writing the second page." })).toMatchObject({ ok: true, changed: false });
    expect(currentSeat(run)).toMatchObject({ id: "al-copy", now: "Writing the second page." });
    expect(events(run).at(-1)).toMatchObject({ type: "note", actor: { kind: "employee", id: "al-copy" }, data: { kind: "seat_now", now: "Writing the second page." } });
    expect(readSteps(run)).toEqual([]);
  });

  test("a run with no steps has none, and a broken line is skipped", () => {
    const run = temp("nrv-steps-");
    expect(readSteps(run)).toEqual([]);
    fs.writeFileSync(path.join(run, STEPS_FILE), '{"seat":"a","name":"A","from":"","to":"","files":[],"total":0}\n{"seat":"b","na');
    expect(readSteps(run).map((s) => s.seat)).toEqual(["a"]);
  });
});

describe("nrv seat", () => {
  const seat = (args: string[], env: Record<string, string>) => spawnSync(process.execPath, [SEAT, ...args], { encoding: "utf8", env: cleanEnv(env) });

  test("plan, start, switch and done, as a worker runs them", () => {
    const run = temp("nrv-seat-cli-");
    writeTeam(run, TEAM);
    const env = { NIRVANA_RUN_WORKSPACE: run, NIRVANA_HOST_RUNTIME: "codex" };
    expect(seat(["plan", "al-ceo", "al-copy"], env).status).toBe(0);
    expect(seat(["al-ceo"], env).status).toBe(0);
    expect(seat(["al-ceo"], env).stdout).toContain("Already working as al-ceo");
    expect(seat(["al-copy"], env).status).toBe(0);
    expect(seat(["done"], env).status).toBe(0);
    expect(shape(run)).toEqual([
      ["team.planned", "codex"], ["agent.started", "al-ceo"], ["agent.finished", "al-ceo"], ["agent.started", "al-copy"], ["agent.finished", "al-copy"],
    ]);
    expect(fs.existsSync(path.join(run, SEAT_FILE))).toBe(false);
  });

  test("--now and --did carry the two sentences, in either spelling; one left empty is a usage error", () => {
    const run = temp("nrv-seat-cli-");
    writeTeam(run, TEAM);
    const env = { NIRVANA_RUN_WORKSPACE: run };
    expect(seat(["al-ceo", "--now", "Lendo o pedido."], env).status).toBe(0);
    expect(seat(["al-copy", "--did=Escolheu três partes.", "--now=Escrevendo a página."], env).status).toBe(0);
    expect(seat(["done", "--did", "Escreveu a página: 5 seções."], env).status).toBe(0);
    expect(events(run).map((e) => e.data?.now ?? e.data?.did)).toEqual(["Lendo o pedido.", "Escolheu três partes.", "Escrevendo a página.", "Escreveu a página: 5 seções."]);
    expect(seat(["al-ceo", "--now"], env).status).toBe(4);
  });

  test("an unknown slug exits 2 with one line naming the known ones", () => {
    const run = temp("nrv-seat-cli-");
    writeTeam(run, TEAM);
    const r = seat(["nobody"], { NIRVANA_RUN_WORKSPACE: run });
    expect(r.status).toBe(2);
    expect(r.stderr.trim().split("\n")).toEqual(['nrv seat: unknown member "nobody"; known: al-ceo, al-copy']);
    expect(seat(["plan", "al-ceo", "ghost"], { NIRVANA_RUN_WORKSPACE: run }).status).toBe(2);
    expect(events(run)).toEqual([]);
  });

  test("outside a run it records nothing and exits 0", () => {
    const outside = seat(["al-ceo"], {});
    expect(outside.status).toBe(0);
    expect(outside.stdout).toContain("nothing was recorded");
    const gone = path.join(temp("nrv-seat-cli-"), "no-such-run");
    expect(seat(["plan", "a", "b"], { NIRVANA_RUN_WORKSPACE: gone }).status).toBe(0);
    expect(fs.existsSync(gone)).toBe(false);
  });

  test("a call with no member is a usage error", () => {
    expect(seat([], {}).status).toBe(4);
    expect(seat(["plan"], {}).status).toBe(4);
  });
});

describe("the tool hook", () => {
  test("an activity is signed with the member at work, and only then", () => {
    const run = temp("nrv-seat-hook-");
    const hook = () => spawnSync(process.execPath, [HOOK, "pre", "claude-code"], {
      input: JSON.stringify({ session_id: "s1", tool_name: "Write", tool_input: { file_path: path.join(run, "deliverables", "page.md") } }),
      encoding: "utf8",
      env: cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_HOST_RUNTIME: "claude-code", HARNESS_LOGS_DIR: path.join(run, "logs") }),
    });
    expect(hook().status).toBe(0);
    writeTeam(run, TEAM);
    startSeat(run, "al-copy");
    expect(hook().status).toBe(0);
    const activities = events(run).filter((e) => e.type === "activity");
    expect(activities).toHaveLength(2);
    expect(activities[0]!.data!.seat).toBeUndefined();
    expect(activities[1]).toMatchObject({ actor: { kind: "worker", id: "claude-code" }, data: { tool: "Write", seat: "al-copy" } });
  });
});

describe("who delivered what", () => {
  test("the credit of a seat carries its files, and the run event passes them on", () => {
    expect(runEventsFromAudit("x_seat_credited", { employee: "a", files: ["x.md"] })).toEqual([
      { type: "note", actor: { kind: "employee", id: "a" }, data: { kind: "seat_played", files: ["x.md"] } },
    ]);
    expect(runEventsFromAudit("x_seat_credited", { employee: "a" })[0]!.data).toEqual({ kind: "seat_played", files: [] });
  });

  test("creditSoloRun reads each seat's files from participation.json, at most 20", () => {
    const dir = temp("nrv-seat-credit-");
    const many = Array.from({ length: 25 }, (_, i) => `copy/part-${i}.md`);
    write(participationFile(dir), JSON.stringify({ seats: [{ seat: "al-copy", files: many }, { seat: "al-ceo" }] }));
    const emitted: any[] = [];
    const seats = TEAM.map((m) => ({ slug: m.id, role: m.name, file: "", voices: [], squads: null }));
    creditSoloRun({ emit: (event, payload) => emitted.push({ event, ...payload }), projectId: "p", projectDir: dir, slug: "acme", runtime: "claude-code", seats, voices: [] });
    const credited = emitted.filter((e) => e.event === "x_seat_credited");
    expect(credited.map((e) => [e.employee, e.files.length])).toEqual([["al-copy", SEAT_FILES_CREDITED], ["al-ceo", 0]]);
    expect(credited[0].files[0]).toBe("copy/part-0.md");
  });
});

describe("the workers", () => {
  test("a business worker starts with its seats on the roster, is told about nrv seat, and its last seat ends with it", () => {
    const root = temp("nrv-seat-biz-");
    const biz = path.join(root, "library", "acme");
    write(path.join(biz, "business.yaml"), "name: acme\nversion: 1.0.0\nprotocol: '2.0'\ndescription: A fixture business.\n");
    write(path.join(biz, "employees", "al-ceo.md"), "---\nname: al-ceo\nrole: Chief executive\n---\nbody\n");
    write(path.join(biz, "employees", "al-copy.md"), "---\nname: al-copy\nrole: Copy chief\n---\nbody\n");
    const runFolder = path.join(root, "outputs", "run-1");
    const projectDir = path.join(runFolder, "businesses", "acme");
    fs.mkdirSync(path.join(projectDir, "deliverables"), { recursive: true });
    const emitted: any[] = [];
    let prompt = "";
    let teamAtStart: unknown = null;
    const args: BusinessSoloArgs = {
      slug: "acme", bizDir: biz, brief: "## Request (verbatim)\nLaunch a course.\n",
      projectId: "run-1", projectDir, projectRoot: root, outputsRoot: path.join(projectDir, "deliverables"), runtime: "claude-code",
      cloneLookup: () => null, squadDirOf: (q) => path.join(root, "squads", q), memoryDirs: [],
      cloneNames: () => [], voiceSearch: () => [], voiceRerank: null,
      emit: (event, payload) => emitted.push({ event, ...payload }),
      runWithCascadeImpl: ((opts: any) => {
        prompt = opts.prompt;
        teamAtStart = readRoster(opts.workspace);
        startSeat(opts.workspace, "al-copy");
        fs.writeFileSync(participationFile(projectDir), JSON.stringify({ seats: [{ seat: "al-copy", files: ["deliverables/copy.md"] }] }));
        return { ok: true, runtime: "claude-code", sessionId: null, result: "", costUsd: null, durationMs: 1, finalRuntime: "claude-code", handoffs: [] };
      }) as any,
    };
    const res = runBusinessSolo(args);
    expect(res.launch.workspace).toBe(runFolder);
    expect(teamAtStart).toEqual(TEAM);
    const seats = prompt.slice(prompt.indexOf("## Seats"));
    expect(seats).toContain("run `nrv seat plan <slug> ...`");
    expect(seats).toContain('open its file and run `nrv seat <slug> --did "<what the one before did>" --now "<what this one does>"`');
    expect(seats).toContain('`nrv seat done --did "..."`');
    expect(currentSeat(runFolder)).toBeNull();
    expect(shape(runFolder)).toEqual([["agent.started", "al-copy"], ["agent.finished", "al-copy"]]);
    expect(emitted.find((e) => e.event === "x_seat_credited")).toMatchObject({ employee: "al-copy", files: ["deliverables/copy.md"] });
  });

  test("a squad worker starts with its agents on the roster, named by title or name, and its last agent ends with it", () => {
    const root = temp("nrv-seat-squad-");
    const squadsRoot = path.join(root, "squads");
    const squadDir = path.join(squadsRoot, "brandcraft");
    write(path.join(squadDir, "squad.yaml"), "name: brandcraft\n");
    write(path.join(squadDir, "agents", "lead.md"), "---\nname: lead\ntitle: Creative lead\n---\n# Lead\n");
    write(path.join(squadDir, "agents", "writer.md"), "---\nname: Copy Writer\n---\n# Writer\n");
    write(path.join(squadDir, "agents", "plain.md"), "# No frontmatter\n");
    const runFolder = path.join(root, "outputs", "run-2");
    const projectDir = path.join(runFolder, "squads", "brandcraft");
    fs.mkdirSync(projectDir, { recursive: true });
    let prompt = "";
    let teamAtStart: unknown = null;
    const r = runSquadHeadless({
      squadSlug: "brandcraft", brief: "make a brand", projectId: "run-2", projectDir, projectRoot: root,
      outputsDir: path.join(runFolder, "deliverables"), runtime: "claude-code", autonomousDirective: "D ", squadsRoot,
      runWithCascadeImpl: ((opts: any) => {
        prompt = opts.prompt;
        teamAtStart = readRoster(opts.workspace);
        startSeat(opts.workspace, "writer");
        return { ok: true, runtime: opts.runtime, sessionId: "s-1", result: "", costUsd: 0, exitCode: 0, stderr: "", durationMs: 1, handoffs: [], finalRuntime: opts.runtime };
      }) as any,
    });
    expect(r.ok).toBe(true);
    expect(teamAtStart).toEqual([{ id: "lead", name: "Creative lead" }, { id: "plain", name: "plain" }, { id: "writer", name: "Copy Writer" }]);
    const section = prompt.slice(prompt.indexOf("## WORKING AS YOUR AGENTS"));
    expect(section).toContain("`lead`, `plain`, `writer`");
    expect(section).toContain("run `nrv seat plan <slug> ...`");
    expect(section).toContain('open its file and run `nrv seat <slug> --did "<what the one before did>" --now "<what this one does>"`');
    expect(currentSeat(runFolder)).toBeNull();
    expect(shape(runFolder)).toEqual([["agent.started", "writer"], ["agent.finished", "writer"]]);
  });
});

describe("any worker run", () => {
  test("the member a worker works as ends when its run in the run folder returns, a correction round's included", () => {
    const runFolder = path.join(temp("nrv-seat-any-"), "outputs", "run-9");
    fs.mkdirSync(runFolder, { recursive: true });
    writeTeam(runFolder, TEAM);
    startSeat(runFolder, "al-copy");
    // A runtime the engine does not know returns at once: what matters is that the run returned.
    const res = runHeadless({ runtime: "no-such-runtime" as any, prompt: "revise", cwd: runFolder, workspace: runFolder });
    expect(res.ok).toBe(false);
    expect(currentSeat(runFolder)).toBeNull();
    expect(shape(runFolder)).toEqual([["agent.started", "al-copy"], ["agent.finished", "al-copy"]]);
  });
});

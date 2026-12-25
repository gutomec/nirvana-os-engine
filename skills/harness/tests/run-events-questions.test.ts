// run-events-questions.test.ts — 0.19.10: a run tells what it is doing, and may ask the person.
//
// Every dispatch writes `_EVENTS.jsonl` in its run folder (run-events.ts), and
// `nrv job events` reads it. In a run started with --ask-person, a worker hands
// a decision to the person with `nrv ask-person`; the job reads as
// waiting_on_person until `nrv job answer` (or the deadline's default) settles
// it, and the worker goes on with the answer. The squad's worker here is a fake
// `claude` that asks, waits in steps and writes the answer into its page.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { appendRunEvent, readRunEvents, runEventsFromAudit, RUN_EVENTS_FILE } from "../../_shared/lib/run-events.ts";
import { answerQuestion, askQuestion, listQuestions, MAX_QUESTIONS_PER_RUN, readAnswer, readQuestion, REFUSE } from "../../_shared/lib/run-questions.ts";
import { createJob, noteJob, openJobStore } from "../../_shared/lib/job-store.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const DISPATCH = path.join(SKILLS, "harness", "scripts", "dispatch.ts");
const JOB = path.join(SKILLS, "harness", "scripts", "job.ts");
const ASK = path.join(SKILLS, "harness", "scripts", "ask-person.ts");
const HOOK = path.join(SKILLS, "_shared", "scripts", "audit-emit-from-hook.ts");

const roots: string[] = [];
// An open job store keeps its file locked on Windows, so it closes before its folder goes.
const stores: Array<ReturnType<typeof openJobStore>> = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (roots.length) removeDir(roots.pop()!);
});
const store = (file: string) => { const db = openJobStore(file); stores.push(db); return db; };
const temp = (prefix: string) => { const dir = makeTempRoot(prefix); roots.push(dir); return dir; };

/** The environment of a test process: the person's own NIRVANA_ variables, and their ~/.nirvana settings, never leak in. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NIRVANA_HOME: noPerson(), NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NIRVANA_NOTIFY_ON_FINISH: "off", ...extra };
}
let noPersonHome: string | null = null;
/** An empty home, the engine's own: no orchestrator.decisions or approvals of this computer's person. */
const noPerson = () => (noPersonHome ??= temp("nrv-no-person-"));
// One per test, removed with its other folders.
afterEach(() => { noPersonHome = null; });

describe("run events", () => {
  test("lines are appended in order and read from an offset; a line still being written waits", () => {
    const run = temp("nrv-events-");
    appendRunEvent(run, { type: "run.started", job: "job-1", data: { target: { kind: "squad" } } });
    appendRunEvent(run, { type: "activity", actor: { kind: "worker", id: "claude-code" }, data: { tool: "Write", detail: "x".repeat(900) } });
    const first = readRunEvents(run);
    expect(first.events.map((e) => e.type)).toEqual(["run.started", "activity"]);
    expect(first.events[0]!.run).toBe(path.basename(run));
    expect(first.events[0]!.job).toBe("job-1");
    expect(String(first.events[1]!.data!.detail).length).toBeLessThanOrEqual(400);
    fs.appendFileSync(path.join(run, RUN_EVENTS_FILE), '{"v":1,"type":"note"');
    const partial = readRunEvents(run, first.offset);
    expect(partial.events).toEqual([]);
    expect(partial.offset).toBe(first.offset);
    fs.appendFileSync(path.join(run, RUN_EVENTS_FILE), ',"id":"x","ts":"t","run":"r"}\n');
    expect(readRunEvents(run, first.offset).events.map((e) => e.type)).toEqual(["note"]);
  });

  test("a missing folder writes nothing and never throws", () => {
    expect(appendRunEvent(path.join(temp("nrv-events-"), "gone"), { type: "note" })).toBeNull();
  });

  test("the audit events a dispatch already writes become run events", () => {
    expect(runEventsFromAudit("gate_passed", { revisions: 1, files: 3 })).toEqual([{ type: "gate.verdict", data: { passed: true, revisions: 1, files: 3, mode: undefined } }]);
    expect(runEventsFromAudit("agent_exec_failed", { squad_slug: "ledger", error: "boom" })[0]).toMatchObject({ type: "agent.finished", actor: { kind: "squad", id: "ledger" }, data: { ok: false, error: "boom" } });
    expect(runEventsFromAudit("x_solo_review_decided", { review: true, reason: "policy" })[0]!.type).toBe("phase.started");
    expect(runEventsFromAudit("lease_renewed", {})).toEqual([]);
  });

  test("the worker's tool hook writes the live activity into its run folder", () => {
    const run = temp("nrv-events-hook-");
    const payload = JSON.stringify({ session_id: "s1", tool_name: "Edit", tool_input: { file_path: path.join(run, "deliverables", "page.html") } });
    const r = spawnSync(process.execPath, [HOOK, "pre", "claude-code"], {
      input: payload, encoding: "utf8",
      env: cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_HOST_RUNTIME: "claude-code", HARNESS_LOGS_DIR: path.join(run, "logs") }),
    });
    expect(r.status).toBe(0);
    const [event] = readRunEvents(run).events;
    expect(event).toMatchObject({ type: "activity", actor: { kind: "worker", id: "claude-code" }, data: { tool: "Edit", detail: path.join("deliverables", "page.html") } });
  });
});

describe("questions", () => {
  test("the first answer stands: the person's or the default, never both", () => {
    const run = temp("nrv-questions-");
    const q = askQuestion(run, { question: "Which color?", options: ["Blue", "Green"], default: "Blue", timeoutMin: 10 })!;
    expect(listQuestions(run).map((x) => x.status)).toEqual(["pending"]);
    const person = answerQuestion(run, q.id, { answer: "Green", by: "person", via: "desktop" });
    const late = answerQuestion(run, q.id, { answer: "Blue", by: "default" });
    expect(person.won).toBe(true);
    expect(late.won).toBe(false);
    expect(late.answer).toMatchObject({ answer: "Green", by: "person", via: "desktop" });
    expect(readAnswer(run, q.id)!.answer).toBe("Green");
    const types = readRunEvents(run).events.map((e) => e.type);
    expect(types).toEqual(["question.asked", "question.answered"]);
    expect(fs.readdirSync(path.join(run, "_QUESTIONS")).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("a run asks at most its share", () => {
    const run = temp("nrv-questions-");
    for (let i = 0; i < MAX_QUESTIONS_PER_RUN; i++) expect(askQuestion(run, { question: `q${i}`, default: "d", timeoutMin: 5 })).not.toBeNull();
    expect(askQuestion(run, { question: "one more", default: "d", timeoutMin: 5 })).toBeNull();
  });

  test("ask-person outside a followed run answers with the default at once", () => {
    const r = spawnSync(process.execPath, [ASK, "Which color?", "--default", "Blue"], { encoding: "utf8", env: cleanEnv({}) });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("Blue");
    expect(r.stderr).toContain("nobody follows this run");
  });

  test("ask-person waits in steps (exit 75), takes the person's answer from nrv job answer, and the job reads waiting_on_person meanwhile", () => {
    const run = temp("nrv-questions-run-");
    const jobs = path.join(temp("nrv-questions-jobs-"), "jobs.sqlite");
    const db = store(jobs);
    const job = createJob(db, { command: ["dispatch", "test"], cwd: run, pid: process.pid });
    noteJob(db, job.id, { run_dir: run, project: path.basename(run) });
    const env = cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_ASK_PERSON: "1", NIRVANA_JOB_DB: jobs, NIRVANA_HOST_RUNTIME: "codex" });

    const first = spawnSync(process.execPath, [ASK, "Which color?", "--default", "Blue", "--option", "Blue", "--option", "Green", "--wait", "1"], { encoding: "utf8", env });
    expect(first.status, first.stderr).toBe(75);
    const id = /--wait-for (q-[0-9a-z]+-[0-9a-f]+)/.exec(first.stderr)![1]!;

    const status = JSON.parse(spawnSync(process.execPath, [JOB, "status", job.id, "--json"], { encoding: "utf8", env }).stdout);
    expect(status.job.state).toBe("waiting_on_person");
    const listed = JSON.parse(spawnSync(process.execPath, [JOB, "questions", job.id, "--json"], { encoding: "utf8", env }).stdout);
    expect(listed.questions).toHaveLength(1);
    expect(listed.questions[0]).toMatchObject({ id, question: "Which color?", options: ["Blue", "Green"], default: "Blue", status: "pending", asked_by: { kind: "worker", id: "codex" } });

    const answered = spawnSync(process.execPath, [JOB, "answer", job.id, id, "Green,", "with", "a", "white", "border", "--via", "desktop"], { encoding: "utf8", env });
    expect(answered.status, answered.stderr).toBe(0);
    const again = spawnSync(process.execPath, [JOB, "answer", job.id, id, "Red"], { encoding: "utf8", env });
    expect(again.status).toBe(2);
    expect(again.stdout).toContain("Already answered");

    const resumed = spawnSync(process.execPath, [ASK, "--wait-for", id, "--wait", "5"], { encoding: "utf8", env });
    expect(resumed.status, resumed.stderr).toBe(0);
    expect(resumed.stdout.trim()).toBe("Green, with a white border");
    const after = JSON.parse(spawnSync(process.execPath, [JOB, "status", job.id, "--json"], { encoding: "utf8", env }).stdout);
    expect(after.job.state).toBeNull();

    const events = spawnSync(process.execPath, [JOB, "events", job.id, "--json"], { encoding: "utf8", env }).stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e: { type: string }) => e.type)).toEqual(["question.asked", "question.answered"]);
    expect(events[1].actor).toEqual({ kind: "person", id: "desktop" });
  });

  test("what the worker reads carries no color codes, even under FORCE_COLOR", () => {
    const run = temp("nrv-questions-color-");
    const r = spawnSync(process.execPath, [ASK, "Which color?", "--default", "Blue", "--wait", "0"], { encoding: "utf8", env: cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_ASK_PERSON: "1", FORCE_COLOR: "1" }) });
    expect(r.status).toBe(75);
    expect(r.stderr).not.toContain("\x1b[");
    const id = /--wait-for (\S+)/.exec(r.stderr)![1]!;
    expect(id).toMatch(/^q-[0-9a-z]+-[0-9a-f]{4}$/);
  });

  test("past the deadline the default stands", () => {
    const run = temp("nrv-questions-deadline-");
    const q = askQuestion(run, { question: "Which color?", default: "Blue", timeoutMin: 0.002 })!;
    Bun.sleepSync(200);
    const r = spawnSync(process.execPath, [ASK, "--wait-for", q.id, "--wait", "5"], { encoding: "utf8", env: cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_ASK_PERSON: "1" }) });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("Blue");
    expect(readAnswer(run, q.id)).toMatchObject({ by: "default", answer: "Blue" });
  });

  test("an approval nobody answers by its deadline ends refused, whatever default the worker named", () => {
    const run = temp("nrv-questions-approval-");
    const env = cleanEnv({ NIRVANA_RUN_WORKSPACE: run, NIRVANA_ASK_PERSON: "1" });
    const first = spawnSync(process.execPath, [ASK, "Publish the post to the client's account?", "--kind", "approval", "--default", "Approve", "--wait", "1"], { encoding: "utf8", env });
    expect(first.status, first.stderr).toBe(75);
    const id = /--wait-for (q-[0-9a-z]+-[0-9a-f]+)/.exec(first.stderr)![1]!;
    const asked = readQuestion(run, id)!;
    expect(asked).toMatchObject({ kind: "approval", default: REFUSE, options: ["Approve", "Refuse"] });
    // The deadline passes with nobody answering.
    const file = path.join(run, "_QUESTIONS", `${id}.json`);
    fs.writeFileSync(file, JSON.stringify({ ...asked, deadline: new Date(Date.now() - 1000).toISOString() }));
    const r = spawnSync(process.execPath, [ASK, "--wait-for", id, "--wait", "5"], { encoding: "utf8", env });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe(REFUSE);
    expect(r.stderr).toContain("never given by silence");
    expect(readAnswer(run, id)).toMatchObject({ by: "default", answer: REFUSE });
  });

  test("a question whose default would approve is an approval even without --kind", () => {
    const run = temp("nrv-questions-approval-");
    const q = askQuestion(run, { question: "Spend 40 USD on the image service?", options: ["Yes", "No"], default: "yes", timeoutMin: 5 })!;
    expect(q).toMatchObject({ kind: "approval", default: REFUSE, options: ["Yes", "No", REFUSE] });
    const ordinary = askQuestion(run, { question: "Which color?", default: "Blue", timeoutMin: 5 })!;
    expect(ordinary.kind).toBeUndefined();
    expect(ordinary.default).toBe("Blue");
  });

  test("an approval where nobody can answer is refused at once", () => {
    const r = spawnSync(process.execPath, [ASK, "Push to the live server?", "--kind", "approval"], { encoding: "utf8", env: cleanEnv({}) });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe(REFUSE);
    expect(r.stderr).toContain("refused");
    const bad = spawnSync(process.execPath, [ASK, "Push?", "--kind", "gate"], { encoding: "utf8", env: cleanEnv({}) });
    expect(bad.status).not.toBe(0);
  });

  test("job list --project keeps the jobs started in that folder", () => {
    const root = temp("nrv-jobs-project-");
    const jobs = path.join(root, "jobs.sqlite");
    const db = store(jobs);
    const inside = path.join(root, "site");
    fs.mkdirSync(path.join(inside, "sub"), { recursive: true });
    createJob(db, { command: ["dispatch", "a"], cwd: path.join(inside, "sub") });
    createJob(db, { command: ["dispatch", "b"], cwd: root });
    const r = spawnSync(process.execPath, [JOB, "list", "--project", inside, "--json"], { encoding: "utf8", env: cleanEnv({ NIRVANA_JOB_DB: jobs }) });
    const listed = JSON.parse(r.stdout).jobs as Array<{ command: string[] }>;
    expect(listed.map((j) => j.command[1])).toEqual(["a"]);
  });
});

// The fake worker: asks the person through the real `nrv ask-person` (its
// script), keeps waiting while it exits 75, then writes a page with the answer.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
await Bun.stdin.text();
const ask = (args) => spawnSync(process.execPath, [process.env.FAKE_ASK_SCRIPT, ...args], { encoding: "utf8" });
let r = ask(["Which tone should the close summary use?", "--default", "formal", "--option", "formal", "--option", "friendly", "--wait", "2"]);
while (r.status === 75) {
  const id = /--wait-for (\S+)/.exec(r.stderr)[1];
  r = ask(["--wait-for", id, "--wait", "2"]);
}
const tone = r.stdout.trim();
const out = process.env.FAKE_CLAUDE_OUTPUTS_ROOT;
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "close.html"), "<!doctype html><html><head><title>Month close</title></head><body><main><h1>Month close</h1><p>Tone: " + tone + ". This local fixture contains enough structured content for deterministic validation.</p><p>The manifest, quality gate and publication stages all run without network access or an external runtime.</p><p>Asked: " + (process.env.NIRVANA_ASK_PERSON || "no") + ".</p></main></body></html>", "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: "sess-fake", total_cost_usd: 0.02 }));
`;

describe("a dispatch someone follows", () => {
  test("--ask-person: the worker's question reaches nrv job, the answer reaches the deliverable, and the events tell the whole run", async () => {
    const root = temp("nrv-ask-dispatch-");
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
    const outputs = path.join(project, "finance");
    const env = cleanEnv({
      HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), NIRVANA_SKILLS_DIR: SKILLS,
      NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
      HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"),
      NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false", NIRVANA_ORCA_BOTS_DIR: path.join(root, "orca-bots"),
      PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      FAKE_CLAUDE_OUTPUTS_ROOT: outputs, FAKE_ASK_SCRIPT: ASK,
    });
    const run = (script: string, args: string[]) => spawnSync(process.execPath, [script, ...args], { cwd: project, encoding: "utf8", env, timeout: 170_000 });

    const d = run(DISPATCH, ["--squad=ledger:finance.close.execute", "Close the month.", "--exec", "--detach", "--ask-person", "--outputs-root", outputs]);
    expect(d.status, d.stdout + d.stderr).toBe(0);
    const id = d.stdout.trim().split("\n")[0]!;

    // The question shows up, and the job waits on the person.
    let question: { id: string; question: string; options: string[] } | null = null;
    for (let i = 0; i < 120 && !question; i++) {
      await Bun.sleep(500);
      const listed = JSON.parse(run(JOB, ["questions", id, "--json"]).stdout || "{}");
      question = listed.questions?.find((q: { status: string }) => q.status === "pending") ?? null;
    }
    expect(question, "the worker never asked").not.toBeNull();
    expect(question!.options).toEqual(["formal", "friendly"]);
    expect(JSON.parse(run(JOB, ["status", id, "--json"]).stdout).job.state).toBe("waiting_on_person");
    // As the desktop app answers: the person's text in the environment, off the command line.
    const answered = spawnSync(process.execPath, [JOB, "answer", id, question!.id, "--via", "desktop"], { cwd: project, encoding: "utf8", env: { ...env, NIRVANA_ANSWER: "friendly" } });
    expect(answered.status, answered.stderr).toBe(0);

    const done = run(JOB, ["wait", id, "--timeout", "150", "--json"]);
    expect(done.status, done.stdout + done.stderr).toBe(0);
    const doc = JSON.parse(done.stdout);
    expect(doc.job.state).toBe("delivered");
    expect(doc.job.run_dir).toBeTruthy();
    const page = fs.readFileSync(path.join(outputs, "close.html"), "utf8");
    expect(page).toContain("Tone: friendly.");
    expect(page).toContain("Asked: 1.");

    const events = readRunEvents(doc.job.run_dir).events;
    const types = events.map((e) => e.type);
    for (const expected of ["run.started", "phase.started", "agent.started", "question.asked", "question.answered", "agent.finished", "gate.verdict", "run.finished"]) {
      expect(types, JSON.stringify(types)).toContain(expected);
    }
    expect(types[0]).toBe("run.started");
    expect(types.at(-1)).toBe("run.finished");
    expect(events.filter((e) => e.job).every((e) => e.job === id)).toBe(true);
    expect(events.find((e) => e.type === "run.started")!.data).toMatchObject({ target: { kind: "squad", squads: ["ledger"] }, ask_person: true });
    expect(events.find((e) => e.type === "agent.started")!.actor).toEqual({ kind: "squad", id: "ledger" });
    expect(events.find((e) => e.type === "run.finished")!.data).toMatchObject({ state: "delivered", exit_code: 0 });
    const phases = events.filter((e) => e.type === "phase.started").map((e) => e.data!.phase);
    expect(phases).toEqual(expect.arrayContaining(["work", "verify", "gate"]));
    // Run state: never gated, sealed or exported as work.
    expect(fs.existsSync(path.join(outputs, RUN_EVENTS_FILE))).toBe(false);
  }, 180_000);

  test("without --ask-person the worker is told nobody follows the run and keeps its default", () => {
    const root = temp("nrv-ask-off-");
    const r = spawnSync(process.execPath, [ASK, "Which tone?", "--default", "formal"], { encoding: "utf8", env: cleanEnv({ NIRVANA_RUN_WORKSPACE: root }) });
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe("formal");
    expect(fs.existsSync(path.join(root, "_QUESTIONS"))).toBe(false);
  });
});


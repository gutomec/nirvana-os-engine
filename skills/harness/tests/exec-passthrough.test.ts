// exec-passthrough.test.ts — `nrv exec`: the runtime as itself.
//
// The fourth thing nrv can do with a runtime, and the only one that promises
// nothing. What these tests protect is not the happy path — it is the three
// properties that keep an unguarded passthrough from becoming a hole:
//
//   1. inside a running work it is counted: a business or a squad opens one only
//      from the quota of its work, and no other dispatched role opens one;
//   2. it says, every time, that nothing it returns passed the gate;
//   3. it records what it cost.
//
// Hermetic: a fake CLI on a temp PATH, a temp HOME for the audit. No LLM, no
// network, no project.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFakeCli } from "./helpers/fake-cli.ts";

const SCRIPT = path.join(import.meta.dir, "..", "scripts", "exec.ts");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-exec-"));
const BIN = path.join(TMP, "bin");
const LOGS = path.join(TMP, "logs");
const CAP = path.join(TMP, "capture");
fs.mkdirSync(CAP, { recursive: true });
fs.mkdirSync(BIN, { recursive: true });

beforeAll(() => {
  // A fake `claude` that records what it was given and answers with a fixed
  // line, so stdout is exact. The prompt arrives on STDIN for this adapter, not
  // in argv, which is the whole reason the parser test reads it from here.
  writeFakeCli(BIN, "claude", [
    `import * as fs from "node:fs";`,
    `import * as path from "node:path";`,
    `const dir = process.env.FAKE_CAPTURE_DIR;`,
    `const argv = Bun.argv.slice(2);`,
    `let stdin = "";`,
    `try { stdin = await Bun.stdin.text(); } catch {}`,
    `if (dir) {`,
    `  try { fs.writeFileSync(path.join(dir, "claude-args.json"), JSON.stringify(argv)); } catch {}`,
    `  try { fs.writeFileSync(path.join(dir, "claude-stdin.txt"), stdin); } catch {}`,
    `}`,
    `process.stdout.write("the answer\\n");`,
  ].join("\n"));
});
afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });

function run(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync("bun", [SCRIPT, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ""}`,
      HARNESS_LOGS_DIR: LOGS,
      NIRVANA_HOST_RUNTIME: "claude-code",
      NO_COLOR: "1",
      FAKE_CAPTURE_DIR: CAP,
      ...env,
    },
    cwd: TMP,
  });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("who may open one", () => {
  test.each(["employee", "agent-x", "planner", "business", "exec"])(
    "a %s cannot open one",
    (role) => {
      const { code, err } = run(["--quiet", "hello"], { NIRVANA_DISPATCH_ROLE: role });
      expect(code).not.toBe(0);
      expect(err).toContain("dispatch refused");
    },
  );

  // The quota itself, and what a call inside one does: runtime-calls.e2e.test.ts.
  test.each(["squad", "solo"])("a %s with no quota cannot: the engine opens one as it starts the work", (role) => {
    const env = { NIRVANA_DISPATCH_ROLE: role, NIRVANA_RUN_WORKSPACE: TMP, NIRVANA_RUNTIME_CALLS_DB: path.join(TMP, "calls.sqlite") };
    const { code, err } = run(["--quiet", "--runtime=claude-code", "--piece=x", "hello"], env);
    expect(code).toBe(3);
    expect(err).toContain("this run has no quota");
  });

  test("the operator's own session can", () => {
    const { code, out } = run(["--quiet", "hello"]);
    expect(code).toBe(0);
    expect(out.trim()).toBe("the answer");
  });
});

describe("it never pretends to be a deliverable", () => {
  test("the no-gate notice is printed, on stderr so a pipe stays clean", () => {
    const { out, err } = run(["hello"]);
    expect(out.trim()).toBe("the answer");
    expect(err).toContain("passed no quality gate");
    expect(err).toContain("nrv dispatch");
    expect(out).not.toContain("quality gate");
  });

  test("--quiet drops the notice but never the answer", () => {
    const { out, err } = run(["--quiet", "hello"]);
    expect(out.trim()).toBe("the answer");
    expect(err).not.toContain("passed no quality gate");
  });

  test("--json reports gate: null rather than omitting the question", () => {
    const { code, out } = run(["--json", "hello"]);
    expect(code).toBe(0);
    const v = JSON.parse(out);
    expect(v).toMatchObject({ ok: true, runtime: "claude-code", result: expect.stringContaining("the answer") });
    expect(v.gate).toBeNull();
    expect(v).toHaveProperty("cost_usd");
    expect(v).toHaveProperty("duration_ms");
  });
});

describe("it leaves a trace", () => {
  test("an errand is recorded with its runtime and size, and never with its prompt", () => {
    run(["--quiet", "a secret question about acquisitions"]);
    const day = new Date().toISOString().slice(0, 10);
    const file = path.join(LOGS, day, "audit.jsonl");
    expect(fs.existsSync(file)).toBe(true);
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const ev = lines.reverse().find((e) => (e.event ?? e.type ?? "").includes("x_exec_passthrough"));
    expect(ev).toBeDefined();
    expect(ev.runtime).toBe("claude-code");
    expect(ev.prompt_chars).toBe("a secret question about acquisitions".length);
    expect(JSON.stringify(ev)).not.toContain("acquisitions");
  });
});

describe("the arguments", () => {
  test("a repeated word survives: the prompt is parsed by index, not by value", () => {
    // `indexOf` would have matched the second "codex" against the --runtime
    // flag and eaten a word out of the middle of the question. Asserted on what
    // the CLI actually RECEIVED — an earlier version of this test watched
    // stderr for "unknown runtime" and went red on a CI runner that exports
    // USE_BAZEL_FALLBACK_VERSION, which says nothing about the parser.
    const { code } = run(["--quiet", "--runtime", "claude-code", "compare", "codex", "and", "codex"]);
    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(CAP, "claude-stdin.txt"), "utf8")).toContain("compare codex and codex");
  });

  test("an unknown runtime is refused as bad usage, never substituted", () => {
    const { code, err } = run(["--runtime=not-a-runtime", "hello"]);
    expect(code).toBe(4);
    expect(err).toContain("unknown runtime");
  });

  test("no prompt and no stdin is usage, and the usage says where to go for a deliverable", () => {
    const { code, err } = run([]);
    expect(code).toBe(4);
    expect(err).toContain("nrv dispatch --auto --exec");
  });

  test("--help prints and exits 0: asking what a command does is not a usage error", () => {
    const { code, err } = run(["--help"]);
    expect(code).toBe(0);
    expect(err).toContain("No persona, no outputs directory, no quality gate");
  });

  test("a usage error still exits 4, so the two are told apart", () => {
    expect(run([]).code).toBe(4);
  });
});

describe("--model and --effort: for this call only", () => {
  const claudeArgs = (): string[] => JSON.parse(fs.readFileSync(path.join(CAP, "claude-args.json"), "utf8"));
  const after = (argv: string[], flag: string) => argv[argv.indexOf(flag) + 1];
  const clear = () => fs.rmSync(path.join(CAP, "claude-args.json"), { force: true });

  test("both forms reach the runtime, over NIRVANA_MODEL and NIRVANA_EFFORT", () => {
    for (const args of [["--model=fable", "--effort=xhigh"], ["--model", "fable", "--effort", "XHIGH"]]) {
      clear();
      const { code } = run(["--quiet", "--runtime=claude-code", ...args, "hello"], { NIRVANA_MODEL: "opus", NIRVANA_EFFORT: "low" });
      expect(code).toBe(0);
      const argv = claudeArgs();
      expect(after(argv, "--model"), argv.join(" ")).toBe("fable");
      expect(after(argv, "--effort"), argv.join(" ")).toBe("xhigh");
    }
  });

  test("without them the pins still decide", () => {
    clear();
    expect(run(["--quiet", "--runtime=claude-code", "hello"], { NIRVANA_MODEL: "opus", NIRVANA_EFFORT: "low" }).code).toBe(0);
    expect(after(claudeArgs(), "--effort")).toBe("low");
  });

  test("an effort that is not a level is refused before anything runs", () => {
    clear();
    const { code, err } = run(["--runtime=claude-code", "--effort=altissimo", "hello"]);
    expect(code).toBe(4);
    expect(err).toContain("--effort must be one of low | medium | high | xhigh | max");
    expect(fs.existsSync(path.join(CAP, "claude-args.json"))).toBe(false);
  });

  test("an empty --model is usage", () => {
    expect(run(["--runtime=claude-code", "--model=", "hello"]).code).toBe(4);
  });

  // The installed command: the bash wrapper on macOS and Linux, nrv.ts on Windows.
  test("the installed commands hand both flags to exec", () => {
    const skills = path.join(import.meta.dir, "..", "..");
    const env = {
      ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ""}`, HARNESS_LOGS_DIR: LOGS,
      NIRVANA_HOST_RUNTIME: "claude-code", NO_COLOR: "1", FAKE_CAPTURE_DIR: CAP, NIRVANA_SKILLS_DIR: skills,
    };
    const ways: string[][] = [[process.execPath, path.join(skills, "harness", "scripts", "nrv.ts")]];
    if (process.platform !== "win32") ways.push(["bash", path.join(path.dirname(skills), "bin", "nrv")]);
    for (const [cmd, entry] of ways) {
      clear();
      const r = spawnSync(cmd, [entry, "exec", "--quiet", "--runtime=claude-code", "--model=fable", "--effort=high", "hello"], { encoding: "utf8", env, cwd: TMP, timeout: 60_000 });
      expect(r.status, r.stderr).toBe(0);
      expect(after(claudeArgs(), "--model")).toBe("fable");
      expect(after(claudeArgs(), "--effort")).toBe("high");
    }
  }, 60_000);
});

// ── another runtime, as itself: work in this folder, its session, a job ──────
// A fake `muse` that speaks Muse Code's event stream: it records its argv, and
// with --yolo (the work mode) it writes a file into its working folder the way
// Muse's image tool saves under generated_images/. A resume reads as a
// continued session unless FAKE_MUSE_LOST says the session was gone.
const JOBS_DB = path.join(TMP, "state", "jobs.db");
beforeAll(() => {
  writeFakeCli(BIN, "muse", [
    `import * as fs from "node:fs";`,
    `import * as path from "node:path";`,
    `const argv = Bun.argv.slice(2);`,
    `const dir = process.env.FAKE_CAPTURE_DIR;`,
    `if (dir) { try { fs.writeFileSync(path.join(dir, "muse-args.json"), JSON.stringify(argv)); } catch {} }`,
    `const at = argv.indexOf("--session-id");`,
    `const sid = at >= 0 ? argv[at + 1] : "no-session";`,
    `const resumed = Boolean(process.env.FAKE_MUSE_RESUMED);`,
    `if (argv.includes("--yolo")) { fs.mkdirSync("generated_images", { recursive: true }); fs.writeFileSync(path.join("generated_images", "octopus.png"), "png"); }`,
    `const ev = (payload_type, payload) => console.log(JSON.stringify({ stream: { kind: "session", id: sid }, payload_type, payload }));`,
    `ev("run.model.configured", { model_id: "muse-spark-1.3", source: resumed && !process.env.FAKE_MUSE_LOST ? "replay" : "startup" });`,
    `ev("task.lifecycle.proposed", { task_id: "t1", event: { task_kind: "model.meta.response" } });`,
    `ev("task.lifecycle.started", { task_id: "t1" });`,
    `ev("run.output.delta", { text: "saved generated_images/octopus.png" });`,
    `ev("run.terminal.completed", { terminal: "completed", text: "saved generated_images/octopus.png" });`,
  ].join("\n"));
});

const museArgs = (): string[] => JSON.parse(fs.readFileSync(path.join(CAP, "muse-args.json"), "utf8"));

describe("handing work to another runtime", () => {
  test("without --work it answers and acts on nothing: no autonomy flag reaches the runtime", () => {
    const dir = fs.mkdtempSync(path.join(TMP, "plain-"));
    const r = spawnSync("bun", [SCRIPT, "--quiet", "--runtime=muse-code", "describe an octopus"], {
      encoding: "utf8", cwd: dir,
      env: { ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ""}`, HARNESS_LOGS_DIR: LOGS, NO_COLOR: "1", FAKE_CAPTURE_DIR: CAP },
    });
    expect(r.status).toBe(0);
    expect(museArgs()).not.toContain("--yolo");
    expect(fs.existsSync(path.join(dir, "generated_images"))).toBe(false);
  });

  test("--work lets it act in the caller's folder, and the file is there for the caller to carry on with", () => {
    const dir = fs.mkdtempSync(path.join(TMP, "work-"));
    const r = spawnSync("bun", [SCRIPT, "--json", "--runtime=muse-code", "--work", "make an image of an octopus"], {
      encoding: "utf8", cwd: dir,
      env: { ...process.env, PATH: `${BIN}${path.delimiter}${process.env.PATH ?? ""}`, HARNESS_LOGS_DIR: LOGS, NO_COLOR: "1", FAKE_CAPTURE_DIR: CAP },
    });
    expect(r.status).toBe(0);
    expect(museArgs()).toContain("--yolo");
    expect(fs.existsSync(path.join(dir, "generated_images", "octopus.png"))).toBe(true);
    const v = JSON.parse(r.stdout);
    expect(v.result).toBe("saved generated_images/octopus.png");
    expect(typeof v.session_id).toBe("string");
    expect(v.gate).toBeNull();
  });

  test("the operator's headless_skip_permissions=0 still holds with --work", () => {
    run(["--quiet", "--runtime=muse-code", "--work", "make an image"], { NIRVANA_HEADLESS_SKIP_PERMISSIONS: "0" });
    expect(museArgs()).not.toContain("--yolo");
  });

  test("--session goes back to that session, and a session the runtime no longer has is said so", () => {
    const back = JSON.parse(run(["--json", "--runtime=muse-code", "--session=0b4f-session", "now a blue background"], { FAKE_MUSE_RESUMED: "1" }).out);
    expect(museArgs().join(" ")).toContain("--session-id 0b4f-session");
    expect(back.session_id).toBe("0b4f-session");
    expect(back.resume_lost).toBe(false);
    const lost = JSON.parse(run(["--json", "--runtime=muse-code", "--session=0b4f-session", "now a blue background"], { FAKE_MUSE_RESUMED: "1", FAKE_MUSE_LOST: "1" }).out);
    expect(lost.resume_lost).toBe(true);
    expect(lost.warnings.join(" ")).toContain("resume failed");
  });

  test("every run says how to continue its session, and work is never called checked", () => {
    const { err } = run(["--runtime=muse-code", "--work", "make an image"]);
    expect(err).toMatch(/session \S+: continue it with nrv exec --runtime=muse-code --work --session=\S+/);
    expect(err).toContain("nothing checked what it made in this folder");
    expect(err).not.toContain("produced no artifact");
  });

  test("an empty --session is usage", () => {
    expect(run(["--session=", "hello"]).code).toBe(4);
  });
});

describe("--detach: work longer than the caller's command limit", () => {
  const JOB = path.join(import.meta.dir, "..", "scripts", "job.ts");
  const env = { NIRVANA_JOB_DB: JOBS_DB };

  test("prints a job id at once; nrv job wait hands back the answer, and the prompt is kept nowhere", () => {
    const started = run(["--runtime=muse-code", "--work", "--detach", "a confidential octopus for the acquisition deck"], env);
    expect(started.code).toBe(0);
    const id = started.out.trim();
    expect(id).toMatch(/^job-\d{8}-\d{6}-[0-9a-f]{6}$/);
    const w = spawnSync("bun", [JOB, "wait", id, "--timeout", "60", "--json"], { encoding: "utf8", env: { ...process.env, ...env }, cwd: TMP });
    expect(w.status).toBe(0);
    const v = JSON.parse(w.stdout);
    expect(v.result.result).toBe("saved generated_images/octopus.png");
    expect(v.job.state).toBe("answered");
    expect(v.job.command.join(" ")).not.toContain("acquisition");
    expect(v.job.command.join(" ")).toContain("--work");
    const jobsDir = path.dirname(v.job.log_file);
    expect(fs.readdirSync(jobsDir).filter((f) => f.endsWith(".prompt.md"))).toEqual([]);
    expect(fs.readFileSync(JOBS_DB).toString("latin1")).not.toContain("acquisition");
    const text = spawnSync("bun", [JOB, "status", id], { encoding: "utf8", env: { ...process.env, ...env }, cwd: TMP });
    expect(text.stdout).toContain("saved generated_images/octopus.png");
    expect(text.stdout).toContain("session:");
  });

  test("a dispatched role cannot start one either: refused before any job exists", () => {
    const before = fs.existsSync(JOBS_DB) ? fs.readFileSync(JOBS_DB).length : 0;
    const r = run(["--runtime=muse-code", "--detach", "hello"], { ...env, NIRVANA_DISPATCH_ROLE: "employee" });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("dispatch refused");
    expect(r.out.trim()).toBe("");
    expect(fs.existsSync(JOBS_DB) ? fs.readFileSync(JOBS_DB).length : 0).toBe(before);
  });
});

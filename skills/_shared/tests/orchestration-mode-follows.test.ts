// orchestration-mode-follows.test.ts — `orchestrator.mode` reaches the agents.
// A project's AGENTS.md (and a CLAUDE.md or GEMINI.md it keeps) say the mode they were written
// for; changed later, the choice used to reach Antigravity alone. A project's
// own choice rewrites the engine's note in those files, and where a file and
// the mode in force differ, the session hook tells Claude Code and Codex.
// Hermetic: temp folders, no agent program.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnBudgetMs } from "../../harness/tests/helpers/test-budgets.ts";
import { writeProjectContract } from "../lib/project-contract.ts";
import { sessionStartContext, writtenMode } from "../scripts/gemini-session-start.ts";

const SKILLS = path.join(import.meta.dir, "..", "..");
const HOOK = path.join(SKILLS, "_shared", "scripts", "gemini-session-start.ts");
const CONFIG = path.join(SKILLS, "harness", "scripts", "config.ts");
const FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];
const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-mode-")));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));

let home: string;
let project: string;
let turn = 0;

/** A temp home and nothing of this machine's own choices or of a session the suite runs in. */
const env = (extra: Record<string, string> = {}) => {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("NIRVANA_")));
  return { ...clean, HOME: home, USERPROFILE: home, NIRVANA_HOME: home, NO_COLOR: "1", ...extra } as Record<string, string>;
};
const forEvery = (mode: string | null) => fs.writeFileSync(path.join(home, ".nirvana", "config.yaml"), mode ? `orchestrator:\n  mode: ${mode}\n` : "");
const read = (name: string) => fs.readFileSync(path.join(project, name), "utf8");
const written = () => FILES.map((name) => writtenMode(project, name));
const config = (...args: string[]) => spawnSync(process.execPath, [CONFIG, ...args], { cwd: project, encoding: "utf8", env: env() });
const hook = (args: string[], extra: Record<string, string> = {}, cwd = project) =>
  spawnSync(process.execPath, [HOOK, ...args], { cwd: R, encoding: "utf8", input: JSON.stringify({ session_id: "s", cwd, workspacePaths: [cwd], hook_event_name: "SessionStart", source: "startup" }), env: env(extra) });
const told = (runtime: string) => sessionStartContext(project, runtime, env());

beforeEach(() => {
  const at = path.join(R, String(++turn));
  home = path.join(at, "home");
  project = path.join(at, "project");
  fs.mkdirSync(path.join(home, ".nirvana"), { recursive: true });
  fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
  fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), JSON.stringify({ project_id: "prj_1" }));
});

describe("a project's own choice rewrites the engine's note in its files", () => {
  test("there and back, with the person's lines kept and a file without the note left alone", () => {
    writeProjectContract(project, "on-demand");
    // A CLAUDE.md the project keeps, with the note an earlier engine wrote in it.
    fs.writeFileSync(path.join(project, "CLAUDE.md"), `# Mine\nKEEP-ABOVE\n\n${read("AGENTS.md")}\nKEEP-BELOW\n`);
    fs.writeFileSync(path.join(project, "GEMINI.md"), "# Only mine\n");

    const set = config("set", "orchestrator.mode", "always", "--project");
    expect(set.status, set.stderr).toBe(0);
    expect(written()).toEqual(["always", "always", null]);
    expect(read("GEMINI.md")).toBe("# Only mine\n");
    expect(read("CLAUDE.md")).toContain("you are the orchestrator");
    expect(read("CLAUDE.md")).not.toContain("installed, out of the way");

    const back = config("unset", "orchestrator.mode", "--project");
    expect(back.status, back.stderr).toBe(0);
    expect(written()).toEqual(["on-demand", "on-demand", null]);
    for (const kept of ["KEEP-ABOVE", "KEEP-BELOW"]) expect(read("CLAUDE.md")).toContain(kept);
    expect(read("CLAUDE.md")).not.toContain("you are the orchestrator");
  }, spawnBudgetMs(2));

  test("taken back, the files say every project's choice", () => {
    writeProjectContract(project, "on-demand");
    // Only AGENTS.md is made: every runtime reads it.
    for (const f of ["CLAUDE.md", "GEMINI.md"]) expect(fs.existsSync(path.join(project, f))).toBe(false);
    forEvery("always");
    expect(config("set", "orchestrator.mode", "on-demand", "--project").status).toBe(0);
    expect(written()).toEqual(["on-demand", null, null]);
    expect(config("unset", "orchestrator.mode", "--project").status).toBe(0);
    expect(written()).toEqual(["always", null, null]);
  }, spawnBudgetMs(2));

  test("a choice for every project, and any other setting, change no file", () => {
    writeProjectContract(project, "on-demand");
    const before = read("AGENTS.md");
    const every = config("set", "orchestrator.mode", "always", "--global");
    expect(every.stdout).toContain("from their next session");
    expect(config("set", "library.scope", "merge", "--project").status).toBe(0);
    expect(read("AGENTS.md")).toBe(before);
  }, spawnBudgetMs(2));
});

describe("Claude Code and Codex are told at the start of a session", () => {
  test("where the file says another mode than the one in force, and only there", () => {
    writeProjectContract(project, "on-demand");
    expect([told("claude-code"), told("codex")]).toEqual(["", ""]);

    forEvery("always");
    for (const runtime of ["claude-code", "codex"]) {
      expect(told(runtime)).toContain("It replaces what AGENTS.md");
      expect(told(runtime)).toContain("Nirvana-OS is the orchestrator in this project.");
    }

    writeProjectContract(project, "always");
    expect([told("claude-code"), told("codex")]).toEqual(["", ""]);
    forEvery(null);
    expect(told("claude-code")).toContain("It replaces what AGENTS.md");
    expect(told("claude-code")).toContain("stays out of the way");
  });

  test("Claude Code is told of the CLAUDE.md a project keeps, which it reads in place of AGENTS.md", () => {
    fs.writeFileSync(path.join(project, "CLAUDE.md"), "# Mine\n");
    writeProjectContract(project, "on-demand");
    expect(read("CLAUDE.md")).toContain("nirvana-os:on-demand-contract:v4");
    forEvery("always");
    expect(told("claude-code")).toContain("It replaces what CLAUDE.md");
    expect(told("codex")).toContain("It replaces what AGENTS.md");
  });

  test("a project whose file holds no note: always is told, on demand is not", () => {
    fs.writeFileSync(path.join(project, "CLAUDE.md"), "# Mine\n");
    expect(told("claude-code")).toBe("");
    forEvery("always");
    expect(told("claude-code")).toContain("Nirvana-OS is the orchestrator in this project.");
    expect(told("claude-code")).not.toContain("It replaces");
  });

  test("outside a project nothing is said", () => {
    forEvery("always");
    expect(sessionStartContext(home, "claude-code", env())).toBe("");
  });

  test("the hook answers as both runtimes read it, from a folder inside the project too", () => {
    writeProjectContract(project, "on-demand");
    forEvery("always");
    fs.mkdirSync(path.join(project, "src"));
    const { hookSpecificOutput } = JSON.parse(hook(["--session", "codex"], {}, path.join(project, "src")).stdout);
    expect(hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(hookSpecificOutput.additionalContext).toContain("It replaces what AGENTS.md");
    expect(JSON.parse(hook(["--agy"]).stdout).injectSteps[0].ephemeralMessage).toContain("It replaces what AGENTS.md");
  }, spawnBudgetMs(2));

  test("silent for a worker the engine started, and where the host app instructs the agent itself", () => {
    writeProjectContract(project, "on-demand");
    forEvery("always");
    for (const args of [["--session", "claude-code"], ["--agy"]]) {
      for (const extra of [{ NIRVANA_DISPATCH_DEPTH: "1" }, { NIRVANA_HOST_INSTRUCTIONS: "1" }]) {
        const answer = hook(args, extra as unknown as Record<string, string>);
        expect([answer.status, answer.stdout]).toEqual([0, ""]);
      }
    }
  }, spawnBudgetMs(4));
});

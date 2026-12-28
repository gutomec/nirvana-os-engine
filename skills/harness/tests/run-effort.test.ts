// The effort of one run: its workers take it, whoever checks the work does not,
// and what failed is done again with more thought.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { correctionEffort } from "../../_shared/lib/host-agent-driver.ts";
import { effortAbove, runEffort } from "../../_shared/lib/system-model.ts";
import { slowCommandNote, slowCommandsDirective } from "../../_shared/lib/slow-commands.ts";
import { runChoice } from "../lib/agentic-router.ts";
import { runEffortRecord } from "../lib/run-session.ts";
import { workPlanToPlan } from "../lib/work-plan.ts";
import { nodeOptionsOf, validatePlanFile } from "../scripts/multi-target.ts";
import { restoreEnv } from "./helpers/env.ts";

const saved = { ...process.env };
const home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-run-effort-"));
beforeEach(() => {
  for (const k of ["NIRVANA_EFFORT", "NIRVANA_RUN_EFFORT", "NIRVANA_PROFILE", "NIRVANA_ROUTING_RUNS_ON", "CLAUDE_EFFORT", "CODEX_THREAD_ID", "NIRVANA_HOST_RUNTIME"]) delete process.env[k];
  process.env.NIRVANA_HOME = home;
});
afterEach(() => restoreEnv(saved));

describe("effort of a correction", () => {
  const at = (run: string | null, usual: string | null, again: boolean, runtime = "claude-code") => {
    if (run) process.env.NIRVANA_RUN_EFFORT = run; else delete process.env.NIRVANA_RUN_EFFORT;
    if (usual) process.env.NIRVANA_EFFORT = usual; else delete process.env.NIRVANA_EFFORT;
    return correctionEffort(runtime, again);
  };

  test("work made at a lowered effort is corrected at the usual one, then one level up", () => {
    expect([at("low", "medium", false), at("low", "medium", true)]).toEqual(["medium", "high"]);
    expect([at("low", null, false), at("low", null, true)]).toEqual(["medium", "high"]);
  });
  test("with nothing lowered the first correction is as it was, and the next goes one level up", () => {
    expect([at(null, "medium", false), at(null, "medium", true)]).toEqual([undefined, "high"]);
    expect([at("high", "medium", false), at("high", "medium", true)]).toEqual([undefined, "xhigh"]);
  });
  test("it never climbs to max by itself, never goes down, and is not guessed", () => {
    expect([effortAbove("xhigh"), effortAbove("max")]).toEqual(["xhigh", "max"]);
    expect(at(null, null, true)).toBeUndefined();
    expect(at("low", "medium", true, "opencode")).toBeUndefined();
  });
});

test("the session record keeps it for the revisions", () => {
  expect(runEffortRecord()).toEqual({});
  process.env.NIRVANA_RUN_EFFORT = "low";
  expect([runEffortRecord(), runEffort({ NIRVANA_RUN_EFFORT: "loud" })]).toEqual([{ run_effort: "low" }, null]);
});

test("a dispatch refuses an effort that does not exist", () => {
  const r = spawnSync("bun", [path.join(import.meta.dir, "..", "scripts", "dispatch.ts"), "--agent-x", "x", "--effort", "huge", "--exec"], { encoding: "utf8", cwd: home, env: { ...process.env, NIRVANA_HOME: home } });
  expect(r.status).not.toBe(0);
  expect(r.stdout + r.stderr).toContain("--effort must be one of low | medium | high | xhigh | max");
});

test("a part of a plan names its own, and one that does not exist is refused", () => {
  const plan = (effort: string) => workPlanToPlan({ work: "w", request: "Draw the brand and build its page.", parts: [{ id: "part-brand", agent: true, brief: "Draw the brand.", effort }, { id: "part-page", agent: true, brief: "Build the page." }] }, () => "");
  expect(nodeOptionsOf(plan("low").plan!)).toMatchObject({ "part-brand": { effort: "low" } });
  expect(validatePlanFile(plan("huge").plan).issues.map((i) => i.path)).toEqual(["/graph/nodes/1/payload/effort"]);
});

describe("slow commands", () => {
  const ran = (duration_ms: number, command = "bun test", more = {}) => slowCommandNote({ tool_name: "Bash", tool_input: { command, ...more }, duration_ms });
  test("a word after one that took long, and none after a quick one or one that waits for others", () => {
    expect(ran(95_000)).toContain("That command took 95 s.");
    expect(ran(95_000)).toContain("keep every check the work needs");
    for (const quiet of [ran(4_000), ran(95_000, "nrv job wait job_1"), ran(95_000, "bun test", { run_in_background: true }), slowCommandNote({ tool_name: "Read", duration_ms: 95_000 }), slowCommandNote({})]) expect(quiet).toBe("");
  });
  test("a small computer is told to run them one after the other", () => {
    expect(slowCommandsDirective(3)).toContain("up to 3 of them at the same time");
    expect(slowCommandsDirective(1)).toContain("one after the other");
  });
});

describe("where the engine's own choices run", () => {
  const work = { runtime: "claude-code", prompt: "who?", cwd: home } as never;
  const run = (fails: string[] = []) => {
    const ran: string[] = [];
    return { ran, run: (o: any) => { ran.push(`${o.runtime}${o.model ? `:${o.model}` : ""}`); const ok = !fails.includes(o.runtime); return { ok, runtime: o.runtime, costUsd: 0.5, error: ok ? undefined : "not signed in" } as any; } };
  };
  test("on the program of the work, unless the person named another", () => {
    const usual = run();
    runChoice(usual.run, work, () => true);
    process.env.NIRVANA_ROUTING_RUNS_ON = "agy:gemini-3.1:fast";
    runChoice(usual.run, work, () => true);
    expect(usual.ran).toEqual(["claude-code", "antigravity-cli:gemini-3.1:fast"]);
  });
  test("one not installed is skipped, and one that gives no answer costs no work", () => {
    process.env.NIRVANA_ROUTING_RUNS_ON = "antigravity-cli";
    const absent = run(), failing = run(["antigravity-cli"]);
    runChoice(absent.run, work, () => false);
    expect(absent.ran).toEqual(["claude-code"]);
    expect(runChoice(failing.run, work, () => true)).toMatchObject({ ok: true, runtime: "claude-code", costUsd: 1 });
    expect(failing.ran).toEqual(["antigravity-cli", "claude-code"]);
  });
});

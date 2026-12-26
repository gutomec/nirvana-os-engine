// runtime-report.test.ts — what `nrv doctor` says each runtime would get.
//
// The doctor used to say one sentence about effort for every runtime: that it
// reached claude, codex and muse and no other. agy had taken `--effort` for
// weeks while `nrv exec` dropped it with a warning, and nothing in the report
// showed it. Each installed runtime now has a line with its version and the
// model and effort a dispatch started now passes it, or that it takes none.
// Fake CLIs on a temp PATH, an empty engine home; no model is called.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { restoreEnv } from "./helpers/env.ts";
import { __testables } from "../../_shared/lib/host-agent-driver.ts";
import { probeVersion, runtimeReport, runtimeReportNote } from "../lib/runtime-report.ts";

const saved = { ...process.env };
const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-rt-report-")));
const BIN = path.join(TMP, "bin");
const HOME = path.join(TMP, "home");
fs.mkdirSync(HOME, { recursive: true });

const version = (text: string) => [`if (Bun.argv.includes("--version")) console.log(${JSON.stringify(text)});`].join("\n");
writeFakeCli(BIN, "claude", version("9.9.9 (Claude Code)"));
writeFakeCli(BIN, "codex", version("codex-cli 0.999.0"));
writeFakeCli(BIN, "agy", version("1.6.4"));
writeFakeCli(BIN, "opencode", version("opencode v9"));
writeFakeCli(BIN, "slowcli", "await Bun.sleep(5000);");

const installed = ["claude-code:claude", "codex:codex", "antigravity-cli:agy", "opencode:opencode"].map((pair) => {
  const [name, cli] = pair.split(":");
  return { name, cli, path: path.join(BIN, cli) };
});

beforeEach(() => {
  for (const k of ["NIRVANA_MODEL", "NIRVANA_EFFORT", "NIRVANA_PROFILE", "CLAUDE_EFFORT", "CODEX_THREAD_ID", "CODEX_HOME", "NIRVANA_HOST_RUNTIME"]) delete process.env[k];
  process.env.NIRVANA_HOME = HOME;
  process.env.PATH = `${BIN}${path.delimiter}${saved.PATH ?? ""}`;
});
afterEach(() => { __testables.setAgyTakesEffort(null); restoreEnv(saved); });
afterAll(() => { fs.rmSync(TMP, { recursive: true, force: true }); });

const row = (rows: Awaited<ReturnType<typeof runtimeReport>>, name: string) => rows.find((r) => r.name === name)!;

describe("each runtime's line", () => {
  test("nothing pinned: each runs on its own model and effort, and says its version", async () => {
    __testables.setAgyTakesEffort(true);
    const rows = await runtimeReport(installed);
    expect(row(rows, "claude-code").version).toBe("9.9.9 (Claude Code)");
    for (const r of rows) {
      expect(r.model, r.name).toBeNull();
      expect(r.effort, r.name).toBeNull();
    }
    expect(runtimeReportNote(row(rows, "claude-code"))).toContain("model: none, the program's own · effort: none, the program's own");
  }, 30_000);

  test("pins reach the runtimes that take them, and the rest say what is not passed", async () => {
    process.env.NIRVANA_MODEL = "fable";
    process.env.NIRVANA_EFFORT = "high";
    __testables.setAgyTakesEffort(false);
    const rows = await runtimeReport(installed);
    const claude = row(rows, "claude-code");
    expect([claude.model, claude.model_source, claude.effort, claude.effort_source]).toEqual(["fable", "pin", "high", "pin"]);
    // codex passes no Claude model: the pin is named as dropped.
    const codex = row(rows, "codex");
    expect([codex.model, codex.model_dropped, codex.effort]).toEqual([null, "fable", "high"]);
    expect(runtimeReportNote(codex)).toContain("the pin fable is not one of its models");
    // An agy without --effort: asked, not passed.
    const agy = row(rows, "antigravity-cli");
    expect([agy.effort, agy.effort_taken, agy.effort_not_passed]).toEqual([null, false, "high"]);
    expect(runtimeReportNote(agy)).toContain("effort: not taken by this version (high asked, not passed)");
    // opencode takes neither.
    const oc = row(rows, "opencode");
    expect([oc.model_taken, oc.effort_taken]).toEqual([false, false]);
    expect(runtimeReportNote(oc)).toContain("model: not taken by this runtime");
  }, 30_000);

  test("an agy that lists --effort gets the pinned effort", async () => {
    process.env.NIRVANA_EFFORT = "low";
    __testables.setAgyTakesEffort(true);
    const agy = row(await runtimeReport(installed), "antigravity-cli");
    expect([agy.effort, agy.effort_source, agy.effort_taken]).toEqual(["low", "pin", true]);
  }, 30_000);

  test("a CLI that does not answer --version in time is reported, not waited for", async () => {
    const t = Date.now();
    expect(await probeVersion("slowcli", 500)).toBeNull();
    expect(Date.now() - t).toBeLessThan(4000);
  }, 30_000);
});

// The installed command: the bash wrapper on macOS and Linux, nrv.ts on Windows.
describe("nrv doctor --json", () => {
  test("carries one row per installed runtime through both installed commands", () => {
    const skills = path.join(import.meta.dir, "..", "..");
    const env = { ...process.env, NIRVANA_SKILLS_DIR: skills, NIRVANA_EFFORT: "medium", NO_COLOR: "1" };
    const ways: string[][] = [[process.execPath, path.join(skills, "harness", "scripts", "nrv.ts")]];
    if (process.platform !== "win32") ways.push(["bash", path.join(path.dirname(skills), "bin", "nrv")]);
    for (const [cmd, entry] of ways) {
      const r = spawnSync(cmd, [entry, "doctor", "--json"], { encoding: "utf8", env, cwd: TMP, timeout: 90_000 });
      const out = JSON.parse(r.stdout);
      const claude = out.runtimes.find((x: { name: string }) => x.name === "claude-code");
      expect(path.basename(path.dirname(claude.path))).toBe("bin");
      expect([claude.version, claude.effort]).toEqual(["9.9.9 (Claude Code)", "medium"]);
      expect(out.checks.find((c: { name: string }) => c.name === "runtime: claude-code").note).toContain("effort: medium (pinned)");
    }
  }, 120_000);
});

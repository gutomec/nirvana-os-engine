// judge-check.test.ts — `nrv doctor --judge`: one short call to the quality judge
// on each runtime, read from the gate's own answer. A stand-in gate answers
// here, so no model is called.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { changedSince, checkJudge, CHECK_PAGE, readCheckVerdict, readRecord, releaseLock, takeLock, writeRecord, type JudgeCheck } from "../lib/judge-check.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
const temp = (prefix: string) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); roots.push(d); return d; };

/** The gate's batch answer on page.md, as quality-gate.ts prints it. */
function gateAnswer(runtime: string, how: "ok" | "pass" | "no_verdict" | "quota" | "other"): string {
  if (how === "quota") return JSON.stringify({ mode: "batch", verdicts: {}, judge_unavailable: { reason: "quota", reset_at: "2026-12-18T03:00:00Z", hint: "weekly limit" } });
  const judged = how === "ok" || how === "pass" || how === "other";
  const verdict = judged
    ? { status: how === "pass" ? "PASS" : "FAIL", mode: "judge", score: how === "pass" ? 92 : 19, rubric: "prose_longform", judge_runtime: how === "other" ? "claude-code" : runtime,
        results: [{ name: "prose_longform", passed: how === "pass", score: how === "pass" ? 92 : 19 }, { name: "secret-leak", passed: true, score: 1 }] }
    : { status: "FAIL", mode: "heuristic", score: 40, results: [{ name: "correctness", passed: false, score: 0.4 }],
        judge_no_verdict: { reasons: ["prose_longform: the judge gave no usable verdict (call_failed)"] } };
  return JSON.stringify({ mode: "batch", verdicts: { "page.md": verdict } }, null, 2);
}

describe("reading the gate's answer", () => {
  test("the runtime's judge failed the wrong page: it answers", () => {
    expect(readCheckVerdict(gateAnswer("codex", "ok"), 0, "codex")).toEqual({ status: "ok", reason: "failed the wrong page (score 19)" });
  });
  test("the judge gave no verdict: the offline rules would decide, and why is kept", () => {
    const r = readCheckVerdict(gateAnswer("codex", "no_verdict"), 0, "codex");
    expect(r.status).toBe("no_verdict");
    expect(r.reason).toContain("call_failed");
  });
  test("a judge that passes a page contradicting the brief is not reading it", () => {
    expect(readCheckVerdict(gateAnswer("codex", "pass"), 0, "codex").status).toBe("passed_wrong_page");
  });
  test("a judge that ran on another runtime did not check this one", () => {
    expect(readCheckVerdict(gateAnswer("codex", "other"), 0, "codex")).toMatchObject({ status: "other_runtime", reason: "the judge ran on claude-code, not on codex" });
  });
  test("out of quota is said apart, and an answer that is not JSON is an error", () => {
    expect(readCheckVerdict(gateAnswer("codex", "quota"), 0, "codex").status).toBe("quota");
    expect(readCheckVerdict("Usage: bun quality-gate.ts", 2, "codex")).toMatchObject({ status: "error" });
  });
});

/** A stand-in gate: answers by FAKE_GATE_ANSWERS[runtime], records where and how it was called. */
function fakeGate(): { gate: string; calls: string } {
  const dir = temp("nrv-fake-gate-");
  const calls = path.join(dir, "calls.jsonl");
  const gate = path.join(dir, "gate.ts");
  fs.writeFileSync(gate, [
    'import * as fs from "node:fs";',
    `const answer = ${gateAnswer.toString()};`,
    'const runtime = process.env.NIRVANA_AGENT_RUNTIME ?? "";',
    'const how = JSON.parse(process.env.FAKE_GATE_ANSWERS ?? "{}")[runtime] ?? "ok";',
    `fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ runtime, cwd: process.cwd(), args: process.argv.slice(2), page: fs.readFileSync("page.md", "utf8") }) + "\\n");`,
    'console.log(answer(runtime, how));',
  ].join("\n"));
  return { gate, calls };
}
const callsOf = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

describe("one check", () => {
  test("runs the gate in a new folder outside any repository, with the brief and the wrong page, and removes it", async () => {
    const { gate, calls } = fakeGate();
    const check = await checkJudge("codex", { gate, engineVersion: "0.19.36", runtimeVersion: "codex-cli 0.177.3", env: { ...process.env, FAKE_GATE_ANSWERS: "{}" } });
    expect(check).toMatchObject({ runtime: "codex", ok: true, status: "ok", engine_version: "0.19.36", runtime_version: "codex-cli 0.177.3" });
    const [call] = callsOf(calls);
    expect(call.runtime).toBe("codex");
    expect(call.page).toBe(CHECK_PAGE);
    expect(call.args.slice(0, 2)).toEqual(["--batch", "--with-revisions"]);
    // The same folder (macOS spells /var as /private/var in a process's cwd).
    expect(call.cwd.endsWith(path.dirname(call.args[2].slice("--brief-file=".length)))).toBe(true);
    expect(call.args[3]).toBe("page.md");
    expect(spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: os.tmpdir(), encoding: "utf8" }).status).not.toBe(0);
    expect(fs.existsSync(call.cwd)).toBe(false);
  });
});

describe("the record", () => {
  const check = (runtime: string, extra: Partial<JudgeCheck> = {}): JudgeCheck => ({
    runtime, ok: true, status: "ok", reason: "failed the wrong page (score 19)", seconds: 12, runtime_version: "v1", engine_version: "0.19.36", at: "2026-12-17T23:00:00Z", ...extra,
  });
  test("keeps the last check of each runtime, and a new one replaces only its own", () => {
    const file = path.join(temp("nrv-judge-record-"), "judge-check.json");
    writeRecord([check("codex"), check("claude-code")], file);
    writeRecord([check("codex", { ok: false, status: "no_verdict" })], file);
    const record = readRecord(file);
    expect(Object.keys(record).sort()).toEqual(["claude-code", "codex"]);
    expect(record.codex.status).toBe("no_verdict");
  });
  test("a check is due when there was none, or the engine or the runtime changed", () => {
    expect(changedSince(undefined, "0.19.36", "v1")).toBe(true);
    expect(changedSince(check("codex"), "0.19.36", "v1")).toBe(false);
    expect(changedSince(check("codex"), "0.19.37", "v1")).toBe(true);
    expect(changedSince(check("codex"), "0.19.36", "v2")).toBe(true);
  });
  test("one check at a time: a live holder keeps the lock, a dead one does not", () => {
    const lock = path.join(temp("nrv-judge-lock-"), "judge-check.json.lock");
    expect(takeLock(lock)).toBe(true);
    fs.writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: Date.now() }));
    expect(takeLock(lock)).toBe(false);
    fs.writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 7, at: Date.now() }));
    expect(takeLock(lock)).toBe(true);
    releaseLock(lock);
    expect(fs.existsSync(lock)).toBe(false);
  });
});

describe("nrv doctor --judge", () => {
  const script = path.join(import.meta.dir, "..", "scripts", "judge-check.ts");
  // What a Windows child needs to find and start a .cmd launcher: a runtime is
  // found with `where`, which lives in System32, and a .cmd needs PATHEXT and
  // ComSpec; without them every runtime reads as missing.
  const windows = Object.fromEntries(["SystemRoot", "ComSpec", "PATHEXT", "windir"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
  const system = process.platform === "win32" && process.env.SystemRoot ? [path.join(process.env.SystemRoot, "System32")] : ["/usr/bin", "/bin"];
  const envOf = (home: string, gate: string, answers: Record<string, string>): Record<string, string> => ({
    ...windows,
    PATH: [path.join(home, "bin"), path.dirname(process.execPath), ...system].join(path.delimiter),
    HOME: home, NIRVANA_HOME: home, NIRVANA_JUDGE_CHECK_GATE: gate, FAKE_GATE_ANSWERS: JSON.stringify(answers),
  });
  function run(home: string, args: string[], answers: Record<string, string>, gate: string) {
    const bin = path.join(home, "bin");
    for (const [cli, version] of [["claude", "2.1.349 (Claude Code)"], ["codex", "codex-cli 0.177.3"]]) {
      writeFakeCli(bin, cli, `console.log(${JSON.stringify(version)});`);
    }
    const r = spawnSync(process.execPath, [script, "--runtime=claude-code,codex", ...args], { env: envOf(home, gate, answers), encoding: "utf8", timeout: 60_000 });
    return { code: r.status, out: r.stdout, err: r.stderr, json: args.includes("--json") ? JSON.parse(r.stdout) : null };
  }

  test("checks each runtime, keeps the result, and exits 1 when a judge did not answer", () => {
    const home = temp("nrv-judge-cli-");
    const { gate, calls } = fakeGate();
    const first = run(home, ["--json"], { codex: "no_verdict" }, gate);
    expect(first.code).toBe(1);
    expect(first.json.checks.map((c: JudgeCheck) => [c.runtime, c.status]).sort()).toEqual([["claude-code", "ok"], ["codex", "no_verdict"]]);
    expect(callsOf(calls).map((c) => c.runtime).sort()).toEqual(["claude-code", "codex"]);
    expect(readRecord(path.join(home, ".nirvana", "judge-check.json")).codex.runtime_version).toBe("codex-cli 0.177.3");
  }, 60_000);

  test("--if-changed spends nothing when no version changed, and checks again a runtime whose CLI did", () => {
    const home = temp("nrv-judge-cli-");
    const { gate, calls } = fakeGate();
    expect(run(home, ["--json"], {}, gate).code).toBe(0);
    const same = run(home, ["--json", "--if-changed"], {}, gate);
    expect(same.code).toBe(0);
    expect(same.json.checks).toEqual([]);
    expect(callsOf(calls)).toHaveLength(2);
    writeFakeCli(path.join(home, "bin"), "codex", `console.log("codex-cli 0.178.0");`);
    const record = readRecord(path.join(home, ".nirvana", "judge-check.json"));
    expect(record.codex.runtime_version).toBe("codex-cli 0.177.3");
    const after = spawnSync(process.execPath, [script, "--runtime=claude-code,codex", "--json", "--if-changed"], {
      env: envOf(home, gate, {}),
      encoding: "utf8", timeout: 60_000,
    });
    const out = JSON.parse(after.stdout);
    expect(out.checks.map((c: JudgeCheck) => c.runtime)).toEqual(["codex"]);
    expect(out.skipped).toEqual(["claude-code"]);
  }, 60_000);

  // The installed command is the bash wrapper on macOS and Linux and nrv.ts on
  // Windows: 0.19.36 routed --judge only in nrv.ts, so on macOS `nrv doctor
  // --judge` ran the plain doctor. Both are run here, --judge in any place.
  test("nrv doctor --judge reaches the check through both installed commands", () => {
    const home = temp("nrv-judge-cli-");
    fs.mkdirSync(path.join(home, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(home, ".nirvana", "config.yaml"), "quality_gate:\n  judge_enabled: false\n");
    const skills = path.join(import.meta.dir, "..", "..");
    const env = { ...envOf(home, "", {}), NIRVANA_SKILLS_DIR: skills };
    const viaTs = spawnSync(process.execPath, [path.join(skills, "harness", "scripts", "nrv.ts"), "doctor", "--json", "--judge"], { env, encoding: "utf8", timeout: 60_000 });
    expect(JSON.parse(viaTs.stdout).judge).toBe("off");
    if (process.platform === "win32") return;
    for (const args of [["doctor", "--judge", "--json"], ["doctor", "--json", "--judge", "--if-changed"]]) {
      const viaBash = spawnSync("bash", [path.join(skills, "..", "bin", "nrv"), ...args], { env, encoding: "utf8", timeout: 60_000 });
      expect(viaBash.status).toBe(0);
      expect(JSON.parse(viaBash.stdout).judge).toBe("off");
    }
  }, 60_000);

  test("with the judge off in the settings there is nothing to check, and nothing is called", () => {
    const home = temp("nrv-judge-cli-");
    fs.mkdirSync(path.join(home, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(home, ".nirvana", "config.yaml"), "quality_gate:\n  judge_enabled: false\n");
    const { gate, calls } = fakeGate();
    const off = run(home, ["--json"], {}, gate);
    expect(off.code).toBe(0);
    expect(off.json.judge).toBe("off");
    expect(callsOf(calls)).toHaveLength(0);
  }, 60_000);
});

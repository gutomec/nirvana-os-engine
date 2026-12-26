// no-model-no-effort-by-default.test.ts — the dispatch carries nothing the
// user did not ask for.
//
// Owner doctrine (2026-09-12): no model and no effort is ever specified by
// default, because the default is whatever the user's own system is set to.
// Dispatching codex means dispatching codex — nothing else — so it runs on the
// model and effort configured in THEIR codex. But when the user does name a
// model and an effort, the dispatch carries exactly what they named.
//
// The engine used to do the opposite, and the way it went wrong is why these
// cases run a REAL process and read the argv it was actually given rather than
// asserting on a resolver's return value. `resolveSystemModel` read
// `ANTHROPIC_MODEL` — a vendor variable set on many machines, nothing to do
// with Nirvana — before it checked which runtime it was answering for.
// Measured with it exported: the resolver answered `opus` for every
// runtime, so the driver ran `agy --model opus`,
// `pi --model opus`, `qwen --model opus`. Only the codex adapter guarded
// itself. It also read `~/.claude/settings.json`, which a `claude` child reads
// on its own, so the engine was re-stating a decision that was never its.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFakeCli, readCapturedArgs } from "./helpers/fake-cli.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";
import { runHeadless, __testables } from "../../_shared/lib/host-agent-driver.ts";
import type { Runtime } from "../../_shared/lib/host-agent-driver.ts";
import { restoreEnv } from "./helpers/env.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const saved = { ...process.env };
// "No pin" means none anywhere: the engine's home is empty, so a profile or an
// effort the machine's own ~/.nirvana/config.yaml sets (balanced pins high)
// never reaches the dispatch, wherever the suite runs from.
const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-no-pin-home-"));
roots.push(emptyHome);
beforeEach(() => {
  // The session the suite runs in is not the caller of these runs: its effort
  // (CLAUDE_EFFORT, a codex thread) and its markers are taken away, and each
  // test that needs a caller says which.
  for (const k of ["NIRVANA_MODEL", "NIRVANA_EFFORT", "NIRVANA_PROFILE", "ANTHROPIC_MODEL", "CLAUDE_CONFIG_DIR",
    "CLAUDE_EFFORT", "CODEX_THREAD_ID", "CODEX_HOME", "NIRVANA_HOST_RUNTIME"]) delete process.env[k];
  process.env.NIRVANA_HOME = emptyHome;
});
afterAll(() => { restoreEnv(saved); });

/** The CLI name each runtime actually spawns. */
const CLI: Partial<Record<Runtime, string>> = {
  "claude-code": "claude", codex: "codex",
  "antigravity-cli": "agy", "kimi-cli": "kimi", "grok-cli": "grok",
  pi: "pi", "qwen-code": "qwen", opencode: "opencode",
};

/** Run a dispatch against a fake CLI and return the argv it received. */
function argvOf(runtime: Runtime, extra: Record<string, unknown> = {}): string[] {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-nomodel-")));
  roots.push(root);
  const binDir = path.join(root, "bin");
  const cli = CLI[runtime]!;
  // CAPTURE_PRELUDE writes argv to FAKE_CAPTURE_DIR; the body only has to exit.
  writeFakeCli(binDir, cli, [
    'import * as fs from "node:fs";',
    'import * as path from "node:path";',
    'const argv = Bun.argv.slice(2);',
    'try { await Bun.stdin.text(); } catch {}',
    'fs.writeFileSync(path.join(process.env.FAKE_CAPTURE_DIR!, "' + cli + '-args.json"), JSON.stringify(argv));',
    'console.log("{}");',
  ].join("\n"));

  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
  process.env.FAKE_CAPTURE_DIR = root;
  try {
    runHeadless({ runtime, prompt: "oi", cwd: root, yolo: true, timeoutMs: spawnBudgetMs(1), ...extra } as any);
  } finally {
    process.env.PATH = previousPath;
    delete process.env.FAKE_CAPTURE_DIR;
  }
  return readCapturedArgs(root, cli);
}

const hasModelFlag = (argv: string[]) => argv.includes("--model") || argv.includes("-m");
const effortIn = (argv: string[]) =>
  argv.some((a) => a === "--effort") || argv.some((a) => a.startsWith("model_reasoning_effort="));

describe("no pin, no flag: the CLI is run bare", () => {
  // Every runtime the driver can execute, because the leak reached all nine.
  test.each(Object.keys(CLI) as Runtime[])("%s is dispatched with no model and no effort", (runtime) => {
    const argv = argvOf(runtime);
    expect(argv.length, `${runtime} was never spawned — the fake CLI captured nothing`).toBeGreaterThan(0);
    expect(hasModelFlag(argv), `${runtime} argv: ${argv.join(" ")}`).toBe(false);
    expect(effortIn(argv), `${runtime} argv: ${argv.join(" ")}`).toBe(false);
  }, 60_000);

  test("a vendor env var does not become a dispatch flag — the nine-runtime leak", () => {
    process.env.ANTHROPIC_MODEL = "claude-opus-5";
    for (const runtime of ["antigravity-cli", "pi", "qwen-code", "kimi-cli", "grok-cli"] as Runtime[]) {
      const argv = argvOf(runtime);
      expect(hasModelFlag(argv), `${runtime} got a model from ANTHROPIC_MODEL: ${argv.join(" ")}`).toBe(false);
    }
  }, 120_000);

  test("the user's own claude settings do not become a flag either", () => {
    const cfg = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-ccfg-")));
    roots.push(cfg);
    fs.writeFileSync(path.join(cfg, "settings.json"), JSON.stringify({ model: "claude-fable-5" }));
    process.env.CLAUDE_CONFIG_DIR = cfg;
    expect(hasModelFlag(argvOf("claude-code"))).toBe(false);
  }, 60_000);
});

describe("what the user asked for IS passed", () => {
  test("an explicit model on the call reaches claude", () => {
    expect(argvOf("claude-code", { model: "fable" })).toContain("--model");
  }, 60_000);

  test("a pinned model reaches the dispatch", () => {
    process.env.NIRVANA_MODEL = "fable";
    const argv = argvOf("claude-code");
    expect(argv).toContain("--model");
    expect(argv[argv.indexOf("--model") + 1]).toBe("fable");
  }, 60_000);

  test("an explicit effort reaches claude as --effort", () => {
    const argv = argvOf("claude-code", { effort: "xhigh" });
    expect(argv).toContain("--effort");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("xhigh");
  }, 60_000);

  test("an explicit effort reaches codex as its config key, not as a flag it has no idea about", () => {
    // codex has no --effort; the level is `model_reasoning_effort` in
    // ~/.codex/config.toml, overridden per run with -c. The owner's own config
    // carries `model_reasoning_effort = "xhigh"`, which is exactly the value a
    // dispatch must not silently replace.
    const argv = argvOf("codex", { effort: "max" });
    expect(argv).not.toContain("--effort");
    expect(argv.some((a) => a === 'model_reasoning_effort="max"')).toBe(true);
  }, 60_000);

  test("a pinned effort reaches the dispatch the same way", () => {
    process.env.NIRVANA_EFFORT = "high";
    expect(argvOf("claude-code")).toContain("--effort");
  }, 60_000);

  test("a Claude alias pinned while dispatching codex is dropped, never sent as -m", () => {
    // `codex -m opus` is a hard error. The pin applies to any runtime by
    // design; the adapter is what refuses the mismatch.
    process.env.NIRVANA_MODEL = "opus";
    const argv = argvOf("codex");
    expect(hasModelFlag(argv), `codex argv: ${argv.join(" ")}`).toBe(false);
  }, 60_000);

  test("a runtime with no effort concept runs without it, and says so", () => {
    // qwen has no effort setting. The request is not honoured and the driver
    // announces that once; what it must never do is invent a flag, and what it
    // must not do either is drop it silently so the brief looks obeyed.
    const said: string[] = [];
    const originalError = console.error;
    console.error = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
    let argv: string[];
    try { argv = argvOf("qwen-code", { effort: "max" }); } finally { console.error = originalError; }
    expect(effortIn(argv), `qwen argv: ${argv.join(" ")}`).toBe(false);
    expect(argv.length).toBeGreaterThan(0);
    expect(said.join("\n")).toContain("has no effort setting");
  }, 60_000);

  test("a pinned effort reaches agy as --effort, before the prompt, when this agy lists the flag", () => {
    // `NIRVANA_EFFORT=low nrv exec --runtime=antigravity-cli` used to say agy
    // had no effort setting while agy 1.6.4 takes `--effort none|low|…|max`.
    // The `agy --help` probe is stood in for; agyTakesEffort reads the real one.
    process.env.NIRVANA_EFFORT = "low";
    __testables.setAgyTakesEffort(true);
    let argv: string[];
    try { argv = argvOf("antigravity-cli"); } finally { __testables.setAgyTakesEffort(null); }
    const at = argv.indexOf("--effort");
    expect(argv[at + 1], `agy argv: ${argv.join(" ")}`).toBe("low");
    expect(at, `agy argv: ${argv.join(" ")}`).toBeLessThan(argv.length - 2);
  }, 60_000);

  test("an agy without --effort runs without it, and says so", () => {
    const said: string[] = [];
    const originalError = console.error;
    console.error = (...a: unknown[]) => { said.push(a.map(String).join(" ")); };
    __testables.setAgyTakesEffort(false);
    let argv: string[];
    try { argv = argvOf("antigravity-cli", { effort: "high" }); }
    finally { console.error = originalError; __testables.setAgyTakesEffort(null); }
    expect(effortIn(argv), `agy argv: ${argv.join(" ")}`).toBe(false);
    expect(argv.length).toBeGreaterThan(0);
    expect(said.join("\n")).toContain("antigravity-cli has no effort setting");
  }, 60_000);

  test("a level that is not a level is refused, not forwarded", () => {
    expect(effortIn(argvOf("claude-code", { effort: "altissimo" }))).toBe(false);
  }, 60_000);
});

describe("with nothing set, a worker takes the effort of the session that started it, on the same runtime", () => {
  /** A codex home holding one session whose last turn ran at `effort`. */
  function codexHome(thread: string, effort: string): string {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-codex-home-")));
    roots.push(home);
    const day = path.join(home, "sessions", "2026", "12", "17");
    fs.mkdirSync(day, { recursive: true });
    const turn = (e: string) => JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.1-sol", effort: e } });
    fs.writeFileSync(path.join(day, `rollout-2026-12-17T10-00-00-${thread}.jsonl`),
      [JSON.stringify({ type: "session_meta", payload: { id: thread } }), turn("medium"), turn(effort), ""].join("\n"));
    return home;
  }

  test("claude-code: the session's CLAUDE_EFFORT reaches a claude worker", () => {
    process.env.NIRVANA_HOST_RUNTIME = "claude-code";
    process.env.CLAUDE_EFFORT = "low";
    const argv = argvOf("claude-code");
    expect(argv[argv.indexOf("--effort") + 1], argv.join(" ")).toBe("low");
  }, 60_000);

  test("codex: the last turn of the calling codex session reaches a codex worker", () => {
    const thread = "01a2c0de-0000-7000-8000-000000000001";
    process.env.NIRVANA_HOST_RUNTIME = "codex";
    process.env.CODEX_HOME = codexHome(thread, "xhigh");
    process.env.CODEX_THREAD_ID = thread;
    expect(argvOf("codex")).toContain('model_reasoning_effort="xhigh"');
  }, 60_000);

  test("another runtime's effort is never carried over", () => {
    process.env.NIRVANA_HOST_RUNTIME = "claude-code";
    process.env.CLAUDE_EFFORT = "max";
    expect(effortIn(argvOf("codex"))).toBe(false);
  }, 60_000);

  test("an effort that was set wins over the session's", () => {
    process.env.NIRVANA_HOST_RUNTIME = "claude-code";
    process.env.CLAUDE_EFFORT = "xhigh";
    process.env.NIRVANA_EFFORT = "medium";
    const argv = argvOf("claude-code");
    expect(argv[argv.indexOf("--effort") + 1]).toBe("medium");
  }, 60_000);
});


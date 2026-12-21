// driver-muse.test.ts — the Muse Code adapter (`muse exec --json`), against a
// fake `muse` on a temp PATH. The fake prints the event shape measured on muse
// 1.4.25 (2026-12-06): `stream.id` is the session, `run.output.delta` carries
// the model's text, one model task per message, `run.usage` the tokens and a
// `run.terminal.<state>` event closes the run.
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  runHeadless,
  museStreamResult,
  MAX_ARGV_PROMPT_BYTES,
  RUNTIME_DIR_GRANT_FLAG,
  __testables,
  type RunHeadlessOpts,
} from "../../_shared/lib/host-agent-driver.ts";
import { writeFakeCli, readCapturedArgs, CAPTURE_PRELUDE } from "./helpers/fake-cli.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-driver-muse-test-"));
const BIN = path.join(TMP, "bin");
const CAP = path.join(TMP, "capture");
fs.mkdirSync(BIN, { recursive: true });
fs.mkdirSync(CAP, { recursive: true });
const ORIGINAL_PATH = process.env.PATH;
const ORIGINAL_SKIP = process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS;
// An empty engine home: "nothing is passed when none is asked" holds only when
// the machine's own config (a balanced profile pins effort high) stays out.
const ORIGINAL_HOME = process.env.NIRVANA_HOME;
const ORIGINAL_PROFILE = process.env.NIRVANA_PROFILE;
const EMPTY_HOME = path.join(TMP, "nirvana-home");
const BIG = "x".repeat(300_000);

beforeAll(() => {
  fs.mkdirSync(EMPTY_HOME, { recursive: true });
  process.env.NIRVANA_HOME = EMPTY_HOME;
  delete process.env.NIRVANA_PROFILE;
  process.env.PATH = `${BIN}${path.delimiter}${ORIGINAL_PATH}`;
  process.env.FAKE_CAPTURE_DIR = CAP;
  delete process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS;
  writeFakeCli(BIN, "muse", CAPTURE_PRELUDE + `
    const at = argv.indexOf("--session-id");
    const sid = at >= 0 ? argv[at + 1] : "picked-by-muse";
    const plen = promptFileLen();
    const ev = (payload_type: string, payload: Record<string, unknown>, kind = "session") =>
      console.log(JSON.stringify({ schema_version: 1, stream: { kind, id: sid }, record_type: "event", payload_type, payload }));
    const task = (id: string, task_kind: string) => {
      ev("task.lifecycle.proposed", { kind: "task_lifecycle", task_id: id, event: { kind: "proposed", task_id: id, task_kind } });
      ev("task.lifecycle.started", { kind: "task_lifecycle", task_id: id, event: { kind: "started", task_id: id } });
    };
    // A continued session replays its model; a new one (or an id muse no longer has) starts one.
    const source = process.env.FAKE_MODE === "lost" || at < 0 || !process.env.FAKE_KNOWN_SESSIONS?.split(",").includes(sid) ? "startup" : "replay";
    ev("run.model.configured", { kind: "run_model_configured", provider_id: "meta", model_id: "muse-spark-1.3", source });
    task("t1", "model.meta.response");
    ev("run.output.delta", { kind: "run_output_delta", text: "I will check " });
    ev("run.output.delta", { kind: "run_output_delta", text: "the file." });
    task("t2", "tool.bash");
    ev("tool.result", { kind: "tool_result", text: "done" });
    task("t3", "reminder.agent.goal-reminder");
    task("t4", "model.meta.response");
    ev("run.output.delta", { kind: "run_output_delta", text: "plen:" });
    ev("run.output.delta", { kind: "run_output_delta", text: String(plen) });
    ev("run.usage", { kind: "run_usage", models: [{ model: "muse-spark-1.3", input_tokens: 1000, cached_tokens: 400, output_tokens: 50, reasoning_tokens: 7, calls: 2 }] }, "exec.usage");
    if (process.env.FAKE_MODE === "error") {
      ev("run.terminal.failed", { kind: "run_terminal", terminal: "failed", text: "", reason: "allowance exhausted" });
      process.exit(0);
    }
    if (process.env.FAKE_MODE === "cut") process.exit(0);
    ev("run.terminal.completed", { kind: "run_terminal", terminal: "completed", text: "I will check the file.plen:" + plen, reason: null });
  `);
});

afterAll(() => {
  process.env.PATH = ORIGINAL_PATH;
  delete process.env.FAKE_CAPTURE_DIR;
  delete process.env.FAKE_MODE;
  if (ORIGINAL_SKIP === undefined) delete process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS;
  else process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS = ORIGINAL_SKIP;
  if (ORIGINAL_HOME === undefined) delete process.env.NIRVANA_HOME;
  else process.env.NIRVANA_HOME = ORIGINAL_HOME;
  if (ORIGINAL_PROFILE === undefined) delete process.env.NIRVANA_PROFILE;
  else process.env.NIRVANA_PROFILE = ORIGINAL_PROFILE;
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function run(extra: Partial<RunHeadlessOpts> = {}, mode?: "error" | "cut" | "lost") {
  if (mode) process.env.FAKE_MODE = mode;
  else delete process.env.FAKE_MODE;
  try {
    return runHeadless({ runtime: "muse-code", prompt: "small prompt", cwd: TMP, yolo: true, timeoutMs: 20_000, ...extra });
  } finally {
    delete process.env.FAKE_MODE;
  }
}

const args = (): string[] => readCapturedArgs(CAP, "muse");
const valueAfter = (flag: string): string | undefined => {
  const a = args();
  const i = a.indexOf(flag);
  return i >= 0 ? a[i + 1] : undefined;
};

describe("muse-code — delivery, session, tokens", () => {
  test("a 300KB prompt rides --prompt-file, and no argv element carries it", () => {
    const r = run({ prompt: BIG });
    expect(r.ok).toBe(true);
    expect(r.result.startsWith("plen:")).toBe(true);
    expect(Number(r.result.slice(5))).toBeGreaterThanOrEqual(300_000);
    for (const a of args()) expect(Buffer.byteLength(a, "utf8")).toBeLessThanOrEqual(MAX_ARGV_PROMPT_BYTES + 2_000);
  }, spawnBudgetMs(2));

  test("the result is the model's last message, not muse's joined terminal text", () => {
    const r = run();
    expect(r.result).toMatch(/^plen:\d+$/);
    expect(r.result).not.toContain("I will check");
  }, spawnBudgetMs(2));

  test("a fresh run takes a session id the engine chose, and reports it", () => {
    const r = run();
    const sid = valueAfter("--session-id");
    expect(sid).toMatch(/^[0-9a-f-]{36}$/);
    expect(r.sessionId).toBe(sid!);
  }, spawnBudgetMs(2));

  test("a revise continues the same session with the same flag", () => {
    const id = "5a0c3d2e-0000-4000-8000-000000000001";
    process.env.FAKE_KNOWN_SESSIONS = id;
    try {
      const r = run({ sessionId: id });
      expect(valueAfter("--session-id")).toBe(id);
      expect(r.sessionId).toBe(id);
      expect(r.resumeLost).toBeUndefined();
      expect(r.warnings).toBeUndefined();
    } finally { delete process.env.FAKE_KNOWN_SESSIONS; }
  }, spawnBudgetMs(2));

  test("a revise of a session muse no longer has is reported as lost, not as continued", () => {
    const r = run({ sessionId: "5a0c3d2e-0000-4000-8000-000000000002" }, "lost");
    expect(r.ok).toBe(true);
    expect(r.resumeLost).toBe(true);
    expect(r.warnings?.[0]).toContain("WITHOUT the previous context");
    expect(r.warnings?.[0]).toContain("5a0c3d2e-0000-4000-8000-000000000002");
  }, spawnBudgetMs(2));

  test("a fresh run is a new session by design, never a lost one", () => {
    expect(run().resumeLost).toBeUndefined();
  }, spawnBudgetMs(2));

  test("no USD figure (a subscription allowance), the tokens and the model as muse reported them", () => {
    const r = run();
    expect(r.costUsd).toBeNull();
    expect(r.costUnavailable).toBe(true);
    expect(r.usage).toEqual({ inputTokens: 1000, cachedInputTokens: 400, cacheWriteInputTokens: 0, outputTokens: 50, reasoningOutputTokens: 7 });
    expect(r.model).toBe("muse-spark-1.3");
  }, spawnBudgetMs(2));
});

describe("muse-code — flags", () => {
  test("every run turns contributor mode off and withholds questions to a person who is not there", () => {
    run({ yolo: false });
    expect(valueAfter("--contributor-mode")).toBe("off");
    expect(args()).toContain("--disable-request-user-input");
    expect(args().slice(0, 2)).toEqual(["exec", "--json"]);
  }, spawnBudgetMs(2));

  test("autonomy is --yolo by default, and --safe keeps muse's sandbox and approval judge", () => {
    run();
    expect(args()).toContain("--yolo");
    run({ yolo: false });
    expect(args()).not.toContain("--yolo");
  }, spawnBudgetMs(3));

  test("the operator's switch turns autonomy off for muse too", () => {
    process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS = "0";
    try {
      run();
      expect(args()).not.toContain("--yolo");
    } finally { delete process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS; }
  }, spawnBudgetMs(2));

  test("an answer-only call gets no shell, no writes, no web and no bypass", () => {
    run({ noTools: true });
    expect(args()).toEqual(expect.arrayContaining(["--disable-shell", "--disable-write", "--disable-web-tools"]));
    expect(args()).not.toContain("--yolo");
  }, spawnBudgetMs(2));

  test("model and effort ride muse's own flags; nothing is passed when none is asked", () => {
    run({ model: "muse-spark-1.3", effort: "xhigh" });
    expect(valueAfter("--model")).toBe("muse-spark-1.3");
    expect(valueAfter("--reasoning-effort")).toBe("xhigh");
    run();
    expect(args()).not.toContain("--reasoning-effort");
  }, spawnBudgetMs(3));

  test("ephemeral, an output schema, images and web search off map to muse's flags", () => {
    run({ ephemeral: true, outputSchema: "/tmp/schema.json", images: ["/tmp/a.png", "/tmp/b.png"], webSearch: "disabled" });
    expect(args()).toContain("--no-session-log");
    expect(valueAfter("--output-schema")).toBe("/tmp/schema.json");
    expect(args().filter((a) => a === "--image").length).toBe(2);
    expect(args()).toContain("--disable-web-tools");
  }, spawnBudgetMs(2));

  test("muse has no directory-grant flag, and the result says the grant did not happen", () => {
    expect(RUNTIME_DIR_GRANT_FLAG["muse-code"]).toBeNull();
    const r = run({ addDirs: [path.join(TMP, "project")] });
    expect(r.warnings?.[0]).toContain("no directory-grant flag");
    expect(r.warnings?.[0]).toContain(path.join(TMP, "project"));
  }, spawnBudgetMs(2));
});

describe("muse-code — failure contract", () => {
  test("a terminal event that is not 'completed' fails the run on exit 0, with muse's reason", () => {
    const r = run({}, "error");
    expect(r.ok).toBe(false);
    expect(r.error).toBe("muse run failed: allowance exhausted");
  }, spawnBudgetMs(2));

  test("a stream that never reaches a terminal event is not a delivery", () => {
    const r = run({}, "cut");
    expect(r.ok).toBe(false);
    expect(r.error).toBe("muse ended without finishing the run");
  }, spawnBudgetMs(2));
});

describe("muse-code — light layer and the stream parser", () => {
  test("the one-shot call reads the prompt from a file, with contributor mode off", () => {
    const adapter = __testables.RUNTIMES.find((r) => r.name === "muse-code")!;
    const call = adapter.buildCall("persona", BIG);
    try {
      expect(call.args.slice(0, 3)).toEqual(["exec", "--json", "--prompt-file"]);
      expect(fs.statSync(call.args[3]).size).toBeGreaterThan(300_000);
      expect(call.args).toEqual(expect.arrayContaining(["--contributor-mode", "off"]));
    } finally {
      for (const f of call.tmpFiles ?? []) fs.rmSync(f, { force: true });
    }
  });

  test("plain text (no event stream) is kept whole", () => {
    const parsed = museStreamResult("just text\n");
    expect(parsed.sawJson).toBe(false);
    expect(parsed.text).toBe("");
    const adapter = __testables.RUNTIMES.find((r) => r.name === "muse-code")!;
    expect(adapter.parseStdout("just text\n")).toBe("just text");
  });

  test("with no model task in the stream, the terminal text is the answer", () => {
    const line = JSON.stringify({ stream: { kind: "session", id: "s" }, payload_type: "run.terminal.completed", payload: { terminal: "completed", text: " DONE ", reason: null } });
    expect(museStreamResult(line)).toMatchObject({ text: "DONE", sessionId: "s", terminal: "completed" });
  });

  test("a real muse 1.5.1 stream still reads: the session, the model's message, the terminal", () => {
    // Captured verbatim on 2026-12-21 from `muse exec --json --provider echo
    // --yolo "hello"`; the echo provider answers offline, with no model call.
    const stdout = fs.readFileSync(path.join(import.meta.dir, "fixtures", "muse", "exec-echo-1.5.1.jsonl"), "utf8");
    expect(museStreamResult(stdout)).toMatchObject({
      text: "echo: hello",
      sessionId: "01a2984b-eae5-7a40-91b7-7c0d0e4fdcab",
      terminal: "completed",
      reason: null,
      sawJson: true,
    });
  });
});

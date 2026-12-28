// claude-chrome.test.ts — Claude in Chrome for a worker on Claude Code (lib/claude-chrome.ts).
//
// In autonomous mode a worker with full access gets `--chrome` and nothing in
// its way; out of it, `--chrome` comes with a hook before each Chrome tool, and
// the hook lets one through only after the person's yes to an approval. No
// extension, an answer-only call, a narrowed tool set or the restricted path:
// no Chrome. Hermetic: a fake `claude` on a temp PATH, no model, no browser.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { CHROME_GATE_FILE, CHROME_GATE_HOOK_SCRIPT, CHROME_TOOLS_MATCHER, claudeHasChrome, settingsWithHooks } from "../../_shared/lib/claude-chrome.ts";
import { answerQuestion, ASK_PERSON_ENV, listQuestions, RUN_FOLLOWED_ENV } from "../../_shared/lib/run-questions.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import { CAPTURE_PRELUDE, readCapturedArgs, writeFakeCli } from "./helpers/fake-cli.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-claude-chrome-"));
const BIN = path.join(TMP, "bin");
const CAP = path.join(TMP, "capture");
const CONFIG = path.join(TMP, "claude-config");
const MANAGED = ["CLAUDE_CONFIG_DIR", "PATH", "FAKE_CAPTURE_DIR", "NIRVANA_APPROVALS", "NIRVANA_HEADLESS_SKIP_PERMISSIONS"];
const SAVED: Record<string, string | undefined> = {};

const extension = (installed: boolean | null) => {
  const file = path.join(CONFIG, ".claude.json");
  if (installed === null) fs.rmSync(file, { force: true });
  else fs.writeFileSync(file, JSON.stringify({ cachedChromeExtensionInstalled: installed }));
};

beforeAll(() => {
  for (const key of MANAGED) SAVED[key] = process.env[key];
  for (const dir of [BIN, CAP, CONFIG]) fs.mkdirSync(dir, { recursive: true });
  process.env.CLAUDE_CONFIG_DIR = CONFIG;
  process.env.PATH = `${BIN}${path.delimiter}${SAVED.PATH ?? ""}`;
  process.env.FAKE_CAPTURE_DIR = CAP;
  delete process.env.NIRVANA_HEADLESS_SKIP_PERMISSIONS;
  // The settings the worker was handed, kept before the driver removes the file.
  writeFakeCli(BIN, "claude", CAPTURE_PRELUDE + `
await stdinLen();
const at = argv.indexOf("--settings");
const given = at >= 0 ? argv[at + 1] : "null";
fs.writeFileSync(path.join(captureDir, "claude-settings.json"), given.trim().startsWith("{") || given === "null" ? given : fs.readFileSync(given, "utf8"));
process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "ok", session_id: "s1", total_cost_usd: 0.01 }));`);
});

afterAll(() => {
  for (const key of MANAGED) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(CAP, "claude-args.json"), { force: true });
  fs.rmSync(path.join(CAP, "claude-settings.json"), { force: true });
});

function call(extra: Partial<Parameters<typeof runHeadless>[0]> = {}): { args: string[]; settings: any } {
  const result = runHeadless({ runtime: "claude-code", prompt: "do the task", cwd: TMP, timeoutMs: 20_000, ...extra });
  expect(result.ok, result.error ?? result.stderr).toBe(true);
  return { args: readCapturedArgs(CAP, "claude"), settings: JSON.parse(fs.readFileSync(path.join(CAP, "claude-settings.json"), "utf8")) };
}
const gates = (settings: any) => (settings?.hooks?.PreToolUse ?? []).filter((entry: any) => entry.matcher === CHROME_TOOLS_MATCHER);

describe("a worker on Claude Code and the person's Chrome", () => {
  test("in autonomous mode it gets --chrome and no hook stands in its way", () => {
    extension(true);
    process.env.NIRVANA_APPROVALS = "skip";
    const { args, settings } = call();
    expect(args).toContain("--chrome");
    expect(args).toContain("--dangerously-skip-permissions");
    expect(gates(settings)).toHaveLength(0);
  });

  test("out of autonomous mode it gets --chrome with the hook that asks the person first", () => {
    extension(true);
    process.env.NIRVANA_APPROVALS = "ask";
    const { args, settings } = call();
    expect(args).toContain("--chrome");
    const [gate] = gates(settings);
    expect(gate.hooks[0].command).toContain(path.basename(CHROME_GATE_HOOK_SCRIPT));
    // The hook may wait as long as the person has to answer.
    expect(gate.hooks[0].timeout).toBeGreaterThanOrEqual(60);
  });

  test("no Chrome where Claude Code found no extension, on an answer-only call, a narrowed tool set or the restricted path", () => {
    process.env.NIRVANA_APPROVALS = "skip";
    extension(null);
    expect(call().args).not.toContain("--chrome");
    extension(false);
    expect(call().args).not.toContain("--chrome");
    extension(true);
    expect(call({ noTools: true }).args).not.toContain("--chrome");
    expect(call({ allowedTools: ["Read", "Grep"] }).args).not.toContain("--chrome");
    expect(call({ yolo: false }).args).not.toContain("--chrome");
  });

  test("the hook joins the worker's own settings: what they held stays", () => {
    const own = path.join(TMP, "own-settings.json");
    fs.writeFileSync(own, JSON.stringify({ permissions: { deny: ["Read(/secret/**)"] }, hooks: { PostToolUse: [{ hooks: [{ type: "command", command: "x" }] }] } }));
    const merged = JSON.parse(fs.readFileSync(settingsWithHooks(own, { PreToolUse: [{ matcher: CHROME_TOOLS_MATCHER, hooks: [] }] }), "utf8"));
    expect(merged.permissions.deny).toEqual(["Read(/secret/**)"]);
    expect(merged.hooks.PostToolUse).toHaveLength(1);
    expect(merged.hooks.PreToolUse[0].matcher).toBe(CHROME_TOOLS_MATCHER);
  });

  test("whether Claude Code found the extension is read from its own config", () => {
    extension(true);
    expect(claudeHasChrome({ CLAUDE_CONFIG_DIR: CONFIG })).toBe(true);
    expect(claudeHasChrome({ CLAUDE_CONFIG_DIR: path.join(TMP, "nowhere") })).toBe(false);
  });
});

describe("the hook before Claude in Chrome's tools", () => {
  const hookInput = JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "mcp__claude-in-chrome__navigate", tool_input: { url: "https://example.com" } });
  const start = (run: string, env: Record<string, string>) =>
    Bun.spawn([process.execPath, CHROME_GATE_HOOK_SCRIPT], {
      cwd: TMP,
      env: { ...process.env, [RUN_WORKSPACE_ENV]: run, NIRVANA_APPROVALS: "ask", NIRVANA_QUESTION_TIMEOUT_MIN: "5", ...env },
      stdin: new Blob([hookInput]),
      stdout: "pipe",
      stderr: "pipe",
    });
  const decision = async (proc: ReturnType<typeof start>) => {
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    return JSON.parse(out).hookSpecificOutput as { permissionDecision: string; permissionDecisionReason: string };
  };
  const newRun = () => fs.mkdtempSync(path.join(TMP, "run-"));
  async function questionOf(run: string): Promise<string> {
    for (let i = 0; i < 100; i++) {
      const [asked] = listQuestions(run);
      if (asked) return asked.id;
      await Bun.sleep(100);
    }
    throw new Error("the hook asked nothing");
  }

  test("in autonomous mode it lets the tool through without asking", async () => {
    const run = newRun();
    const said = await decision(start(run, { NIRVANA_APPROVALS: "skip" }));
    expect(said.permissionDecision).toBe("allow");
    expect(listQuestions(run)).toHaveLength(0);
  });

  test("where nobody follows the run, it refuses at once", async () => {
    const run = newRun();
    const said = await decision(start(run, {}));
    expect(said.permissionDecision).toBe("deny");
    expect(said.permissionDecisionReason).toMatch(/nobody follows this run/);
    expect(listQuestions(run)).toHaveLength(0);
  });

  test("the person's yes lets the first use through, and every later one without asking again", async () => {
    const run = newRun();
    const first = start(run, { [ASK_PERSON_ENV]: "1" });
    const id = await questionOf(run);
    const [asked] = listQuestions(run);
    expect(asked!.kind).toBe("approval");
    expect(asked!.question).toMatch(/Chrome/);
    answerQuestion(run, id, { answer: "Approve", by: "person", via: "desktop" });
    expect((await decision(first)).permissionDecision).toBe("allow");
    expect((await decision(start(run, { [ASK_PERSON_ENV]: "1" }))).permissionDecision).toBe("allow");
    expect(listQuestions(run)).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(run, CHROME_GATE_FILE), "utf8")).question).toBe(id);
  });

  test("a followed run asks for Chrome also when its open points are the worker's to settle (orchestrator.decisions auto)", async () => {
    const run = newRun();
    const first = start(run, { [RUN_FOLLOWED_ENV]: "1" });
    const id = await questionOf(run);
    expect(listQuestions(run)[0]!.kind).toBe("approval");
    answerQuestion(run, id, { answer: "Approve", by: "person", via: "desktop" });
    expect((await decision(first)).permissionDecision).toBe("allow");
  });

  test("the person's no keeps Chrome out of the run, and it is not asked again", async () => {
    const run = newRun();
    const first = start(run, { [ASK_PERSON_ENV]: "1" });
    answerQuestion(run, await questionOf(run), { answer: "Refuse", by: "person", via: "desktop" });
    const said = await decision(first);
    expect(said.permissionDecision).toBe("deny");
    expect(said.permissionDecisionReason).toMatch(/did not allow/);
    expect((await decision(start(run, { [ASK_PERSON_ENV]: "1" }))).permissionDecision).toBe("deny");
    expect(listQuestions(run)).toHaveLength(1);
  });

  test("silence is never a yes: at the deadline the answer is the refusal", async () => {
    const run = newRun();
    const first = start(run, { [ASK_PERSON_ENV]: "1" });
    const id = await questionOf(run);
    answerQuestion(run, id, { answer: "Refuse", by: "default" });
    const said = await decision(first);
    expect(said.permissionDecision).toBe("deny");
    expect(said.permissionDecisionReason).toMatch(/never given by silence/);
  });
});

// judge-lean-call.test.ts — the quality judge asks its runtime for an answer
// only, at the effort `quality_gate.judge_effort` names, and the driver turns
// that into the flags each CLI understands. At the runtime's default effort the
// judge spent 82 s and US$ 0.56 on one LinkedIn post (2026-11-23).
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-judge-lean-"));
process.env.HARNESS_LOGS_DIR = path.join(TMP, "harness-logs");

import { judge, judgeBatch } from "../lib/judge.ts";
import { __testables, callHostAgentAsync } from "../../_shared/lib/host-agent-driver.ts";
import { PROFILE_PRESETS } from "../../_shared/lib/profiles.ts";
import type { RubricMeta } from "../lib/rubric-selector.ts";

const RUBRIC = { name: "r", display_name: "R", pass_threshold: 70, target_model: "any", body: "## Criteria\n- fine\n" } as RubricMeta;
const VERDICT = { verdict: "pass", total_score: 90, criteria_scores: [], critique: [] };

function fakeDriver(captured: Array<Record<string, unknown>>, text: string) {
  return {
    runtimeAvailable: () => true,
    callHostAgentAsync: async (_p: string, _m: string, opts: Record<string, unknown>) => { captured.push(opts); return { text, host: "claude-code", exit_code: 0 }; },
  };
}
const noRules = { loadRuntimeRules: () => [], detectCurrentHost: () => null, decideRuntime: () => ({ runtime: null, source: "none" }) };

const saved = process.env.NIRVANA_JUDGE_EFFORT;
afterEach(() => { if (saved === undefined) delete process.env.NIRVANA_JUDGE_EFFORT; else process.env.NIRVANA_JUDGE_EFFORT = saved; });

describe("what the judge asks for", () => {
  test("one file: answer-only, effort from the setting", async () => {
    process.env.NIRVANA_JUDGE_EFFORT = "low";
    const captured: Array<Record<string, unknown>> = [];
    await judge({ rubric: RUBRIC, artifact: "a" }, { __testDriver: fakeDriver(captured, JSON.stringify(VERDICT)), __testRuntimeRules: noRules });
    expect(captured[0].answerOnly).toBe(true);
    expect(captured[0].effort).toBe("low");
  });

  test("a batch: the same", async () => {
    process.env.NIRVANA_JUDGE_EFFORT = "medium";
    const captured: Array<Record<string, unknown>> = [];
    const text = JSON.stringify({ verdicts: [{ file: "F1", rubric: "r", ...VERDICT }] });
    await judgeBatch({ items: [{ id: "F1", artifact: "a", rubrics: [RUBRIC] }] } as never, { __testDriver: fakeDriver(captured, text), __testRuntimeRules: noRules });
    expect(captured[0].answerOnly).toBe(true);
    expect(captured[0].effort).toBe("medium");
    expect("readFiles" in captured[0]).toBe(false);
  });

  test("a media file: the call may read that one file, and only a media file adds it", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const media = { path: path.join(TMP, "cover.png"), type: "image/png", size_bytes: 1234 };
    await judge({ rubric: RUBRIC, artifact: "", media }, { __testDriver: fakeDriver(captured, JSON.stringify(VERDICT)), __testRuntimeRules: noRules });
    await judge({ rubric: RUBRIC, artifact: "a" }, { __testDriver: fakeDriver(captured, JSON.stringify(VERDICT)), __testRuntimeRules: noRules });
    expect(captured[0]).toMatchObject({ answerOnly: true, readFiles: [media.path] });
    expect("readFiles" in captured[1]).toBe(false);
  });

  test("a batch with media files: every media path, and no text file's", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const a = { path: path.join(TMP, "a.png"), type: "image/png", size_bytes: 1 };
    const b = { path: path.join(TMP, "b.pdf"), type: "application/pdf", size_bytes: 2 };
    const text = JSON.stringify({ verdicts: ["F1", "F2", "F3"].map((file) => ({ file, rubric: "r", ...VERDICT })) });
    await judgeBatch({ items: [
      { id: "F1", label: "a.png", artifact: "", media: a, rubrics: [RUBRIC] },
      { id: "F2", label: "notes.md", artifact: "text", rubrics: [RUBRIC] },
      { id: "F3", label: "b.pdf", artifact: "", media: b, rubrics: [RUBRIC] },
    ] }, { __testDriver: fakeDriver(captured, text), __testRuntimeRules: noRules });
    expect(captured[0].readFiles).toEqual([a.path, b.path]);
  });

  test("`model` passes no effort: the runtime keeps its own default", async () => {
    process.env.NIRVANA_JUDGE_EFFORT = "model";
    const captured: Array<Record<string, unknown>> = [];
    await judge({ rubric: RUBRIC, artifact: "a" }, { __testDriver: fakeDriver(captured, JSON.stringify(VERDICT)), __testRuntimeRules: noRules });
    expect(captured[0].answerOnly).toBe(true);
    expect("effort" in captured[0]).toBe(false);
  });

  test("the profiles: max keeps the default, balanced medium, economy low", () => {
    expect(PROFILE_PRESETS.max["quality_gate.judge_effort"]).toBe("model");
    expect(PROFILE_PRESETS.balanced["quality_gate.judge_effort"]).toBe("medium");
    expect(PROFILE_PRESETS.economy["quality_gate.judge_effort"]).toBe("low");
  });
});

describe("what the driver passes to each CLI", () => {
  const byName = (n: string) => __testables.RUNTIMES.find((r: { name: string }) => r.name === n)!;
  const base = (n: string) => { const h = byName(n); return { h, call: h.buildCall("persona", "message") }; };

  test("claude: no tools, no MCP, no skills, hooks off, and the effort", () => {
    const { h, call } = base("claude-code");
    const out = __testables.withCallOpts(h, call, { answerOnly: true, effort: "medium" });
    const a = out.args;
    expect(a.slice(0, call.args.length)).toEqual(call.args);
    expect(a[a.indexOf("--tools") + 1]).toBe("");
    expect(a).toContain("--strict-mcp-config");
    expect(a).toContain("--disable-slash-commands");
    expect(a[a.indexOf("--effort") + 1]).toBe("medium");
    const settings = a[a.indexOf("--settings") + 1];
    const json = settings.startsWith("{") ? settings : fs.readFileSync(settings, "utf8");
    expect(JSON.parse(json)).toEqual({ disableAllHooks: true });
    expect(out.input).toBe(call.input);
    for (const f of out.tmpFiles ?? []) fs.rmSync(f, { force: true });
  });

  test("claude without the options: the call is exactly what it was", () => {
    const { h, call } = base("claude-code");
    expect(__testables.withCallOpts(h, call, {})).toEqual(call);
    expect(__testables.withCallOpts(h, call, { effort: "fast" }).args).toEqual(call.args);
  });

  test("claude given a media file: the Read tool alone, and the file's folder", () => {
    const { h, call } = base("claude-code");
    const file = path.join(TMP, "art", "cover.png");
    const out = __testables.withCallOpts(h, call, { answerOnly: true, readFiles: [file] });
    const a = out.args;
    expect(a[a.indexOf("--tools") + 1]).toBe("Read");
    expect(a[a.indexOf("--add-dir") + 1]).toBe(path.dirname(file));
    expect(a).toContain("--strict-mcp-config");
    expect(a).toContain("--disable-slash-commands");
    for (const f of out.tmpFiles ?? []) fs.rmSync(f, { force: true });
  });

  test("files to read without answer-only change nothing", () => {
    const { h, call } = base("claude-code");
    expect(__testables.withCallOpts(h, call, { readFiles: [path.join(TMP, "x.png")] })).toEqual(call);
  });

  test("codex: the read-only sandbox in place of the bypass, and the effort as its config key, after `exec`", () => {
    const h = byName("codex");
    // Read-only, Codex refuses a folder that is no git repository and not one
    // it trusts, before the model: the judge runs in the person's project.
    expect(h.buildCall("persona", "message").args.slice(0, 2)).toEqual(["exec", "--skip-git-repo-check"]);
    const call = { args: ["exec", "--skip-git-repo-check", "--dangerously-bypass-approvals-and-sandbox"], input: "persona\n\n---\n\nmessage" };
    const a = __testables.withCallOpts(h, call, { answerOnly: true, effort: "low" }).args;
    expect(a[0]).toBe("exec");
    expect(a).toContain("--skip-git-repo-check");
    expect(a).not.toContain("--dangerously-bypass-approvals-and-sandbox");
    expect(a[a.indexOf("-s") + 1]).toBe("read-only");
    expect(a.slice(-2)).toEqual(["-c", 'model_reasoning_effort="low"']);
    expect(a).not.toContain("--tools");
    // The effort alone leaves the autonomy as it was.
    expect(__testables.withCallOpts(h, call, { effort: "low" }).args).toEqual([...call.args, "-c", 'model_reasoning_effort="low"']);
  });

  describe("antigravity-cli (agy)", () => {
    const h = byName("antigravity-cli");
    // The call as buildCall makes it with execution.headless_skip_permissions on.
    const call = { args: ["--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions", "-p="], input: "{}\n" };
    afterEach(() => __testables.setAgyTakesEffort(null));

    test("answer-only: plan mode in place of the bypass, the effort, and `-p=` still last", () => {
      __testables.setAgyTakesEffort(true);
      const out = __testables.withCallOpts(h, call, { answerOnly: true, effort: "medium" });
      expect(out.args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--mode", "plan", "--effort", "medium", "-p="]);
      expect(out.args).not.toContain("--dangerously-skip-permissions");
      // Plan mode has no effect with slash commands disabled (runAntigravity).
      expect(out.args).not.toContain("--disable-slash-commands");
      expect(out.input).toBe(call.input);
    });

    test("an agy whose --help has no --effort gets none: an unknown flag would fail every call", () => {
      __testables.setAgyTakesEffort(false);
      const a = __testables.withCallOpts(h, call, { answerOnly: true, effort: "medium" }).args;
      expect(a).not.toContain("--effort");
      expect(a).toContain("plan");
      expect(a.at(-1)).toBe("-p=");
    });

    test("a media file to look at: its folder is granted, before `-p=`", () => {
      __testables.setAgyTakesEffort(false);
      const file = path.join(TMP, "art", "page-01.png");
      const a = __testables.withCallOpts(h, call, { answerOnly: true, readFiles: [file, path.join(TMP, "art", "page-02.png")] }).args;
      expect(a.filter((x) => x === "--add-dir")).toHaveLength(1);
      expect(a[a.indexOf("--add-dir") + 1]).toBe(path.dirname(file));
      expect(a.at(-1)).toBe("-p=");
    });

    test("without the options the call is exactly what it was; the effort alone keeps the autonomy", () => {
      __testables.setAgyTakesEffort(true);
      expect(__testables.withCallOpts(h, call, {})).toEqual(call);
      expect(__testables.withCallOpts(h, call, { effort: "low" }).args).toEqual(["--input-format", "stream-json", "--output-format", "stream-json", "--dangerously-skip-permissions", "--effort", "low", "-p="]);
    });
  });

  test("muse: shell, writes and web tools off in place of --yolo, and its effort flag", () => {
    const h = byName("muse-code");
    const call = { args: ["exec", "--json", "--prompt-file", "/tmp/prompt.md", "--contributor-mode", "off", "--yolo"] };
    const a = __testables.withCallOpts(h, call, { answerOnly: true, effort: "high" }).args;
    expect(a).not.toContain("--yolo");
    expect(a).toEqual(expect.arrayContaining(["--disable-shell", "--disable-write", "--disable-web-tools"]));
    expect(a.slice(-2)).toEqual(["--reasoning-effort", "high"]);
    expect(a.slice(0, 4)).toEqual(call.args.slice(0, 4));
  });

  test("the runtimes with no measured switch run as before: pi, kimi, grok, qwen, opencode", () => {
    for (const name of ["pi", "kimi-cli", "grok-cli", "qwen-code", "opencode"]) {
      const h = byName(name);
      const call = h.buildCall("persona", "message");
      expect(__testables.withCallOpts(h, call, { answerOnly: true, effort: "low", readFiles: [path.join(TMP, "x.png")] })).toEqual(call);
      for (const f of call.tmpFiles ?? []) fs.rmSync(f, { force: true });
    }
  });

  test("an answer-only call is marked NIRVANA_ANSWER_ONLY, so Nirvana's agy hook steps aside", async () => {
    const saved = process.env.NIRVANA_ANSWER_ONLY;
    delete process.env.NIRVANA_ANSWER_ONLY;
    try {
      const probe = { name: "fake", cli: process.execPath, buildArgs: () => ["-e", "console.log(process.env.NIRVANA_ANSWER_ONLY ?? 'unset')"], parseStdout: (s: string) => s.trim(), envHints: [] };
      const marked = await callHostAgentAsync("", "hi", { __testRuntime: probe as never, answerOnly: true, timeoutMs: 20_000 });
      const plain = await callHostAgentAsync("", "hi", { __testRuntime: probe as never, timeoutMs: 20_000 });
      expect("text" in marked && marked.text).toBe("1");
      expect("text" in plain && plain.text).toBe("unset");
    } finally {
      if (saved !== undefined) process.env.NIRVANA_ANSWER_ONLY = saved;
    }
  });
});

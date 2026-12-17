// caller-effort.test.ts — the effort of the session that started the work, read where each runtime keeps it.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { callerEffort, codexRolloutOf, lastCodexTurnEffort } from "../lib/caller-effort.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

const turn = (effort: string) => JSON.stringify({ timestamp: "2026-12-17T10:00:00Z", type: "turn_context", payload: { model: "gpt-6.1-sol", effort } });
const item = (text: string) => JSON.stringify({ type: "response_item", payload: { type: "message", content: [{ type: "output_text", text }] } });

/** A codex home with one rollout file per `[day, thread, lines]`. */
function codexHome(sessions: Array<[string, string, string[]]>): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-caller-effort-"));
  roots.push(home);
  for (const [day, thread, lines] of sessions) {
    const dir = path.join(home, "sessions", ...day.split("/"));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `rollout-2026-12-17T10-00-00-${thread}.jsonl`), lines.join("\n") + "\n");
  }
  return home;
}

describe("codex: the last turn of the calling session", () => {
  test("the effort of the last turn, also after a change in the middle of the session", () => {
    const home = codexHome([["2026/12/17", "t-1", [turn("medium"), item("a"), turn("xhigh"), item("b")]]]);
    expect(callerEffort("codex", "codex", { CODEX_HOME: home, CODEX_THREAD_ID: "t-1" })).toBe("xhigh");
  });

  test("a session started days ago is found by its thread id", () => {
    const home = codexHome([["2026/11/02", "old-thread", [turn("high")]], ["2026/12/17", "other", [turn("low")]]]);
    expect(codexRolloutOf("old-thread", { CODEX_HOME: home })).toContain(path.join("2026", "11", "02"));
    expect(callerEffort("codex", "codex", { CODEX_HOME: home, CODEX_THREAD_ID: "old-thread" })).toBe("high");
  });

  test("one long turn: the settings megabytes back from the end are still read", () => {
    const filler = item("x".repeat(64 * 1024));
    const lines = [turn("xhigh"), ...Array.from({ length: 90 }, () => filler)]; // ~5.8 MB after the only turn
    const home = codexHome([["2026/12/17", "long", lines]]);
    const file = codexRolloutOf("long", { CODEX_HOME: home })!;
    expect(fs.statSync(file).size).toBeGreaterThan(5 * 1024 * 1024);
    expect(lastCodexTurnEffort(file)).toBe("xhigh");
  });

  test("a level the engine does not pass, an unknown thread or no thread: nothing", () => {
    const home = codexHome([["2026/12/17", "minimal", [turn("minimal")]]]);
    expect(callerEffort("codex", "codex", { CODEX_HOME: home, CODEX_THREAD_ID: "minimal" })).toBeNull();
    expect(callerEffort("codex", "codex", { CODEX_HOME: home, CODEX_THREAD_ID: "missing" })).toBeNull();
    expect(callerEffort("codex", "codex", { CODEX_HOME: home })).toBeNull();
    expect(codexRolloutOf("../escape", { CODEX_HOME: home })).toBeNull();
  });
});

describe("claude-code: CLAUDE_EFFORT", () => {
  test("the session's effort, read as a level", () => {
    expect(callerEffort("claude-code", "claude-code", { CLAUDE_EFFORT: " XHigh " })).toBe("xhigh");
    expect(callerEffort("claude-code", "claude-code", { CLAUDE_EFFORT: "turbo" })).toBeNull();
    expect(callerEffort("claude-code", "claude-code", {})).toBeNull();
  });
});

describe("only from the same runtime", () => {
  test("an effort never crosses to another runtime, and a runtime with nothing measured gives nothing", () => {
    expect(callerEffort("codex", "claude-code", { CLAUDE_EFFORT: "max" })).toBeNull();
    expect(callerEffort("claude-code", "codex", { CLAUDE_EFFORT: "max" })).toBeNull();
    expect(callerEffort("claude-code", null, { CLAUDE_EFFORT: "max" })).toBeNull();
    expect(callerEffort("antigravity-cli", "antigravity-cli", { CLAUDE_EFFORT: "max" })).toBeNull();
  });
});

import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { sessionKey, getSession, putSession, dropSession } from "../lib/session-store.ts";

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-sess-")); });
afterEach(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

describe("session-store — isolation by key", () => {
  test("the same entity on different runtimes does NOT share a session", () => {
    // A claude-code session id means nothing to codex: reusing it across
    // runtimes fails at best and resumes the wrong conversation at worst.
    putSession(dir, sessionKey("claude-code", "squad", "brandcraft"), "claude-code", "sess-cc");
    expect(getSession(dir, sessionKey("codex", "squad", "brandcraft"))).toBeNull();
    expect(getSession(dir, sessionKey("claude-code", "squad", "brandcraft"))).toBe("sess-cc");
  });

  test("the same entity in different projects does NOT share a session", () => {
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-sess2-"));
    try {
      const k = sessionKey("claude-code", "employee", "cco");
      putSession(dir, k, "claude-code", "sess-a");
      // This isolation is what keeps one project's bias from leaking into another.
      expect(getSession(other, k)).toBeNull();
    } finally { fs.rmSync(other, { recursive: true, force: true }); }
  });

  test("an employee and a squad with the same name do not collide", () => {
    putSession(dir, sessionKey("claude-code", "employee", "x"), "claude-code", "sess-emp");
    putSession(dir, sessionKey("claude-code", "squad", "x"), "claude-code", "sess-squad");
    expect(getSession(dir, sessionKey("claude-code", "employee", "x"))).toBe("sess-emp");
    expect(getSession(dir, sessionKey("claude-code", "squad", "x"))).toBe("sess-squad");
  });
});

describe("session-store — degradation never becomes failure", () => {
  test("a project with no file returns null (starts cold, no error)", () => {
    expect(getSession(dir, sessionKey("claude-code", "squad", "never-ran"))).toBeNull();
  });

  test("a corrupted file does not bring the dispatch down", () => {
    fs.writeFileSync(path.join(dir, "sessions.json"), "{ this is not json");
    expect(getSession(dir, sessionKey("claude-code", "squad", "s"))).toBeNull();
    // and it must still be able to write over it
    putSession(dir, sessionKey("claude-code", "squad", "s"), "claude-code", "sess-new");
    expect(getSession(dir, sessionKey("claude-code", "squad", "s"))).toBe("sess-new");
  });

  test("valid JSON with the wrong shape (array) is treated as empty", () => {
    fs.writeFileSync(path.join(dir, "sessions.json"), "[1,2,3]");
    expect(getSession(dir, sessionKey("claude-code", "squad", "s"))).toBeNull();
  });

  test("a runtime that returns no session id writes nothing", () => {
    // qwen-code exposes no id; the entity simply keeps starting cold.
    putSession(dir, sessionKey("qwen-code", "squad", "s"), "qwen-code", null);
    expect(fs.existsSync(path.join(dir, "sessions.json"))).toBe(false);
  });
});

describe("session-store — lifecycle", () => {
  test("dropSession removes only the target key", () => {
    const a = sessionKey("claude-code", "squad", "a");
    const b = sessionKey("claude-code", "squad", "b");
    putSession(dir, a, "claude-code", "sess-a");
    putSession(dir, b, "claude-code", "sess-b");
    dropSession(dir, a);
    expect(getSession(dir, a)).toBeNull();
    expect(getSession(dir, b)).toBe("sess-b");
  });

  test("dropSession of a missing key is a no-op", () => {
    putSession(dir, sessionKey("claude-code", "squad", "b"), "claude-code", "sess-b");
    dropSession(dir, sessionKey("claude-code", "squad", "ghost"));
    expect(getSession(dir, sessionKey("claude-code", "squad", "b"))).toBe("sess-b");
  });

  test("rewriting updates the id and counts the resumes", () => {
    const k = sessionKey("claude-code", "employee", "cco");
    putSession(dir, k, "claude-code", "sess-1");
    putSession(dir, k, "claude-code", "sess-2");
    expect(getSession(dir, k)).toBe("sess-2");
    const store = JSON.parse(fs.readFileSync(path.join(dir, "sessions.json"), "utf8"));
    expect(store[k].resumes).toBe(1);
  });
});

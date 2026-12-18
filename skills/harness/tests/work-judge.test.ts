// work-judge.test.ts — what the one judgment of a work is given, and what is
// made of its answer. The driver is a stand-in: no LLM, no browser.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { correctionTurns, runDelivery, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { judgeWork, planSessions, workFiles, WORK_INLINE_MAX_CHARS, WORK_PICTURES_PER_SESSION, type Problem } from "../lib/work-judge.ts";
import { openPart, partReadiness, readParts, recordPartSession, saveSession, type WorkPart } from "../lib/work-record.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "work-judge-")));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));
const body = "A plain sentence of the delivery, long enough to count. ".repeat(6);

let made = 0;
/** A part whose worker delivered `files`. */
function part(folder: string, project: string, files: Record<string, string | Buffer>, brief = `Do ${project}`): WorkPart {
  const root = path.join(R, `out-${++made}`, project);
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), content); }
  return openPart(folder, { project, run_id: null, outputs_root: root, project_root: R, workers: [{ kind: "agent-x", slug: "agent-x", dir: root, session_file: null }], brief });
}
/** A judge that records what it was sent and answers from a list. */
function judgeOf(...answers: unknown[]) {
  const sent: Array<{ persona: string; message: string; read: string[] }> = [];
  const driver = {
    runtimeAvailable: () => true,
    callHostAgentAsync: async (persona: string, message: string, opts: { readFiles?: string[] }) => {
      sent.push({ persona, message, read: opts.readFiles ?? [] });
      const next = answers.shift();
      return next && typeof next === "object" && "error" in next ? next : { text: typeof next === "string" ? next : JSON.stringify(next ?? { problems: [], fixed: [] }), host: "fake", exit_code: 0 };
    },
  };
  let n = 0;
  return { sent, opts: { __testDriver: driver, __testRuntimeRules: { loadRuntimeRules: () => [], decideRuntime: () => null, detectSessionHost: () => null }, nextId: () => `P${++n}` } };
}
const shoot = async (pages: readonly string[]) => ({ shots: new Map(pages.map((p) => {
  const shot = path.join(R, `${path.basename(p)}.png`);
  fs.writeFileSync(shot, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0]));
  return [p, [shot]];
})) });

describe("what the judge is given", () => {
  const folder = path.join(R, "look");
  const parts = [part(folder, "site", { "index.html": `<html><body>${body}</body></html>`, "notes.md": body, "style.css": "body{color:#111}".repeat(30) }), part(folder, "logo", { "logo.png": Buffer.alloc(900, 7) })];

  test("each way of looking covers its own files", () => {
    const judged = (scope: "reports" | "visual" | "all") => workFiles(parts, scope).filter((f) => f.judged).map((f) => f.label).sort();
    expect(judged("reports")).toEqual(["index.html", "notes.md"]);
    expect(judged("visual")).toEqual(["index.html", "logo.png"]);
    expect(judged("all")).toEqual(["index.html", "logo.png", "notes.md", "style.css"]);
  });

  test("visual: a page is its pictures, by path, and not its text; full: both", async () => {
    for (const scope of ["visual", "all"] as const) {
      const files = workFiles(parts, scope);
      const j = judgeOf();
      const v = await judgeWork({ request: "Make a site.", parts, files, now: files.filter((f) => f.judged), open: [], scope, shotsDir: R }, { ...j.opts, __shoot: shoot });
      expect(v.ok).toBe(true);
      expect(j.sent).toHaveLength(1);
      expect(j.sent[0].read).toContain(path.join(R, "index.html.png"));
      expect(j.sent[0].read).toContain(path.join(parts[1].outputs_root, "logo.png"));
      expect(j.sent[0].message.includes("<html>")).toBe(scope === "all");
      // Every file is listed, the ones it does not judge too.
      expect(j.sent[0].message).toContain("notes.md");
    }
  });

  test("a page whose stylesheet changed is looked at again", () => {
    const hashOf = (scope: "reports" | "visual") => workFiles(parts, scope).find((f) => f.label === "index.html")!.hash;
    const before = { reports: hashOf("reports"), visual: hashOf("visual") };
    fs.appendFileSync(path.join(parts[0].outputs_root, "style.css"), "h1{display:none}");
    expect(hashOf("visual")).not.toBe(before.visual);
    expect(hashOf("reports")).toBe(before.reports);
  });

  test("text past the limit goes by path, whole, and never cut", async () => {
    const long = part(path.join(R, "long"), "book", { "a.md": "a ".repeat(WORK_INLINE_MAX_CHARS / 2 - 10), "b.md": `${body}THE-END` });
    const files = workFiles([long], "reports");
    const j = judgeOf();
    await judgeWork({ request: null, parts: [long], files, now: files, open: [], scope: "reports", shotsDir: R }, j.opts);
    expect(j.sent[0].read).toEqual([path.join(long.outputs_root, "b.md")]);
    expect(j.sent[0].message).not.toContain("THE-END");
  });

  test("more pictures than one session carries are split, and none is left out", () => {
    const opened = Array.from({ length: WORK_PICTURES_PER_SESSION * 2 + 1 }, (_, i) => ({ file: { id: `F${i}` }, inline: null, media: { path: `${i}.png`, type: "image/png", size_bytes: 1 }, seen: [] }));
    const text = { file: { id: "T" }, inline: "text", media: null, seen: [] };
    const sessions = planSessions([text, ...opened] as never);
    expect(sessions.map((s) => s.length)).toEqual([WORK_PICTURES_PER_SESSION + 1, WORK_PICTURES_PER_SESSION, 1]);
    expect(sessions[0][0]).toBe(text as never);
  });
});

describe("what is made of its answer", () => {
  const folder = path.join(R, "answer");
  const parts = [part(folder, "one", { "one.md": body }), part(folder, "two", { "two.md": body })];
  const files = workFiles(parts, "reports");
  const ask = (j: ReturnType<typeof judgeOf>, open: Problem[] = []) => judgeWork({ request: null, parts, files, now: files, open, scope: "reports", shotsDir: R }, j.opts);

  test("the file says whose problem it is; a missing file is the part's that was asked; low items are dropped", async () => {
    const v = await ask(judgeOf({ problems: [
      { part: "A", file: "F2", severity: "high", issue: "wrong name" },
      { part: "B", file: null, severity: "medium", issue: "no price table" },
      { part: "A", file: "F1", severity: "low", issue: "a typo" },
    ], fixed: ["P9"] }));
    expect(v).toMatchObject({ ok: true, fixed: new Set(["P9"]), problems: [
      { id: "P1", part: parts[1].id, file: path.join(parts[1].outputs_root, "two.md"), severity: "high" },
      { id: "P2", part: parts[1].id, file: null, severity: "medium" },
    ] });
  });

  test("an answer that is not the JSON is asked for once more, then is no verdict", async () => {
    const j = judgeOf("I think it is fine.", { problems: [] });
    expect((await ask(j)).ok).toBe(true);
    expect(j.sent).toHaveLength(2);
    const never = judgeOf("no", "no", "no");
    expect(await ask(never)).toMatchObject({ ok: false, quota: null });
    expect(never.sent).toHaveLength(2);
  });

  test("a spent quota says when it is back, and a file it could not open is not approved", async () => {
    expect(await ask(judgeOf({ error: "You've hit your usage limit. Try again in 2 hours." }))).toMatchObject({ ok: false, quota: { hint: expect.any(String) } });
    const v = await ask(judgeOf({ problems: [], cannot_inspect: [{ file: "F1", why: "unreadable" }] }));
    expect(v.ok && v.notAssessed.map((n) => [n.file.label, n.reason])).toEqual([["one.md", "unreadable"]]);
  });
});

describe("the parts of a work", () => {
  test("parts of one plan share a run folder, and each keeps its own session", () => {
    const folder = path.join(R, "plan", "judgment");
    const a = part(folder, "plan", { "a.md": body });
    const b = openPart(folder, { project: "plan", run_id: null, outputs_root: R, project_root: R, workers: [{ kind: "agent-x", slug: "agent-x", dir: R, session_file: null }], brief: "b", node: "b" });
    expect(readParts(folder).map((p) => p.id)).toEqual([a.id, b.id]);
    const shared = path.join(R, "plan", "agent-x", "session.json");
    const first = { file: shared, data: { session_id: "s-a" } as Record<string, unknown> };
    recordPartSession("plan", folder, a.id, 0, first);
    recordPartSession("plan", folder, b.id, 0, { file: shared, data: { session_id: "s-b" } });
    const copy = (id: string) => JSON.parse(fs.readFileSync(readParts(folder).find((p) => p.id === id)!.workers[0].session_file!, "utf8")).session_id;
    expect([copy(a.id), copy(b.id)]).toEqual(["s-a", "s-b"]);
    // A correction of the first mints a new id: its copy has it, and the second's session is untouched.
    const own = readParts(folder).find((p) => p.id === a.id)!.workers[0].session_file!;
    saveSession(own, { ...first.data, session_id: "s-a2" });
    expect(copy(a.id)).toBe("s-a2");
    expect(JSON.parse(fs.readFileSync(shared, "utf8")).session_id).toBe("s-b");
  });

  test("ready, being worked on, or held back", () => {
    const p = part(path.join(R, "ready"), "p", { "p.md": body });
    const write = (status: object) => fs.writeFileSync(path.join(p.outputs_root, "_STATUS.json"), JSON.stringify(status));
    expect(partReadiness(p, () => true).state).toBe("running");
    expect(partReadiness(p, () => false).state).toBe("failed");
    write({ state: "delivered", gate: "skipped" });
    expect(partReadiness(p).state).toBe("ready");
    write({ state: "withheld", serious: ["a leaked secret"] });
    expect(partReadiness(p)).toMatchObject({ state: "failed", why: expect.stringContaining("a leaked secret") });
    // Withheld by the judgment of the work: that is what judging again is for.
    write({ state: "withheld", judged_with: "w" });
    expect(partReadiness(p).state).toBe("ready");
  });

  test("a part is never sent to the judge, and a leaked secret still goes back to its worker", () => {
    const out = path.join(R, "gate", "deliverables");
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, "report.md"), body);
    const gate = path.join(R, "gate.ts");
    fs.writeFileSync(gate, `require("node:fs").appendFileSync(${JSON.stringify(path.join(R, "gate.log"))}, process.argv.slice(2).join(" ") + "\\n"); console.log(JSON.stringify({ status: "PASS", mode: "heuristic", score: 100, results: [], verdicts: {} }));`);
    const r = runDelivery({ brief: "Write the report.", outputsRoot: out, pid: "p", slug: null, targetKind: "agent-x", manifest: null, runtime: "claude-code", projectDir: path.join(R, "gate"), projectRoot: R,
      maxRevisions: 2, config: { ...loadHarnessConfig(path.join(R, "none.yaml")) }, audit: () => {}, gateScript: gate, log: () => {}, warn: () => {}, partOf: "w" } as DeliveryArgs);
    expect(r).toMatchObject({ exitCode: 0, gateOutcome: "skipped", state: "delivered" });
    const asked = fs.readFileSync(path.join(R, "gate.log"), "utf8");
    expect(asked).not.toContain("--with-revisions");
    expect(asked).toContain("secret-leak");
    expect(JSON.parse(fs.readFileSync(path.join(out, "_STATUS.json"), "utf8"))).toMatchObject({ gate: "skipped", part_of: "w" });
  });
});

test("with several squads, each finding goes to the squad that made the file", () => {
  const worker = (label: string) => ({ dir: path.join(R, "sq", label), label, sessionId: `s-${label}`, runtime: "claude-code" as const });
  const fail = (file: string) => ({ file, fixes: ["x"], failedRubrics: [], material: true });
  const turns = correctionTurns([worker("copy"), worker("design")], path.join(R, "sq"), { checks: [], claims: [], fails: [fail(path.join(R, "sq", "copy", "a.md")), fail(path.join(R, "sq", "index.md"))] });
  expect(turns.map((t) => [t.worker!.label, t.fails.length])).toEqual([["copy", 1], ["design", 1]]);
  expect(correctionTurns(undefined, R, { checks: [], claims: [], fails: [fail("a")] })).toHaveLength(1);
});

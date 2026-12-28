// work-judge.test.ts — what the one judgment of a work is given, and what is
// made of its answer. The driver is a stand-in: no LLM, no browser.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { correctionTurns, runDelivery, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { judge, SESSION_PICTURES, sessionText, textPieces } from "../lib/judge.ts";
import { judgeWork, planSessions, workFiles, type Problem } from "../lib/work-judge.ts";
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
  return { sent, opts: { __testDriver: driver, __testRuntimeRules: { loadRuntimeRules: () => [], decideRuntime: () => null, detectSessionHost: () => null }, nextId: () => `P${++n}`, againMs: 1 } };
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

  test("text of any size is read whole: what one session does not hold is in the next, down to the last line", async () => {
    const room = sessionText(null);
    const lines = Array.from({ length: Math.ceil((room * 2.5) / 60) }, (_, i) => `line ${String(i).padStart(6, "0")} of a very long book, one of many like it.`);
    const long = part(path.join(R, "long"), "book", { "a.md": lines.join("\n"), "b.md": `${body}THE-END` });
    const files = workFiles([long], "reports");
    const j = judgeOf();
    const open = [{ id: "P9", part: long.id, file: path.join(long.outputs_root, "a.md"), severity: "high", issue: "old", suggested_fix: "" }, { id: "P8", part: long.id, file: null, severity: "high", issue: "no index", suggested_fix: "" }] as Problem[];
    await judgeWork({ request: null, parts: [long], files, now: files, open, scope: "reports", shotsDir: R }, j.opts);
    expect(j.sent).toHaveLength(3);
    const said = j.sent.map((s) => s.message);
    const read = said.join("").match(/^line \d{6}/gm)!;
    expect(new Set(read).size).toBe(lines.length);
    expect(read).toHaveLength(lines.length);
    expect(said.filter((m) => m.includes("THE-END"))).toHaveLength(1);
    expect(said.map((m) => /This is piece (\d) of 3/.exec(m)?.[1]).sort()).toEqual(["1", "2", "3"]);
    // Each session answers for the open problems of what it was given, and the first for those of no file.
    expect(said.map((m) => [m.includes("P9"), m.includes("P8")])).toEqual([[true, true], [true, false], [true, false]]);
    for (const m of said) expect(m).toContain("Other sessions judge the rest of the work at this moment");
  });

  test("a program that refuses the wide session is asked again in smaller ones", async () => {
    const long = part(path.join(R, "wide"), "book", { "a.md": "One line of the book.\n".repeat(20_000) });
    const files = workFiles([long], "reports");
    const j = judgeOf({ error: "Prompt is too long" });
    const wide = { ...j.opts, __testRuntimeRules: { loadRuntimeRules: () => [], decideRuntime: () => ({ runtime: "claude-code", source: "session" }), detectSessionHost: () => "claude-code" } };
    const v = await judgeWork({ request: null, parts: [long], files, now: files, open: [], scope: "reports", shotsDir: R }, wide);
    expect(v.ok).toBe(true);
    expect(j.sent).toHaveLength(3);
  });

  test("the pieces of a text are the text", () => {
    for (const text of ["", "abc", "ab\ncd\nef\n", "x".repeat(95), `${"word\n".repeat(30)}${"y".repeat(40)}`]) {
      const pieces = textPieces(text, 10);
      expect(pieces.join("")).toBe(text);
      expect(pieces.every((p) => p.length <= 10)).toBe(true);
    }
  });

  test("one deliverable judged alone is seen whole too, and one piece with no verdict leaves it without one", async () => {
    const rubric = { name: "r", display_name: "R", body: "", pass_threshold: 70 } as never;
    const verdict = (score: number, issue?: string) => ({ verdict: "pass", total_score: score, criteria_scores: [], critique: issue ? [{ id: "c1", severity: "high", issue, suggested_fix: "x" }] : [] });
    const seen = Array.from({ length: SESSION_PICTURES * 2 + 1 }, (_, i) => ({ path: `/p/${i}.png`, type: "image/png", size_bytes: 1 }));
    const j = judgeOf(verdict(90), verdict(80, "The footer covers the text."), verdict(95));
    const v = await judge({ rubric, artifact: "text of the page", seen }, j.opts);
    expect(j.sent.flatMap((s) => s.read)).toEqual(seen.map((s) => s.path));
    expect(j.sent.filter((s) => s.message.includes("text of the page"))).toHaveLength(1);
    expect(v).toMatchObject({ verdict: "fail", total_score: 80, schema_valid: true, critique: [{ id: "2.c1", issue: "The footer covers the text." }] });
    const blind = judgeOf(verdict(90), { error: "claude exited 1" }, verdict(95), { error: "claude exited 1" });
    expect(await judge({ rubric, artifact: "text of the page", seen }, blind.opts)).toMatchObject({ schema_valid: false });
  });

  test("more pictures than one session carries are split, and none is left out", () => {
    const opened = Array.from({ length: SESSION_PICTURES * 2 + 1 }, (_, i) => ({ file: { id: `F${i}` }, inline: null, media: { path: `${i}.png`, type: "image/png", size_bytes: 1 }, seen: [], measured: [] }));
    const text = { file: { id: "T" }, inline: "text", media: null, seen: [], measured: [] };
    const sessions = planSessions([text, ...opened] as never, 100);
    expect(sessions.map((s) => s.length)).toEqual([SESSION_PICTURES + 1, SESSION_PICTURES, 1]);
    expect(sessions[0][0].inline).toBe("text");
  });

  test("a tall page is seen to its end, and the texts of every page stay with one reader", () => {
    const picture = (page: string, i: number) => ({ path: `${page}-${i}.png`, type: "image/png", size_bytes: 1 });
    const pages = ["a", "b"].map((name) => ({ file: { id: name }, inline: `text ${name}`, media: null, seen: Array.from({ length: SESSION_PICTURES + 5 }, (_, i) => picture(name, i)), measured: ["fits"] }));
    const sessions = planSessions(pages as never, 100);
    expect(sessions[0].map((o) => o.inline).filter(Boolean)).toEqual(["text a", "text b"]);
    expect(new Set(sessions.flat().flatMap((o) => o.seen.map((s) => s.path))).size).toBe(2 * (SESSION_PICTURES + 5));
    for (const s of sessions) expect(s.flatMap((o) => o.seen).length).toBeLessThanOrEqual(SESSION_PICTURES);
    expect(sessions.flat().filter((o) => o.measured.length)).toHaveLength(2);
    expect(sessions.flat().map((o) => o.about).filter(Boolean)[1]).toBe("These are its pictures 16 to 20 of 20; other sessions have the others.");
  });

  test("in a later round only the pictures that changed are looked at again", async () => {
    const page = part(path.join(R, "again"), "page", { "index.html": `<html>${body}</html>` });
    const files = workFiles([page], "all");
    let round = 0;
    const shots = async (pages: readonly string[]) => { round++; return { shots: new Map([[pages[0], ["top", "bottom"].map((name) => { const f = path.join(R, `${name}.png`); fs.writeFileSync(f, Buffer.concat([Buffer.from([0x89, 0]), Buffer.from(`${name}${name === "bottom" ? round : ""}`)])); return f; })]]) }; };
    const j = judgeOf();
    const looked = new Set<string>();
    for (const _ of [1, 2]) await judgeWork({ request: null, parts: [page], files, now: files, open: [], scope: "all", shotsDir: R, looked }, { ...j.opts, __shoot: shots });
    expect(j.sent.map((s) => s.read.map((f) => path.basename(f)))).toEqual([["top.png", "bottom.png"], ["bottom.png"]]);
    expect(j.sent[1].message).toContain("1 of the 2 pictures of this page look exactly as they did");
  });
});

describe("what a judge cannot open is not put in front of it", () => {
  const picture = `data:image/png;base64,${"iVBORw0KGgo".repeat(40_000)}`;

  test("a font is not asked about, unless fonts are all there is", () => {
    const site = part(path.join(R, "fonts"), "site", { "index.html": `<html>${body}</html>`, "fonts/A.ttf": Buffer.alloc(900, 1), "fonts/B.woff2": Buffer.alloc(900, 2) });
    expect(workFiles([site], "all").filter((f) => f.judged).map((f) => f.label)).toEqual(["index.html"]);
    const typeface = part(path.join(R, "typeface"), "typeface", { "A.otf": Buffer.alloc(900, 1) });
    expect(workFiles([typeface], "all").filter((f) => f.judged)).toHaveLength(1);
  });

  test("a page with its pictures inside travels whole but for their bytes", async () => {
    const page = part(path.join(R, "single"), "page", { "index.html": `<html><h1>First</h1><img src="${picture}"><p>THE-END</p></html>` });
    const files = workFiles([page], "reports");
    const j = judgeOf();
    await judgeWork({ request: null, parts: [page], files, now: files, open: [], scope: "reports", shotsDir: R }, { ...j.opts, __shoot: async () => ({ shots: new Map() }) });
    expect(j.sent[0].read).toEqual([]);
    expect(j.sent[0].message).toContain("THE-END");
    expect(j.sent[0].message).toContain("data:image/png;base64,[embedded file of 322 KB");
    expect(j.sent[0].message).toContain("that they are missing here is not a problem");
    expect(j.sent[0].message).not.toContain("iVBORw0KGgoiVBORw0KGgo");
  });

  test("with no browser to show the page, the pictures inside it are given as files, away from the delivery", async () => {
    const page = part(path.join(R, "blind"), "page", { "index.html": `<html><img src="${picture}"><img src="${picture}"><p>THE-END</p></html>` });
    const files = workFiles([page], "all");
    const j = judgeOf();
    const shotsDir = path.join(R, "beside");
    await judgeWork({ request: null, parts: [page], files, now: files, open: [], scope: "all", shotsDir }, { ...j.opts, __shoot: async () => ({ shots: new Map(), missing: "no browser" }) });
    expect(j.sent[0].read).toHaveLength(1);
    expect(path.dirname(j.sent[0].read[0])).toBe(shotsDir);
    expect(fs.readFileSync(j.sent[0].read[0]).subarray(1, 4).toString()).toBe("PNG");
    expect(j.sent[0].message).toContain("No browser here could show this page.");
    expect(fs.readdirSync(page.outputs_root)).toEqual(["index.html"]);
  });

  test("what was measured on a page is told with it, whatever the way of looking", async () => {
    const page = part(path.join(R, "measured"), "page", { "index.html": `<html>${body}</html>` });
    for (const scope of ["reports", "all"] as const) {
      const files = workFiles([page], scope);
      const j = judgeOf();
      const asked: unknown[] = [];
      await judgeWork({ request: null, parts: [page], files, now: files, open: [], scope, shotsDir: R }, { ...j.opts, __shoot: async (pages, _dir, options) => { asked.push(options); return { shots: new Map(), measured: new Map([[pages[0], ["At 320 px wide the page is 40 px wider than the screen."]]]) }; } });
      expect(asked).toEqual([{ pictures: scope === "all" }]);
      expect(j.sent[0].message).toContain("- At 320 px wide the page is 40 px wider than the screen.");
    }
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

  test("a call that failed is made once more; one that would fail again, or went silent, is not", async () => {
    const passing = judgeOf({ error: "claude exited 1" }, { problems: [] });
    expect((await ask(passing)).ok).toBe(true);
    expect(passing.sent).toHaveLength(2);
    expect(passing.sent[1].message).toBe(passing.sent[0].message);
    const down = judgeOf({ error: "claude exited 1" }, { error: "claude exited 1" });
    expect(await ask(down)).toMatchObject({ ok: false, error: "claude exited 1", quota: null });
    expect(down.sent).toHaveLength(2);
    for (const failure of [{ error: "You've hit your usage limit. Try again in 2 hours." }, { error: "Please log in first" }, { error: "inactivity_timeout", stalled_after_ms: 900_000 }]) {
      const j = judgeOf(failure, { problems: [] });
      expect((await ask(j)).ok).toBe(false);
      expect(j.sent).toHaveLength(1);
    }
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

// seat-lessons.test.ts — the owner's corrections become per-seat lessons, only after acceptance.
//
// Hermetic: a temp lessons root, a temp library under git, a fixture business.
// No runtime, no model call.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  acceptLesson, draftLesson, forgetLesson, listLessons, proposeLessons, readSeatLessons, rejectLesson, revisionItems,
  seatLessonsFile, seatLessonsRoot, seatLessonsSection, WHOLE_ENTITY_SEAT,
} from "../lib/seat-lessons.ts";
import { recordRevision } from "../lib/owner-revisions.ts";
import { prepareBusinessSolo, type BusinessSoloArgs } from "../lib/business-solo.ts";
import { seatsThatWorked } from "../../businesses/scripts/verify-deliverable.ts";
import { callTool } from "../lib/mcp-server.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-seat-lessons-"));
const SKILLS = path.resolve(import.meta.dir, "..", "..");
const LESSONS_CLI = path.join(SKILLS, "harness", "scripts", "lessons.ts");
let seq = 0;
const saved = { root: process.env.NIRVANA_SEAT_LESSONS_DIR, biz: process.env.BUSINESSES_DIR, squads: process.env.SQUADS_DIR };
let ROOT = "";

beforeEach(() => {
  ROOT = path.join(TMP, `lessons-${seq++}`);
  process.env.NIRVANA_SEAT_LESSONS_DIR = ROOT;
});
afterAll(() => {
  for (const [k, v] of [["NIRVANA_SEAT_LESSONS_DIR", saved.root], ["BUSINESSES_DIR", saved.biz], ["SQUADS_DIR", saved.squads]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ }
});

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A business run folder that was revised: the seats it played and two revisions. */
function revisedRun(seats: string[] | null): { runDir: string; traceId: string } {
  const traceId = `p-lessons-${seq++}`;
  const runDir = path.join(TMP, "runs", traceId, "businesses", "acme");
  fs.mkdirSync(runDir, { recursive: true });
  if (seats) write(path.join(runDir, "participation.json"), JSON.stringify({ seats: seats.map((seat) => ({ seat, files: [] })) }));
  recordRevision(runDir, "Please, I want the headings to always be in sentence case, because the rest of the site uses it.");
  recordRevision(runDir, "- Please make the CTA button green\n- I want the footer to list the address");
  return { runDir, traceId };
}

describe("drafting a lesson", () => {
  test("drops the request's framing: no courtesy, no first person, no quotation marks", () => {
    const d = draftLesson("Please, I want you to \"stop using\" stock photos of handshakes", "p-1")!;
    expect(d.rule).toBe("Stop using stock photos of handshakes");
    expect(d.why).toBe("inferred");
    // The same framing in a Portuguese request: owners write in any language.
    const pt = draftLesson("Por favor, quero que os títulos fiquem sempre em sentence case, porque o resto do site usa assim.", "p-1")!;
    expect(pt.rule).toBe("Os títulos fiquem sempre em sentence case");
    expect(pt.why).toBe("O resto do site usa assim");
    expect(pt.level).toBe("all");
  });

  test("the level follows the wording, and each level has an invalidating condition", () => {
    expect(draftLesson("Change this slide 3 title", "p-9")!.level).toBe("case");
    expect(draftLesson("Change this slide 3 title", "p-9")!.invalidated_when).toContain("p-9");
    expect(draftLesson("Use shorter paragraphs in reports", "p-9")!.level).toBe("class");
    expect(draftLesson("Never use emojis", "p-9")!.invalidated_when).toBe("a brief asks for the opposite");
  });

  test("a bulleted revision gives one item per entry", () => {
    expect(revisionItems("- a thing\n- another thing")).toEqual(["a thing", "another thing"]);
    expect(revisionItems("One single change")).toEqual(["One single change"]);
  });
});

describe("after a revised run, the proposed lesson appears", () => {
  test("one pending lesson per revision item for each seat that worked, never quoting the owner", () => {
    const { runDir, traceId } = revisedRun(["copy-chief", "designer"]);
    const made = proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: seatsThatWorked(runDir, "acme") });
    expect(made.length).toBe(3 * 2);
    const pending = listLessons({ status: "pending" });
    expect(pending.length).toBe(6);
    expect(new Set(pending.map((l) => l.seat))).toEqual(new Set(["copy-chief", "designer"]));
    for (const l of pending) {
      expect(l.rule).not.toMatch(/^(Por favor|Please|I want)/i);
      expect(l.rule).not.toContain("\"");
      expect(l.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(["case", "class", "all"]).toContain(l.level);
      expect(l.invalidated_when.length).toBeGreaterThan(5);
      expect(l.why.length).toBeGreaterThan(0);
    }
    // Pending does nothing: no seat file, nothing in the prompt.
    expect(fs.existsSync(path.join(ROOT, "acme"))).toBe(false);
    expect(seatLessonsSection("acme")).toBe("");
    // Closing the run again proposes nothing new.
    expect(proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: ["copy-chief", "designer"] })).toEqual([]);
  });

  test("with no seats named, the lesson goes to the whole entity; a run with no revisions proposes none", () => {
    const { runDir, traceId } = revisedRun(null);
    const made = proposeLessons({ runDir, traceId, entityKind: "squad", entity: "copy-squad", seats: null });
    expect(made.every((l) => l.seat === WHOLE_ENTITY_SEAT)).toBe(true);
    const other = revisedRun(null);
    const unnamed = proposeLessons({ runDir: other.runDir, traceId: other.traceId, entityKind: "squad", entity: "copy-squad", seats: ["Head of Copy"] });
    expect(unnamed.length).toBeGreaterThan(0);
    expect(unnamed.every((l) => l.seat === WHOLE_ENTITY_SEAT)).toBe(true);
    const bare = path.join(TMP, "bare-run");
    fs.mkdirSync(bare, { recursive: true });
    expect(proposeLessons({ runDir: bare, traceId: "p-x", entityKind: "business", entity: "acme", seats: ["a"] })).toEqual([]);
  });

  test("`nrv lessons list --corrections` shows what the run left, and one can be accepted by hand", () => {
    const { runDir, traceId } = revisedRun(["copy-chief"]);
    proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: ["copy-chief"] });
    const env = { ...process.env, NIRVANA_SEAT_LESSONS_DIR: ROOT };
    const list = spawnSync(process.execPath, [LESSONS_CLI, "list", "--json"], { encoding: "utf8", env });
    expect(list.status).toBe(0);
    // Nothing read them yet: they are corrections, and no lesson to decide on.
    expect(JSON.parse(list.stdout)).toEqual({ lessons: [], corrections: { count: 3, works: 1, fresh: 3, digested_at: null } });
    const raw = spawnSync(process.execPath, [LESSONS_CLI, "list", "--corrections", "--json"], { encoding: "utf8", env });
    const lessons = JSON.parse(raw.stdout).corrections.map((c: any) => ({ id: c.ids[0] }));
    expect(lessons.length).toBe(3);
    const acc = spawnSync(process.execPath, [LESSONS_CLI, "accept", lessons[0].id, "--level", "class", "--json"], { encoding: "utf8", env });
    expect(acc.status).toBe(0);
    expect(JSON.parse(acc.stdout).lesson.status).toBe("accepted");
    expect(readSeatLessons("acme", "copy-chief").map((l) => l.id)).toEqual([lessons[0].id]);
    expect(spawnSync(process.execPath, [LESSONS_CLI, "accept", "not-an-id"], { encoding: "utf8", env }).status).toBe(4);
  });
});

describe("accepted, it is in the seat's prompt in the next run", () => {
  const BIZ = path.join(TMP, "library-biz", "acme");
  function bizArgs(projectDir: string): BusinessSoloArgs {
    write(path.join(BIZ, "business.yaml"), "name: acme\nversion: 1.0.0\nprotocol: '2.0'\ndescription: A fixture business.\n");
    write(path.join(BIZ, "employees", "copy-chief.md"), "---\nname: copy-chief\nrole: Copy chief\n---\nbody\n");
    write(path.join(BIZ, "employees", "designer.md"), "---\nname: designer\nrole: Designer\n---\nbody\n");
    const out = path.join(projectDir, "deliverables");
    fs.mkdirSync(out, { recursive: true });
    return {
      slug: "acme", bizDir: BIZ, brief: "## Request (verbatim)\nA landing page.\n", projectId: "p-next", projectDir, projectRoot: path.dirname(projectDir),
      outputsRoot: out, runtime: "claude-code", cloneLookup: () => null, squadDirOf: (q) => path.join(TMP, "no-squads", q), memoryDirs: [],
      cloneNames: () => [], voiceSearch: () => [], voiceRerank: null,
    };
  }

  test("accept puts the rule in the next run's prompt; reject and forget keep it out", () => {
    const { runDir, traceId } = revisedRun(["copy-chief"]);
    const [first, second, third] = proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: ["copy-chief"] });
    const before = prepareBusinessSolo(bizArgs(path.join(TMP, "next-0", "businesses", "acme"))).prompt;
    expect(before).not.toContain("Lessons from earlier corrections");

    acceptLesson(first.id, { rule: "Headings use sentence case" });
    rejectLesson(second.id);
    const prompt = prepareBusinessSolo(bizArgs(path.join(TMP, "next-1", "businesses", "acme"))).prompt;
    expect(prompt).toContain("## Lessons from earlier corrections");
    expect(prompt).toContain("- `copy-chief` (all): Headings use sentence case Why: The rest of the site uses it. Invalidated when: a brief asks for the opposite.");
    expect(prompt).not.toContain(second.rule);
    expect(prompt).not.toContain(third.rule);
    // The file is in the local layer, readable as markdown.
    const file = seatLessonsFile("acme", "copy-chief");
    expect(file.startsWith(seatLessonsRoot())).toBe(true);
    expect(fs.readFileSync(file, "utf8")).toContain("- Invalidated when: a brief asks for the opposite");

    forgetLesson(first.id);
    expect(fs.existsSync(file)).toBe(false);
    expect(prepareBusinessSolo(bizArgs(path.join(TMP, "next-2", "businesses", "acme"))).prompt).not.toContain("Lessons from earlier corrections");
  });

  test("the section is bounded and only names the seats asked for (plus the whole entity)", () => {
    const { runDir, traceId } = revisedRun(["a", "b"]);
    const made = proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: ["a", "b", WHOLE_ENTITY_SEAT] });
    for (const l of made) acceptLesson(l.id);
    const onlyA = seatLessonsSection("acme", ["a"]);
    expect(onlyA).toContain("`a`");
    expect(onlyA).toContain("every seat");
    expect(onlyA).not.toContain("`b`");
    expect(onlyA.length).toBeLessThan(6500);
  });
});

describe("git status in the library stays clean", () => {
  test("proposing, accepting and the next run's prompt write nothing under ~/businesses or ~/squads", () => {
    const lib = path.join(TMP, "home-lib");
    const businesses = path.join(lib, "businesses");
    const squads = path.join(lib, "squads");
    write(path.join(businesses, "acme", "business.yaml"), "name: acme\nversion: 1.0.0\nprotocol: '2.0'\ndescription: Library copy.\n");
    write(path.join(businesses, "acme", "employees", "copy-chief.md"), "---\nname: copy-chief\nrole: Copy chief\n---\nbody\n");
    write(path.join(squads, "copy-squad", "squad.yaml"), "name: copy-squad\n");
    const git = (...a: string[]) => spawnSync("git", ["-C", lib, ...a], { encoding: "utf8" });
    git("init", "-q");
    git("-c", "user.email=t@t", "-c", "user.name=t", "add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "library");
    process.env.BUSINESSES_DIR = businesses;
    process.env.SQUADS_DIR = squads;
    try {
      const { runDir, traceId } = revisedRun(["copy-chief"]);
      for (const l of proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: ["copy-chief"] })) acceptLesson(l.id);
      const sq = revisedRun(null);
      for (const l of proposeLessons({ runDir: sq.runDir, traceId: sq.traceId, entityKind: "squad", entity: "copy-squad", seats: null })) acceptLesson(l.id);
      const out = path.join(TMP, "lib-run", "businesses", "acme", "deliverables");
      fs.mkdirSync(out, { recursive: true });
      const prompt = prepareBusinessSolo({
        slug: "acme", bizDir: path.join(businesses, "acme"), brief: "## Request (verbatim)\nx\n", projectId: "p-lib", projectDir: path.dirname(out),
        projectRoot: path.join(TMP, "lib-run"), outputsRoot: out, runtime: "claude-code", cloneLookup: () => null,
        squadDirOf: (q) => path.join(squads, q), memoryDirs: [], cloneNames: () => [], voiceSearch: () => [], voiceRerank: null,
      }).prompt;
      expect(prompt).toContain("Lessons from earlier corrections");
      expect(seatLessonsSection("copy-squad")).toContain("every seat");
      expect(git("status", "--porcelain").stdout.trim()).toBe("");

      // A lessons root pointed into the library is refused, never written.
      process.env.NIRVANA_SEAT_LESSONS_DIR = path.join(businesses, "lessons");
      expect(() => proposeLessons({ runDir, traceId: "p-other", entityKind: "business", entity: "acme", seats: ["copy-chief"] })).toThrow(/inside the library/);
      expect(git("status", "--porcelain").stdout.trim()).toBe("");
    } finally {
      delete process.env.BUSINESSES_DIR;
      delete process.env.SQUADS_DIR;
    }
  });
});

describe("the MCP surface", () => {
  const ctx = { cwd: TMP, signal: new AbortController().signal, progress: () => {} };
  test("lessons_list, lessons_accept and lessons_reject mirror the CLI", async () => {
    const { runDir, traceId } = revisedRun(["copy-chief"]);
    const [a, b] = proposeLessons({ runDir, traceId, entityKind: "business", entity: "acme", seats: ["copy-chief"] });
    const list = await callTool("lessons_list", {}, ctx);
    expect(list.structuredContent as any).toEqual({ lessons: [], corrections: { count: 3, works: 1, fresh: 3, digested_at: null } });
    expect(JSON.stringify(list.content)).toContain("3 correction(s) not read yet");
    const acc = await callTool("lessons_accept", { id: a.id, rule: "Headings use sentence case" }, ctx);
    expect(acc.isError).toBeFalsy();
    expect((acc.structuredContent as any).lesson.status).toBe("accepted");
    expect((await callTool("lessons_reject", { id: b.id }, ctx)).isError).toBeFalsy();
    const decided = (await callTool("lessons_list", { status: "all" }, ctx)).structuredContent as any;
    expect([decided.lessons.map((l: any) => l.status).sort(), decided.corrections.count]).toEqual([["accepted", "rejected"], 1]);
    expect((await callTool("lessons_accept", { id: "nope" }, ctx)).isError).toBe(true);
  });
});

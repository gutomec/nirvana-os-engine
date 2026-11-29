// seat-clone-fit.test.ts — a seat with no clone finds the best one for the
// request, or creates a minimal card and the gap is recorded (0.19.1).
//
// Hermetic: a fixture business, a canned search in place of the library, a
// temp gap log. No LLM, no network, never the owner's library or state.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { creditSoloRun, participationFile, prepareBusinessSolo, seatCardFile, type BusinessSoloArgs } from "../lib/business-solo.ts";
import { compileMember, type TeamLibrary, type TeamSpec } from "../../_shared/lib/team.ts";
import { readCloneGaps, recordCloneGap } from "../../_shared/lib/clone-gaps.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-seat-fit-"));
afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } });
const BIZ = path.join(TMP, "businesses", "bistro");
const PROJECT_ROOT = path.join(TMP, "project");
const PROJECT_DIR = path.join(PROJECT_ROOT, "runs", "p-fit");
const OUTPUTS = path.join(PROJECT_DIR, "deliverables");

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
write(path.join(BIZ, "business.yaml"), "name: bistro\nversion: 1.0.0\nprotocol: '2.0'\ndescription: A fixture restaurant business.\n");
write(path.join(BIZ, "employees", "chef.md"), "---\nname: chef\nrole: Head chef and menu creation\n---\nbody\n");
write(path.join(BIZ, "employees", "host.md"), "---\nname: host\nrole: Front of house\n---\nbody\n");
write(path.join(BIZ, "employees", "copy.md"), "---\nname: copy\nrole: Menu copy\nassigned_mind_clones: [copy-legend]\n---\nbody\n");
fs.mkdirSync(OUTPUTS, { recursive: true });

const CLONES = path.join(TMP, "clones");
const lookup = (slug: string) => (["copy-legend", "menu-master", "sales-guy"].includes(slug) ? { dir: path.join(CLONES, slug), files: [] } : null);
const hit = (slug: string, matched: number, total: number, below_gate = false) =>
  ({ slug, display_name: slug.toUpperCase(), score: 1, normalized: 1, coverage: { matched, total }, below_gate }) as any;

/** The canned library: the chef's demand finds a menu clone above the gate;
 *  anything else only reaches a sales clone that covers too little. */
const search = (q: string) => (/chef/i.test(q) ? [hit("sales-guy", 1, 9), hit("menu-master", 5, 9)] : [hit("sales-guy", 1, 9)]);

function args(extra: Partial<BusinessSoloArgs> = {}): BusinessSoloArgs {
  return {
    slug: "bistro", bizDir: BIZ, brief: "## Request (verbatim)\nCreate the autumn tasting menu.\n",
    projectId: "p-fit", projectDir: PROJECT_DIR, projectRoot: PROJECT_ROOT, outputsRoot: OUTPUTS, runtime: "claude-code",
    cloneLookup: lookup, squadDirOf: (q) => path.join(TMP, "squads", q), memoryDirs: [],
    cloneNames: () => [], voiceSearch: search, voiceRerank: null,
    ...extra,
  };
}

describe("a business seat with no clone", () => {
  test("gets the library's best fit above the gate, offered on the seat and granted", () => {
    const prep = prepareBusinessSolo(args());
    const chef = prep.seats.find((s) => s.slug === "chef")!;
    expect(chef.fit?.kind).toBe("library");
    expect(chef.fit && chef.fit.kind === "library" && chef.fit.slug).toBe("menu-master");
    expect(prep.prompt).toContain("voices: none of its own; best fit for this request: `menu-master`");
    expect(prep.prompt).toMatch(/- `menu-master` \(MENU-MASTER\): `[^`]+`, AGENT\.md and SOUL\.md inside · best fit for this request on seat `chef`, matches 5\/9 of the seat's terms/);
    expect(prep.launch.addDirs).toContain(path.join(CLONES, "menu-master"));
    // The sales clone ranked first and covers 1 of 9 terms: never offered.
    expect(prep.prompt).not.toContain("sales-guy");
  });

  test("with no hit past the gate, it is told to create a minimal card in the run's working folder", () => {
    const prep = prepareBusinessSolo(args());
    const host = prep.seats.find((s) => s.slug === "host")!;
    expect(host.fit).toEqual({ kind: "create", card: seatCardFile(OUTPUTS, "host"), demand: expect.stringContaining("Front of house") });
    expect(seatCardFile(OUTPUTS, "host")).toBe(path.join(OUTPUTS, "_work", "clones", "host.md"));
    expect(prep.prompt).toContain("## Seats with no clone");
    expect(prep.prompt).toContain(`- \`host\` (Front of house): write \`${seatCardFile(OUTPUTS, "host")}\``);
    expect(prep.prompt).toContain("what done means for this part");
    expect(prep.prompt).toContain('"created_clones": [{"seat": "<slug>", "slug": "<card slug>", "file": "<card path>"}]');
  });

  test("a seat that carries a clone is unchanged", () => {
    const prep = prepareBusinessSolo(args());
    const copy = prep.seats.find((s) => s.slug === "copy")!;
    expect(copy.fit).toBeUndefined();
    expect(copy.voices.map((v) => v.slug)).toEqual(["copy-legend"]);
    expect(prep.prompt).toContain("voices: `copy-legend`");
    expect(prep.prompt).not.toContain(`write \`${seatCardFile(OUTPUTS, "copy")}\``);
  });

  test("a request that names a voice keeps priority: the seats do not search", () => {
    let searched = 0;
    const prep = prepareBusinessSolo(args({
      brief: "## Request (verbatim)\nCreate the menu, clone copy-legend\n",
      cloneNames: () => [{ slug: "copy-legend", name: "Copy Legend" }],
      voiceSearch: (q) => { searched++; return search(q); },
    }));
    expect(prep.seats.every((s) => s.fit === undefined)).toBe(true);
    expect(prep.prompt).not.toContain("## Seats with no clone");
    expect(searched).toBe(0);
  });

  test("the card the worker declares is recorded as a library gap, never added to the library", () => {
    const prep = prepareBusinessSolo(args());
    const card = seatCardFile(OUTPUTS, "host");
    write(card, "# Maitre d'\nMethod: greet, seat, pace.\n");
    fs.writeFileSync(participationFile(PROJECT_DIR), JSON.stringify({
      seats: [{ seat: "host" }],
      created_clones: [{ seat: "host", slug: "maitre-d", file: card }, { seat: "host", slug: "ghost", file: path.join(TMP, "nope.md") }, { seat: "nobody", file: card }],
    }));
    const gaps = path.join(TMP, "gaps.jsonl");
    const events: any[] = [];
    creditSoloRun({
      emit: (e, p) => events.push({ e, ...p }), projectId: "p-fit", projectDir: PROJECT_DIR, slug: "bistro", runtime: "claude-code",
      seats: prep.seats, voices: prep.voices, recordGap: (g) => recordCloneGap(g, gaps),
    });
    const logged = readCloneGaps(gaps);
    expect(logged.length).toBe(1);
    expect(logged[0]).toMatchObject({ source: "business", seat: "bistro/host", card, slug: "maitre-d", project_id: "p-fit" });
    expect(logged[0].demand).toContain("Front of house");
    expect(logged[0].demand).toContain("autumn tasting menu");
    expect(events.filter((x) => x.e === "x_clone_created").map((x) => [x.employee, x.clone])).toEqual([["host", "maitre-d"]]);
    expect(fs.existsSync(path.join(CLONES, "maitre-d"))).toBe(false);
  });

  test("the default gap log follows NIRVANA_CLONE_GAPS, pinned to a temp file under test", () => {
    expect(process.env.NIRVANA_CLONE_GAPS).toBeTruthy();
    expect(process.env.NIRVANA_CLONE_GAPS!.startsWith(path.join(os.homedir(), ".nirvana"))).toBe(false);
  });
});

describe("a team member with no clone", () => {
  const empFile = path.join(BIZ, "employees", "host.md");
  const lib: TeamLibrary = { employeeFile: (r) => (r === "bistro/host" ? empFile : null), cloneDir: (c) => (c === "ada" ? path.join(CLONES, "ada") : null) };
  const spec: TeamSpec = {
    team: "kitchen", display_name: "Kitchen", purpose: "", output_root: path.join(TMP, "out"), orchestrator: "director", notify: {}, models: {},
    members: [
      { id: "director", name: "Director", tier: "lead", clones: [], expert: { role: "Runs it", delivers: "The delivery", done_when: "Done" } },
      { id: "host", name: "Host", tier: "member", clones: [], role_from: "bistro/host", reports_to: "director" },
      { id: "writer", name: "Writer", tier: "member", clones: ["ada"], role_from: "bistro/host", reports_to: "director" },
    ],
  };
  const of = (id: string) => compileMember(spec, spec.members.find((m) => m.id === id)!, { host: "neutral", lib });

  test("searches at run time, uses the best clone above the gate, else writes a card and records the gap", () => {
    const t = of("host");
    expect(t).toContain("## When your role has no clone");
    expect(t).toContain('nrv find-clone "<the demand: your role and this task, in a sentence>"');
    expect(t).toContain("<project folder>/<your area>/clones/<slug>.md");
    expect(t).toContain('nrv find-clone "<the same demand>" --record-gap --seat kitchen/host --card <card path>');
  });

  test("an expert-x follows the same rule; a member with a clone does not get it", () => {
    expect(of("director")).toContain("--record-gap --seat kitchen/director");
    expect(of("writer")).not.toContain("## When your role has no clone");
  });

  test("nrv find-clone --record-gap appends to the gap log it is pointed at", () => {
    const gaps = path.join(TMP, "cli-gaps.jsonl");
    const script = path.join(import.meta.dir, "..", "..", "_shared", "scripts", "find-clone.ts");
    const card = path.join(TMP, "out", "p", "host", "clones", "maitre-d.md");
    const r = Bun.spawnSync([process.execPath, script, "greet and seat guests", "--record-gap", "--seat", "kitchen/host", "--card", card], {
      env: { ...process.env, NIRVANA_CLONE_GAPS: gaps },
    });
    expect(r.exitCode).toBe(0);
    expect(readCloneGaps(gaps)).toEqual([expect.objectContaining({ source: "team", seat: "kitchen/host", demand: "greet and seat guests", card })]);
    const bad = Bun.spawnSync([process.execPath, script, "x", "--record-gap"], { env: { ...process.env, NIRVANA_CLONE_GAPS: gaps } });
    expect(bad.exitCode).toBe(2);
  });
});

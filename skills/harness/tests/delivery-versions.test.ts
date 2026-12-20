// The delivery as it was before each correction: kept once per content, compared, and put back without losing what is there.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { keepVersion, keptPath, listVersions, MAX_VERSIONS, restoreVersion, versionHistory, VERSIONS_DIR } from "../lib/delivery-versions.ts";
import { readRevisions, WENT_BACK } from "../lib/owner-revisions.ts";
import { snapshotFiles } from "../lib/revision-files.ts";
import { proposeLessons } from "../lib/seat-lessons.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-versions-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

let count = 0;
/** A run folder with a delivery in it. */
function run() {
  const root = path.join(TMP, `run-${++count}`);
  const runDir = path.join(root, "squads", "maker");
  const out = path.join(root, "deliverables");
  fs.mkdirSync(runDir, { recursive: true });
  let tick = 1_800_000_000;
  const write = (name: string, text: string) => {
    const file = path.join(out, ...name.split("/"));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    // Each write at a time of its own, as corrections are: two in one tick, of one size, would read as no change.
    fs.utimesSync(file, ++tick, tick);
  };
  const read = (name: string) => { try { return fs.readFileSync(path.join(out, ...name.split("/")), "utf8"); } catch { return null; } };
  const keep = (change: string, workDirs: string[] = []) => keepVersion({ runDir, outputsRoot: out, snapshot: snapshotFiles([out, ...workDirs], { skip: [root] }), before: "revision", change });
  return { root, runDir, out, write, read, keep };
}

describe("a version", () => {
  test("holds the delivery's files, and not what the run writes about itself", () => {
    const r = run();
    r.write("cover.svg", "<svg/>"); r.write("pages/one.md", "# One"); r.write("_SUMMARY.md", "what was done"); r.write("_work/draft.md", "draft");
    const v = r.keep("make the cover blue")!;
    expect(v.n).toBe(1);
    expect(v.files.map((f) => f.path)).toEqual(["cover.svg", "pages/one.md"]);
    // Kept with its extension, so anything opens it by path.
    expect(keptPath(r.runDir, v.files[0]!).endsWith(".svg")).toBe(true);
    expect(fs.readFileSync(keptPath(r.runDir, v.files[0]!), "utf8")).toBe("<svg/>");
  });

  test("keeps a content once, says what each correction changed, and one that changed nothing leaves no version behind", () => {
    const r = run();
    r.write("a.md", "a1"); r.write("b.md", "b1"); r.write("old.md", "old");
    r.keep("first");
    r.write("a.md", "a2"); r.write("new.md", "new"); fs.rmSync(path.join(r.out, "old.md"));
    r.keep("second");
    const kept = fs.readdirSync(path.join(r.runDir, VERSIONS_DIR, "files"));
    expect(kept.length).toBe(5); // a1, a2, b1, old, new
    r.keep("third, after one that changed nothing");
    expect(listVersions(r.runDir, r.out).map((v) => [v.n, v.change])).toEqual([[1, "first"], [2, "third, after one that changed nothing"]]);
    r.write("b.md", "b2");
    const [one, two] = versionHistory(r.runDir, r.out);
    expect(one!.changes).toEqual([{ path: "a.md", what: "changed" }, { path: "new.md", what: "added" }, { path: "old.md", what: "removed" }]);
    expect(two!.changes).toEqual([{ path: "b.md", what: "changed" }]);
  });

  test("the oldest goes when there are too many, with the contents only it had", () => {
    const r = run();
    for (let i = 0; i <= MAX_VERSIONS; i++) { r.write("a.md", `text ${i}`); r.keep(`change ${i}`); }
    const versions = listVersions(r.runDir, r.out);
    expect(versions.length).toBe(MAX_VERSIONS);
    expect(versions[0]!.n).toBe(2);
    expect(fs.readdirSync(path.join(r.runDir, VERSIONS_DIR, "files")).length).toBe(MAX_VERSIONS);
  });

  test("two deliveries in one folder keep versions of their own", () => {
    const r = run();
    r.write("a.md", "a");
    r.keep("one");
    const other = path.join(r.root, "other");
    fs.mkdirSync(other); fs.writeFileSync(path.join(other, "z.md"), "z");
    keepVersion({ runDir: r.runDir, outputsRoot: other, snapshot: snapshotFiles([other]), before: "revision", change: "two" });
    expect(listVersions(r.runDir, r.out).map((v) => v.change)).toEqual(["one"]);
    expect(listVersions(r.runDir, other).map((v) => [v.n, v.change])).toEqual([[1, "two"]]);
  });
});

describe("going back", () => {
  test("brings every file back, keeps what was there, and can be undone", () => {
    const r = run();
    r.write("a.md", "a1"); r.write("b.md", "b1"); r.write("gone.md", "gone");
    r.keep("rewrite a");
    r.write("a.md", "a2"); r.write("extra.md", "extra"); fs.rmSync(path.join(r.out, "gone.md"));
    const back = restoreVersion({ runDir: r.runDir, outputsRoot: r.out, n: 1 });
    expect([r.read("a.md"), r.read("b.md"), r.read("gone.md"), r.read("extra.md")]).toEqual(["a1", "b1", "gone", null]);
    expect(back.kept).toMatchObject({ n: 2, before: "restore", restored: 1 });
    expect(versionHistory(r.runDir, r.out)[1]!.changes.length).toBe(3);
    restoreVersion({ runDir: r.runDir, outputsRoot: r.out, n: 2 });
    expect([r.read("a.md"), r.read("gone.md"), r.read("extra.md")]).toEqual(["a2", null, "extra"]);
  });

  test("to how it already is changes nothing and keeps nothing", () => {
    const r = run();
    r.write("a.md", "a1");
    r.keep("a change that never came");
    expect(restoreVersion({ runDir: r.runDir, outputsRoot: r.out, n: 1 })).toMatchObject({ kept: null, changes: [] });
    expect(listVersions(r.runDir, r.out).length).toBe(1);
  });

  test("works in a folder the brief names, and nowhere else", () => {
    const r = run();
    const site = path.join(r.root, "..", `site-${count}`);
    fs.mkdirSync(site); fs.writeFileSync(path.join(site, "index.html"), "one");
    r.write("note.md", "note");
    r.keep("change the site", [site]);
    fs.writeFileSync(path.join(site, "index.html"), "two");
    const outside = () => restoreVersion({ runDir: r.runDir, outputsRoot: r.out, n: 1 });
    expect(outside).toThrow("outside the folders");
    expect(fs.readFileSync(path.join(site, "index.html"), "utf8")).toBe("two");
    restoreVersion({ runDir: r.runDir, outputsRoot: r.out, workDirs: [site], n: 1 });
    expect(fs.readFileSync(path.join(site, "index.html"), "utf8")).toBe("one");
  });

  test("a list someone changed writes nothing outside, and a copy that is gone touches nothing", () => {
    const r = run();
    r.write("a.md", "a1"); r.write("b.md", "b1");
    r.keep("change");
    r.write("a.md", "a2"); r.write("b.md", "b2");
    const index = path.join(r.runDir, VERSIONS_DIR, "versions.json");
    const good = fs.readFileSync(index, "utf8");
    for (const name of ["../../escape.md", path.join(TMP, "escape.md")]) {
      fs.writeFileSync(index, good.replace('"path": "a.md"', `"path": ${JSON.stringify(name)}`));
      expect(() => restoreVersion({ runDir: r.runDir, outputsRoot: r.out, n: 1 })).toThrow("outside the folders");
    }
    fs.writeFileSync(index, good);
    fs.rmSync(keptPath(r.runDir, listVersions(r.runDir, r.out)[0]!.files[1]!));
    expect(() => restoreVersion({ runDir: r.runDir, outputsRoot: r.out, n: 1 })).toThrow("is gone");
    expect([r.read("a.md"), r.read("b.md")]).toEqual(["a2", "b2"]);
  });
});

describe("nrv versions", () => {
  const NRV = path.resolve(import.meta.dir, "..", "scripts", "versions.ts");
  const cli = (cwd: string, args: string[], env: Record<string, string> = {}) => {
    const r = spawnSync(process.execPath, [NRV, ...args], { cwd, encoding: "utf8", env: { ...process.env, HOME: TMP, USERPROFILE: TMP, NIRVANA_RUN_LEDGER_DB: path.join(TMP, "ledger.sqlite"), HARNESS_LOGS_DIR: path.join(TMP, "logs"), NIRVANA_DISPATCH_ROLE: "", ...env } });
    return { code: r.status, text: `${r.stdout}${r.stderr}`, json: () => JSON.parse(r.stdout.trim().split("\n").at(-1)!) };
  };

  test("lists what is kept, goes back, tells the judge and the status, and proposes no lesson of it", () => {
    const project = path.join(TMP, "project");
    const root = path.join(project, "outputs", "the-run");
    const runDir = path.join(root, "squads", "maker");
    const out = path.join(root, "deliverables");
    fs.mkdirSync(runDir, { recursive: true }); fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(root, "brief.md"), "Write a note.");
    fs.writeFileSync(path.join(runDir, "session.json"), JSON.stringify({ project_id: "the-run", target_kind: "squad", target_slug: "maker", project_dir: runDir, project_root: project, outputs_root: out, session_id: "s" }));
    fs.writeFileSync(path.join(out, "note.md"), "one");
    fs.writeFileSync(path.join(out, "_STATUS.json"), JSON.stringify({ state: "delivered", gate: "pass", serious: [], reservations: null, exit_code: 0 }));
    expect(cli(project, ["the-run", "--json"]).json().deliveries[0].versions).toEqual([]);
    keepVersion({ runDir, outputsRoot: out, snapshot: snapshotFiles([out]), before: "revision", change: "shorter, please" });
    fs.writeFileSync(path.join(out, "note.md"), "two");

    const [version] = cli(project, ["the-run", "--json"]).json().deliveries[0].versions;
    expect(version).toMatchObject({ n: 1, change: "shorter, please", changes: [{ path: "note.md", what: "changed" }] });
    expect(fs.readFileSync(version.files[0].kept, "utf8")).toBe("one");
    expect(cli(project, ["the-run"]).text).toContain("then changed: note.md");

    expect(cli(project, ["the-run", "restore", "1"], { NIRVANA_DISPATCH_ROLE: "squad" }).text).toContain("refused");
    expect(cli(project, ["the-run", "restore", "9", "--json"]).json()).toMatchObject({ ok: false });
    expect(fs.readFileSync(path.join(out, "note.md"), "utf8")).toBe("two");

    expect(cli(project, ["the-run", "restore", "1", "--json"]).json()).toMatchObject({ ok: true, version: 1, kept_as: 2, changes: [{ path: "note.md", what: "changed" }] });
    expect(fs.readFileSync(path.join(out, "note.md"), "utf8")).toBe("one");
    expect(JSON.parse(fs.readFileSync(path.join(out, "_STATUS.json"), "utf8"))).toMatchObject({ state: "delivered", changed_files: ["note.md"], went_back: { version: 1 } });
    const revisions = readRevisions(runDir);
    expect(revisions.length).toBe(1);
    expect(revisions[0]!.startsWith(WENT_BACK)).toBe(true);
    expect(revisions[0]).toContain("shorter, please");
    expect(proposeLessons({ runDir, traceId: "the-run", entityKind: "squad", entity: "maker", seats: null }, path.join(TMP, "lessons"))).toEqual([]);
  }, 30_000);
});

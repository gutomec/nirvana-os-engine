// library-links.test.ts — a project that keeps to its own library uses items of
// the computer's by links: they are listed, indexed and found like its own, the
// folder in the library is never touched, and nothing is written over.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { entryFolder, entryFolders, isLink } from "../lib/library-links.js";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const LINK = path.join(SKILLS, "_shared", "scripts", "link.ts");
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-links-")));
const home = path.join(root, "home");
const library = { squads: path.join(home, "squads"), businesses: path.join(home, "businesses"), clones: path.join(home, "businesses", "_library", "dna") };
const dirLink = (target: string, at: string) => fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
}
const squad = (dir: string, name: string, version = "1.2.0") => write(path.join(dir, name, "squad.yaml"), [
  `name: ${name}`, `version: "${version}"`, 'protocol: "6.0"', "description: Closes the month of a small shop from its sales sheet.",
  "capabilities:", "  - id: month_close", "    description: Adds the sales of the month and writes the closing report.", "    produces: [closing-report]", "",
].join("\n"));
const clone = (dir: string, name: string) => {
  write(path.join(dir, name, "MANIFEST.yaml"), `manifest:\n  name: ${name}\n  display_name: "${name}"\n  version: 1.0.0\n  category: design\n`);
  write(path.join(dir, name, "agent", "AGENT.md"), `# ${name}\n`);
};

let count = 0;
function project(scope = "project"): string {
  const dir = path.join(root, `project-${++count}`);
  write(path.join(dir, ".nirvana", "project.yaml"), `schema_version: nirvana.project/v1alpha1\nscope: ${scope}\n`);
  return dir;
}

const childEnv = (extra: Record<string, string> = {}) => {
  const env: Record<string, string | undefined> = { ...process.env, HOME: home, USERPROFILE: home, NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_SCOPE_QUIET: "1", ...extra };
  for (const key of ["NIRVANA_SCOPE", "NIRVANA_PROJECT_ROOT", "SQUADS_DIR", "BUSINESSES_DIR", "BUSINESSES_LIBRARY", "DNA_LIBRARY", "SQUADS_REGISTRY_PATH", "BUSINESSES_REGISTRY_PATH", "NIRVANA_DISPATCH_ROLE", "NIRVANA_DISPATCH_DEPTH"]) if (!(key in extra)) delete env[key];
  return env as Record<string, string>;
};
function run(script: string, cwd: string, args: string[], extra?: Record<string, string>) {
  const r = Bun.spawnSync([process.execPath, script, ...args], { cwd, env: childEnv(extra) });
  return { status: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}
const link = (cwd: string, ...args: string[]) => {
  const r = run(LINK, cwd, [...args, "--json"]);
  return { status: r.status, ...(JSON.parse(r.stdout) as Record<string, any>) };
};
const item = (dir: string, kind: string, slug: string) => path.join(dir, ".nirvana", kind, slug);
const names = (list: Array<{ kind: string; slug: string }>) => list.map((x) => `${x.kind}:${x.slug}`).sort();
const entry = (dir: string, kind: string, slug: string) => (link(dir, "--list").entries as any[]).find((e) => e.kind === kind && e.slug === slug);

beforeAll(() => {
  squad(library.squads, "month-close");
  squad(library.squads, "brand-kit");
  for (const name of ["ann-writer", "bob-editor", "carl-unused"]) clone(library.clones, name);
  write(path.join(library.businesses, "small-shop", "business.yaml"), "name: small-shop\nversion: 1.0.0\ndescription: Runs the office of a small shop.\nsquads_preferred: [month-close, not-in-the-library]\n");
  write(path.join(library.businesses, "small-shop", "employees", "writer.md"), "---\nname: writer\nassigned_mind_clones:\n  - ann-writer\n  - copy/bob-editor\n  - gone-person\n---\n# Writer\n");
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe("what a library folder holds", () => {
  test("a link is the folder it points at; a file and a dead link are nothing", () => {
    const dir = path.join(root, "folder");
    fs.mkdirSync(path.join(dir, "own"), { recursive: true });
    fs.mkdirSync(path.join(root, "elsewhere", "gone"), { recursive: true });
    dirLink(path.join(library.squads, "month-close"), path.join(dir, "linked"));
    dirLink(path.join(root, "elsewhere", "gone"), path.join(dir, "dead"));
    fs.rmSync(path.join(root, "elsewhere"), { recursive: true });
    fs.writeFileSync(path.join(dir, "file"), "a Finder alias, a .lnk shortcut: a file");
    expect(entryFolder(path.join(dir, "linked"))).toEqual({ dir: path.join(library.squads, "month-close"), link: path.join(dir, "linked") });
    expect(entryFolders(dir).map((e) => e.name).sort()).toEqual(["linked", "own"]);
    expect(entryFolders(dir).find((e) => e.name === "own")!.link).toBeUndefined();
    expect([isLink(path.join(dir, "dead")), isLink(path.join(dir, "own")), isLink(path.join(dir, "file"))]).toEqual([true, false, false]);
    expect(entryFolders(path.join(root, "not-there"))).toEqual([]);
  });
});

describe("nrv link", () => {
  test("a linked squad and mind-clone are indexed like the project's own, with the paths of the library", () => {
    const dir = project();
    const r = link(dir, "squad", "month-close", "mind-clone:ann-writer");
    expect([r.status, r.ok, names(r.linked)]).toEqual([0, true, ["mind-clone:ann-writer", "squad:month-close"]]);
    expect(isLink(item(dir, "squads", "month-close"))).toBe(true);
    const squads = JSON.parse(fs.readFileSync(path.join(dir, ".nirvana", ".squads-registry.json"), "utf8")).squads;
    expect([squads["month-close"].version, squads["month-close"].capabilities.length]).toEqual(["1.2.0", 1]);
    expect(squads["month-close"].manifest_path).toBe(path.join(library.squads, "month-close", "squad.yaml"));
    const clones = JSON.parse(fs.readFileSync(path.join(dir, ".nirvana", ".mind-clones-registry.json"), "utf8")).mind_clones;
    expect(Object.keys(clones)).toEqual(["ann-writer"]);
    expect(entry(dir, "squad", "month-close").state).toBe("linked");
    expect(entry(dir, "squad", "brand-kit").state).toBe("available");
    // A second time changes nothing.
    expect(names(link(dir, "squad:month-close").already)).toEqual(["squad:month-close"]);
  }, 60_000);

  test("a home reached through a link: its items are still the library's, linked and taken out", () => {
    const dir = project();
    const alias = path.join(root, "home-by-a-link");
    dirLink(home, alias);
    const there = (...args: string[]) => JSON.parse(run(LINK, dir, [...args, "--json"], { HOME: alias, USERPROFILE: alias, NIRVANA_HOME: alias }).stdout);
    expect(names(there("squad", "month-close").linked)).toEqual(["squad:month-close"]);
    expect(there("--list").entries.find((e: any) => e.kind === "squad" && e.slug === "month-close").state).toBe("linked");
    expect(names(there("squad", "month-close").already)).toEqual(["squad:month-close"]);
    expect(names(there("squad", "month-close", "--remove").removed)).toEqual(["squad:month-close"]);
  }, 60_000);

  test("what changes in the library reaches the project with no new link", () => {
    const dir = project();
    squad(library.squads, "moving", "1.0.0");
    link(dir, "squad", "moving");
    squad(library.squads, "moving", "2.0.0");
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(path.join(library.squads, "moving", "squad.yaml"), later, later);
    run(path.join(SKILLS, "harness", "scripts", "index.ts"), dir, ["--if-stale", "--quiet"]);
    expect(JSON.parse(fs.readFileSync(path.join(dir, ".nirvana", ".squads-registry.json"), "utf8")).squads.moving.version).toBe("2.0.0");
  }, 60_000);

  test("a business brings the mind-clones and squads it works with, those the library has; --alone does not", () => {
    const dir = project();
    const r = link(dir, "business", "small-shop");
    expect(names(r.linked)).toEqual(["business:small-shop", "mind-clone:ann-writer", "mind-clone:bob-editor", "squad:month-close"]);
    expect(r.linked.find((x: any) => x.slug === "ann-writer").used_by).toBe("small-shop");
    expect(names(entry(dir, "business", "small-shop").uses)).toEqual(["mind-clone:ann-writer", "mind-clone:bob-editor", "squad:month-close"]);
    const alone = project();
    expect(names(link(alone, "business:small-shop", "--alone").linked)).toEqual(["business:small-shop"]);
  }, 60_000);

  test("an item of the project's own by that name is never written over, nor removed", () => {
    const dir = project();
    squad(path.join(dir, ".nirvana", "squads"), "month-close", "9.9.9");
    const before = fs.readFileSync(path.join(item(dir, "squads", "month-close"), "squad.yaml"), "utf8");
    const r = link(dir, "squad", "month-close", "brand-kit");
    expect([r.status, r.ok, names(r.linked), names(r.left)]).toEqual([1, false, ["squad:brand-kit"], ["squad:month-close"]]);
    expect(entry(dir, "squad", "month-close").state).toBe("own");
    const out = link(dir, "squad", "month-close", "brand-kit", "--remove");
    expect([names(out.removed), names(out.left)]).toEqual([["squad:brand-kit"], ["squad:month-close"]]);
    expect(fs.readFileSync(path.join(item(dir, "squads", "month-close"), "squad.yaml"), "utf8")).toBe(before);
    // A business that works with it keeps the project's version.
    expect(names(link(dir, "business", "small-shop").already)).toEqual(["squad:month-close"]);
    // A file by that name, as a Finder alias is, stays too.
    fs.writeFileSync(item(dir, "squads", "moving"), "alias");
    squad(library.squads, "moving");
    expect(names(link(dir, "squad", "moving").left)).toEqual(["squad:moving"]);
    expect(fs.readFileSync(item(dir, "squads", "moving"), "utf8")).toBe("alias");
  }, 60_000);

  test("--remove takes out the link and leaves the library as it was", () => {
    const dir = project();
    link(dir, "squad", "month-close");
    const r = link(dir, "squad", "month-close", "--remove");
    expect([r.status, names(r.removed)]).toEqual([0, ["squad:month-close"]]);
    expect(isLink(item(dir, "squads", "month-close"))).toBe(false);
    expect(fs.existsSync(path.join(library.squads, "month-close", "squad.yaml"))).toBe(true);
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, ".nirvana", ".squads-registry.json"), "utf8")).squads)).toEqual([]);
  }, 60_000);

  test("a link whose item left the library breaks nothing, is said, and can be taken out or made again", () => {
    const dir = project();
    for (const [kind, where] of [["squads", library.squads], ["businesses", library.businesses], ["mind-clones", library.clones]] as const) {
      fs.mkdirSync(path.join(where, "left-us"), { recursive: true });
      fs.mkdirSync(path.join(dir, ".nirvana", kind), { recursive: true });
      dirLink(path.join(where, "left-us"), item(dir, kind, "left-us"));
      fs.rmSync(path.join(where, "left-us"), { recursive: true });
    }
    link(dir, "squad", "brand-kit");
    const indexed = run(path.join(SKILLS, "harness", "scripts", "index.ts"), dir, ["--quiet"]);
    expect(indexed.status, indexed.stderr).toBe(0);
    expect(["squad", "business", "mind-clone"].map((kind) => entry(dir, kind, "left-us").state)).toEqual(["broken", "broken", "broken"]);
    expect(names(link(dir, "business:left-us", "mind-clone:left-us", "--remove").removed)).toEqual(["business:left-us", "mind-clone:left-us"]);
    squad(library.squads, "left-us");
    expect(entry(dir, "squad", "left-us").state).toBe("linked");
    fs.rmSync(path.join(library.squads, "left-us"), { recursive: true });
  }, 60_000);

  test("a folder of the library is linked by its path, and a business brings what it works with", () => {
    const dir = project();
    expect(names(link(dir, path.join(library.squads, "brand-kit")).linked)).toEqual(["squad:brand-kit"]);
    expect(names(link(dir, "~/squads/brand-kit").already)).toEqual(["squad:brand-kit"]);
    expect(names(link(dir, path.join(library.businesses, "small-shop")).linked)).toEqual(["business:small-shop", "mind-clone:ann-writer", "mind-clone:bob-editor", "squad:month-close"]);
    // The app names the folders in the environment, where no shell reads them.
    const other = project();
    const r = run(LINK, other, ["--json"], { NIRVANA_LINK_FOLDERS: JSON.stringify([path.join(library.squads, "brand-kit"), "not-absolute"]) });
    expect(names(JSON.parse(r.stdout).linked)).toEqual(["squad:brand-kit"]);
  }, 60_000);

  test("a folder kept elsewhere waits for --outside, works from there, and is listed and taken out as any link", () => {
    const away = path.join(root, "my work & más");
    squad(away, "tide-table", "3.0.0");
    clone(away, "dora-diver");
    write(path.join(away, "reef-office", "business.yaml"), "name: reef-office\nversion: 1.0.0\ndescription: Runs a reef.\nsquads_preferred: [month-close]\n");
    write(path.join(away, "reef-office", "employees", "guide.md"), "---\nname: guide\nassigned_mind_clones: [ann-writer]\n---\n");
    const dir = project();
    const asks = link(dir, path.join(away, "tide-table"), path.join(away, "reef-office"));
    expect([asks.status, asks.ok, asks.linked, names(asks.outside)]).toEqual([1, false, [], ["business:reef-office", "squad:tide-table"]]);
    expect(asks.outside.find((x: any) => x.kind === "squad").dir).toBe(path.join(away, "tide-table"));
    expect(fs.existsSync(path.join(dir, ".nirvana", "squads"))).toBe(false);
    const r = link(dir, path.join(away, "tide-table"), path.join(away, "reef-office"), path.join(away, "dora-diver"), "--outside");
    expect([r.status, names(r.linked)]).toEqual([0, ["business:reef-office", "mind-clone:ann-writer", "mind-clone:dora-diver", "squad:month-close", "squad:tide-table"]]);
    const squads = JSON.parse(fs.readFileSync(path.join(dir, ".nirvana", ".squads-registry.json"), "utf8")).squads;
    expect(squads["tide-table"].manifest_path).toBe(path.join(away, "tide-table", "squad.yaml"));
    const listed = entry(dir, "squad", "tide-table");
    expect([listed.state, listed.outside, listed.dir]).toEqual(["linked", true, path.join(away, "tide-table")]);
    expect(entry(dir, "squad", "month-close").outside).toBeUndefined();
    expect(names(link(dir, "squad:tide-table", "--remove").removed)).toEqual(["squad:tide-table"]);
    expect(fs.existsSync(path.join(away, "tide-table", "squad.yaml"))).toBe(true);
  }, 60_000);

  test("in a project that sees the computer's library, a folder kept elsewhere joins that library, and leaves it by its link", () => {
    const away = path.join(root, "away-two");
    squad(away, "kite-line");
    squad(away, "brand-kit", "9.9.9");
    const dir = project("global");
    expect(names(link(dir, path.join(library.squads, "brand-kit")).already)).toEqual(["squad:brand-kit"]);
    const r = link(dir, path.join(away, "kite-line"), path.join(away, "brand-kit"), "--outside");
    expect([names(r.linked), names(r.left)]).toEqual([["squad:kite-line"], ["squad:brand-kit"]]);
    expect(r.linked[0].path).toBe(path.join(library.squads, "kite-line"));
    expect(names(link(dir, path.join(away, "kite-line")).already)).toEqual(["squad:kite-line"]);
    const out = link(dir, "squad", "kite-line", "brand-kit", "--remove");
    expect([names(out.removed), names(out.left)]).toEqual([["squad:kite-line"], ["squad:brand-kit"]]);
    expect([fs.existsSync(path.join(away, "kite-line", "squad.yaml")), fs.existsSync(path.join(library.squads, "brand-kit", "squad.yaml"))]).toEqual([true, true]);
    // A project that sees both keeps what it links for itself.
    const merged = project("merge");
    expect(link(merged, path.join(away, "kite-line"), "--outside").linked[0].path).toBe(path.join(merged, ".nirvana", "squads", "kite-line"));
  }, 60_000);

  test("a folder that holds no item, one with a name of its own, and a running work", () => {
    const away = path.join(root, "away-three");
    write(path.join(away, "cluster", "manifest.yaml"), "kind: Deployment\n");
    fs.mkdirSync(path.join(away, "empty"), { recursive: true });
    fs.writeFileSync(path.join(away, "note.txt"), "a file");
    squad(away, "Conta do mês");
    write(path.join(away, "Conta do mês", "squad.yaml"), 'name: month-account\nversion: "1.0.0"\nprotocol: "6.0"\ndescription: Adds up the month.\n');
    const dir = project();
    const bad = link(dir, ...["cluster", "empty", "note.txt", "gone"].map((name) => path.join(away, name)), "--outside");
    expect([bad.linked, bad.left.map((x: any) => [path.basename(x.folder), x.code])]).toEqual([[], [["cluster", "no-item"], ["empty", "no-item"], ["note.txt", "not-a-folder"], ["gone", "not-a-folder"]]]);
    // One the project has as its own is here already.
    squad(path.join(dir, ".nirvana", "squads"), "home-made");
    expect(names(link(dir, item(dir, "squads", "home-made")).already)).toEqual(["squad:home-made"]);
    expect(names(link(dir, path.join(away, "Conta do mês"), "--outside").linked)).toEqual(["squad:month-account"]);
    const inWork = run(LINK, dir, ["--outside", "--json"], { NIRVANA_DISPATCH_DEPTH: "1", NIRVANA_DISPATCH_ROLE: "business", NIRVANA_LINK_FOLDERS: JSON.stringify([path.join(library.squads, "brand-kit")]) });
    expect(JSON.parse(inWork.stdout).ok, inWork.stdout).toBe(false);
    expect(fs.existsSync(item(dir, "squads", "brand-kit"))).toBe(false);
  }, 60_000);

  test("refuses outside an isolated project, what does not exist, a name that is a path, and a running work", () => {
    expect(link(project("merge"), "squad", "month-close").error).toContain("sees the computer's library already");
    expect(link(project("global"), "--list").error).toContain("sees the computer's library already");
    const plain = path.join(root, "plain");
    fs.mkdirSync(plain, { recursive: true });
    expect(link(plain, "squad", "month-close").error).toContain("not a Nirvana project");
    const dir = project();
    expect(names(link(dir, "squad", "nobody").left)).toEqual(["squad:nobody"]);
    for (const bad of ["../month-close", "a/b", ".."]) expect(link(dir, "squad", bad).error).toContain("is not the name of a squad");
    expect(link(dir, "bot:month-close").error).toContain("is not a kind");
    expect(link(dir, "squad", "--alona").error).toContain("there is no --alona");
    const inWork = run(LINK, dir, ["squad", "month-close", "--json"], { NIRVANA_DISPATCH_DEPTH: "1", NIRVANA_DISPATCH_ROLE: "business" });
    expect(JSON.parse(inWork.stdout).ok, inWork.stdout).toBe(false);
    expect(fs.existsSync(path.join(dir, ".nirvana", "squads", "month-close"))).toBe(false);
  }, 60_000);
});

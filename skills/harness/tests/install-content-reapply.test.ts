// install-content-reapply.test.ts — a pack update that carries the buyer's
// edits onto the new version (--reapply).
//
// The real overlay script in a temp home, as install-content-keep.test.ts runs
// it; validation and re-indexing skipped. Each case installs v1, edits the
// squad on disk the way a buyer would, and updates to v2.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SCRIPT = path.join(import.meta.dir, "..", "..", "_shared", "scripts", "install-content.ts");
const UNINSTALL = path.join(import.meta.dir, "..", "..", "_shared", "scripts", "uninstall-pack.ts");
const roots: string[] = [];
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

const hasGit = spawnSync("git", ["--version"], { windowsHide: true }).status === 0;

function home(): string {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-reapply-")); roots.push(h);
  return h;
}
/** A pack carrying one squad, `sq`, with the given files besides squad.yaml. */
function content(h: string, name: string, files: Record<string, string>): string {
  const c = path.join(h, "content", name);
  for (const k of ["squads", "businesses", "mind-clones"]) fs.mkdirSync(path.join(c, k), { recursive: true });
  const dir = path.join(c, "squads", "sq");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "squad.yaml"), "name: sq\n");
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), body);
  }
  return c;
}
function env(h: string): Record<string, string> {
  const e: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(NIRVANA_HOME|SQUADS_DIR|BUSINESSES_DIR|DNA_LIBRARY)$/.test(k)) continue;
    e[k] = v;
  }
  return Object.assign(e, { HOME: h, USERPROFILE: h, NIRVANA_HOME: h });
}
function run(h: string, c: string, args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, c, "--slug", "test-pack", "--skip-validate", "--no-index", ...args], { encoding: "utf8", env: env(h), cwd: h });
  return { code: r.status ?? -1, out: `${r.stdout}\n${r.stderr}` };
}
const file = (h: string, rel: string) => path.join(h, "squads", "sq", rel);
const read = (h: string, rel: string) => fs.readFileSync(file(h, rel), "utf8");
const edit = (h: string, rel: string, body: string) => fs.writeFileSync(file(h, rel), body);
const base = (h: string) => path.join(h, ".nirvana", "packs", "base", "test-pack", "squads", "sq");
const backups = (h: string) => path.join(h, ".nirvana", "backups", "packs", "test-pack");
function report(h: string) {
  const stamp = fs.readdirSync(backups(h))[0];
  return JSON.parse(fs.readFileSync(path.join(backups(h), stamp, "reapply-report.json"), "utf8"));
}

describe("pack update --reapply", () => {
  test("every overlay keeps the base it installed", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n" }), ["--version", "1"]).code).toBe(0);
    expect(fs.readFileSync(path.join(base(h), "a.md"), "utf8")).toBe("a1\n");
    expect(run(h, content(h, "v2", { "a.md": "a2\n" }), ["--version", "2"]).code).toBe(0);
    expect(fs.readFileSync(path.join(base(h), "a.md"), "utf8")).toBe("a2\n");
  }, spawnBudgetMs(2));

  test("a file only the buyer changed is kept; the pack's changes to other files arrive", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n", "b.md": "b1\n" }), ["--version", "1"]).code).toBe(0);
    edit(h, "a.md", "mine\n");
    const r = run(h, content(h, "v2", { "a.md": "a1\n", "b.md": "b2\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    expect(read(h, "a.md")).toBe("mine\n");
    expect(read(h, "b.md")).toBe("b2\n");
    expect(r.out).toContain("+ squads/sq: your change is on top of the new version");
    expect(report(h)).toEqual([{ kind: "squads", slug: "sq", status: "reapplied", files: [{ path: "a.md", outcome: "kept" }] }]);
    // The base is the pack's v2, not the merged copy: the next update finds the edit again.
    expect(fs.readFileSync(path.join(base(h), "a.md"), "utf8")).toBe("a1\n");
  }, spawnBudgetMs(2));

  test("a file the buyer added, or deleted, stays that way", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n", "gone.md": "g\n" }), ["--version", "1"]).code).toBe(0);
    edit(h, "extra.md", "added\n");
    fs.rmSync(file(h, "gone.md"));
    const r = run(h, content(h, "v2", { "a.md": "a2\n", "gone.md": "g\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    expect(read(h, "a.md")).toBe("a2\n");
    expect(read(h, "extra.md")).toBe("added\n");
    expect(fs.existsSync(file(h, "gone.md"))).toBe(false);
  }, spawnBudgetMs(2));

  test("when the new version already has the change, it is reported as covered", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n", "b.md": "b1\n" }), ["--version", "1"]).code).toBe(0);
    edit(h, "a.md", "fixed\n");
    const r = run(h, content(h, "v2", { "a.md": "fixed\n", "b.md": "b2\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    expect(read(h, "a.md")).toBe("fixed\n");
    expect(read(h, "b.md")).toBe("b2\n");
    expect(r.out).toContain("= squads/sq: the new version already has your change");
    expect(report(h)[0].status).toBe("covered");
  }, spawnBudgetMs(2));

  test.skipIf(!hasGit)("changes to different lines of one file are merged", () => {
    const h = home();
    const v1 = "one\ntwo\nthree\nfour\nfive\n";
    expect(run(h, content(h, "v1", { "a.md": v1 }), ["--version", "1"]).code).toBe(0);
    edit(h, "a.md", "ONE\ntwo\nthree\nfour\nfive\n");
    const r = run(h, content(h, "v2", { "a.md": "one\ntwo\nthree\nfour\nFIVE\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    expect(read(h, "a.md")).toBe("ONE\ntwo\nthree\nfour\nFIVE\n");
    expect(report(h)[0].files).toEqual([{ path: "a.md", outcome: "merged" }]);
  }, spawnBudgetMs(2));

  test("an overlap installs the new version and keeps the three sides", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n", "b.md": "b1\n" }), ["--version", "1"]).code).toBe(0);
    edit(h, "a.md", "mine\n");
    edit(h, "b.md", "mine too\n");
    const r = run(h, content(h, "v2", { "a.md": "theirs\n", "b.md": "b1\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    // Whole or nothing: b.md alone would merge, but the component has an overlap.
    expect(read(h, "a.md")).toBe("theirs\n");
    expect(read(h, "b.md")).toBe("b1\n");
    expect(r.out).toContain("! squads/sq: your change and the new version overlap");
    expect(r.out).toContain("overlapping: a.md");
    const stamp = fs.readdirSync(backups(h))[0];
    const sides = path.join(backups(h), stamp, "reapply", "squads", "sq");
    expect(fs.readFileSync(path.join(sides, "base", "a.md"), "utf8")).toBe("a1\n");
    expect(fs.readFileSync(path.join(sides, "local", "a.md"), "utf8")).toBe("mine\n");
    expect(fs.readFileSync(path.join(sides, "incoming", "a.md"), "utf8")).toBe("theirs\n");
    expect(fs.readFileSync(path.join(backups(h), stamp, "squads", "sq", "b.md"), "utf8")).toBe("mine too\n");
  }, spawnBudgetMs(2));

  test("generated surface files are taken from the new version, never merged", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n", "CHANGES.json": "{\"v\":1}\n" }), ["--version", "1"]).code).toBe(0);
    edit(h, "a.md", "mine\n");
    edit(h, "CHANGES.json", "{\"v\":\"local\"}\n");
    const r = run(h, content(h, "v2", { "a.md": "a1\n", "CHANGES.json": "{\"v\":2}\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    expect(read(h, "a.md")).toBe("mine\n");
    expect(read(h, "CHANGES.json")).toBe("{\"v\":2}\n");
    expect(report(h)[0].files).toContainEqual({ path: "CHANGES.json", outcome: "derived" });
  }, spawnBudgetMs(2));

  test("without a trustworthy base the component is backed up and replaced, as without the flag", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n" }), ["--version", "1"]).code).toBe(0);
    fs.rmSync(path.join(h, ".nirvana", "packs", "base"), { recursive: true, force: true }); // installed before bases were kept
    edit(h, "a.md", "mine\n");
    const r = run(h, content(h, "v2", { "a.md": "a2\n" }), ["--version", "2", "--reapply"]);
    expect(r.code, r.out).toBe(0);
    expect(read(h, "a.md")).toBe("a2\n");
    expect(r.out).toContain("no base from the last install");
    expect(r.out).toContain("BACKED UP: 1 component(s)");
  }, spawnBudgetMs(2));

  test("--dry --reapply names what it would do and touches nothing", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n", "b.md": "b1\n" }), ["--version", "1"]).code).toBe(0);
    edit(h, "a.md", "mine\n");
    const r = run(h, content(h, "v2", { "a.md": "a1\n", "b.md": "b2\n" }), ["--version", "2", "--reapply", "--dry"]);
    expect(r.code, r.out).toBe(0);
    expect(r.out).toContain("WOULD REAPPLY: 1 component(s)");
    expect(read(h, "b.md")).toBe("b1\n");
    expect(fs.existsSync(backups(h))).toBe(false);
  }, spawnBudgetMs(2));

  test("uninstalling the pack removes its bases", () => {
    const h = home();
    expect(run(h, content(h, "v1", { "a.md": "a1\n" }), ["--version", "1"]).code).toBe(0);
    expect(fs.existsSync(base(h))).toBe(true);
    const r = spawnSync(process.execPath, [UNINSTALL, "test-pack"], { encoding: "utf8", env: env(h), cwd: h });
    expect(r.status, `${r.stdout}\n${r.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(h, ".nirvana", "packs", "base", "test-pack"))).toBe(false);
  }, spawnBudgetMs(2));
});

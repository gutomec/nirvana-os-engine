// pack-changes.test.ts — what a pack's update changed, and taking back what it replaced.
//
// The real overlay and the real `nrv update <pack>` script in a temp home. What
// the user takes back stays theirs through the next updates, until they ask for
// the pack's copy again.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { componentOf, packNotes, takeFromPack } from "../../_shared/lib/pack-changes.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SKILLS = path.join(import.meta.dir, "..", "..");
const H = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-pack-changes-"));
afterAll(() => fs.rmSync(H, { recursive: true, force: true }));
const env: Record<string, string> = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !/^(SQUADS_DIR|BUSINESSES_DIR|DNA_LIBRARY)$/.test(k)) as [string, string][]);
Object.assign(env, { HOME: H, USERPROFILE: H, NIRVANA_HOME: H, NIRVANA_SKILLS_DIR: SKILLS });

const run = (script: string, args: string[]) => {
  const r = spawnSync(process.execPath, [path.join(SKILLS, "_shared", "scripts", script), ...args], { encoding: "utf8", env, cwd: H });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}`, stdout: r.stdout };
};
function pack(version: string, squads: Record<string, string>, changelog = ""): void {
  const root = path.join(H, "content", version), dir = path.join(root, "starter-pack");
  for (const [slug, text] of Object.entries(squads)) {
    fs.mkdirSync(path.join(dir, "squads", slug), { recursive: true });
    fs.writeFileSync(path.join(dir, "squads", slug, "squad.yaml"), `name: ${slug}\n`);
    fs.writeFileSync(path.join(dir, "squads", slug, "how.md"), text);
  }
  if (changelog) fs.writeFileSync(path.join(root, "CHANGELOG.md"), changelog);
  const r = run("install-content.ts", [dir, "--slug", "test-pack", "--version", version, "--skip-validate", "--no-index"]);
  expect(r.code, r.out).toBe(0);
}
const how = (slug: string) => path.join(H, "squads", slug, "how.md");
const last = () => JSON.parse(run("update-pack.ts", ["test-pack", "--changes", "--json"]).stdout).last;

describe("a pack's update", () => {
  test("says what it changed, gives back what it replaced, and leaves that alone from then on", () => {
    pack("1", { writer: "v1\n", singer: "s1\n", gone: "g\n" });
    expect(last()).toBeNull(); // a first install changed nothing
    fs.writeFileSync(how("writer"), "mine\n");
    fs.mkdirSync(path.join(H, "squads", "writer", "outputs"), { recursive: true });
    fs.writeFileSync(path.join(H, "squads", "writer", "outputs", "work.md"), "my work\n");
    const today = new Date().toISOString().slice(0, 10);
    pack("2", { writer: "v2\n", singer: "s2\n", newer: "n\n" }, `# Packs\n\n## ${today}: other\n\nOnly the Law Firm pack.\n\n## ${today}: sound\n\nThe Test Pack sings better.\n\n## 2020-01-01: old\n\nTest Pack, long ago.\n`);
    expect(last()).toMatchObject({ from: "1", to: "2", added: ["squads/newer"], updated: ["squads/singer", "squads/writer"], removed: ["squads/gone"], kept: [], notes: { "pt-BR": `## ${today}: sound\n\nThe Test Pack sings better.` } });
    expect(last().replaced.map((r: { component: string }) => r.component)).toEqual(["squads/writer"]);
    expect(fs.readFileSync(how("writer"), "utf8")).toBe("v2\n");

    const back = run("update-pack.ts", ["test-pack", "--restore", "squads/writer"]);
    expect(back.code, back.out).toBe(0);
    expect(fs.readFileSync(how("writer"), "utf8")).toBe("mine\n");
    expect(fs.readFileSync(path.join(H, "squads", "writer", "outputs", "work.md"), "utf8")).toBe("my work\n"); // run state untouched
    expect(run("update-pack.ts", ["test-pack", "--changes"]).out).not.toContain("--restore squads/writer"); // nothing left to take back

    pack("3", { writer: "v3\n", singer: "s2\n", newer: "n\n" });
    expect(fs.readFileSync(how("writer"), "utf8")).toBe("mine\n");
    expect(last()).toMatchObject({ from: "2", to: "3", updated: [], replaced: [], kept: ["squads/writer"] });

    // The pack's copy again, once the user asks for it: even at the version already installed.
    const before = process.env.NIRVANA_HOME;
    process.env.NIRVANA_HOME = H;
    try {
      expect(takeFromPack("test-pack", "squads/none").ok).toBe(false);
      expect(takeFromPack("test-pack", "squads/writer").ok).toBe(true);
    } finally { if (before === undefined) delete process.env.NIRVANA_HOME; else process.env.NIRVANA_HOME = before; }
    pack("3", { writer: "v3\n", singer: "s2\n", newer: "n\n" });
    expect(fs.readFileSync(how("writer"), "utf8")).toBe("v3\n");
  }, spawnBudgetMs(8));

  test("restores only what that update replaced, never a path of someone's choosing", () => {
    for (const wrong of ["squads/singer", "squads/../../x", "../squads/writer", "mind-clones/none", ""]) {
      const r = run("update-pack.ts", ["test-pack", "--restore", wrong]);
      expect(r.code, r.out).toBe(1);
    }
    expect(componentOf("squads/..")).toBeNull();
    expect(componentOf("squads/writer/x")).toBeNull();
    expect(componentOf("elsewhere/writer")).toBeNull();
    expect(componentOf("squads/writer")).toEqual({ kind: "squads", slug: "writer" });
  }, spawnBudgetMs(6));

  test("a changelog of another language is kept under it", () => {
    const dir = path.join(H, "notes");
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "CHANGELOG.md"), "## 2026-12-28: som\n\nReal Estate Sales canta.\n");
    fs.writeFileSync(path.join(dir, "CHANGELOG.en.md"), "## 2026-12-28: sound\n\nReal Estate Sales sings.\n");
    expect(packNotes(dir, "realestate-sales", "2026-12-20T10:00:00Z")).toEqual({ "pt-BR": "## 2026-12-28: som\n\nReal Estate Sales canta.", en: "## 2026-12-28: sound\n\nReal Estate Sales sings." });
    expect(packNotes(dir, "law-firm", "2026-12-20T10:00:00Z")).toEqual({});
    expect(packNotes(dir, "realestate-sales", "2026-12-29T10:00:00Z")).toEqual({});
  });
});

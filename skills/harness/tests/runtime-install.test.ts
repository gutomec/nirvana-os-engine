// runtime-install.test.ts — a skill copied into a runtime directory carries no
// node_modules, resolves its imports through the deps link BESIDE the skills
// root, and a scanner that follows symlinks (Codex's does) never reaches the
// dependency store from inside the root.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { copyDeps, depsLinkFor, ensureDepsLink, materializeRuntimeSkillCopy, pruneDepsLinkInside, removeLink } from "../../_shared/lib/runtime-install.ts";
import { COPY_MARKER } from "../../_shared/lib/runtime-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const roots: string[] = [];
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-rt-install-")); roots.push(home);
  // The shared store, with one package and a lot of entries around it.
  const store = path.join(home, ".nirvana", "node_modules");
  fs.mkdirSync(path.join(store, "fakedep"), { recursive: true });
  fs.writeFileSync(path.join(store, "fakedep", "package.json"), JSON.stringify({ name: "fakedep", main: "index.js" }));
  fs.writeFileSync(path.join(store, "fakedep", "index.js"), "module.exports = 42;\n");
  for (let i = 0; i < 300; i++) fs.mkdirSync(path.join(store, `pkg-${i}`, "lib"), { recursive: true });
  // The canonical skill: a script that needs the dependency.
  const skill = path.join(home, ".nirvana", "skills", "harness");
  fs.mkdirSync(path.join(skill, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(skill, "SKILL.md"), "---\nname: harness\ndescription: probe\n---\n");
  fs.writeFileSync(path.join(skill, "scripts", "probe.ts"), 'import v from "fakedep"; console.log(String(v));\n');
  // What the old installer left behind: a link inside the skill.
  fs.symlinkSync(store, path.join(skill, "node_modules"));
  const skillsDir = path.join(home, ".codex", "skills");
  return { home, store, skill, skillsDir };
}

/** Count entries a symlink-following, hidden-pruning scanner would visit under a root. */
function scanEntries(root: string): number {
  let n = 0;
  const seen = new Set<string>();
  const walk = (dir: string) => {
    let real: string; try { real = fs.realpathSync(dir); } catch { return; }
    if (seen.has(real)) return; seen.add(real);
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".")) continue;
      n++;
      const full = path.join(dir, e.name);
      let st: fs.Stats; try { st = fs.statSync(full); } catch { continue; }
      if (st.isDirectory()) walk(full);
    }
  };
  walk(root);
  return n;
}

describe("a link of an earlier install", () => {
  // On Windows it is a junction, which Bun's rmSync answered with EFAULT (issue #351).
  const kind = process.platform === "win32" ? "junction" as const : undefined;

  test("is replaced, and removed, without touching what it points at", () => {
    const { home, store } = fixture();
    const link = path.join(home, ".codex", "node_modules");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(store, link, kind);
    expect(ensureDepsLink(link, store)).toBe("linked");
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(store));
    removeLink(link);
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.existsSync(path.join(store, "fakedep", "index.js"))).toBe(true);
  });

  test("is replaced when what it pointed at is gone", () => {
    const { home, store } = fixture();
    const link = path.join(home, ".codex", "node_modules");
    const gone = path.join(home, "gone");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.mkdirSync(gone);
    fs.symlinkSync(gone, link, kind);
    fs.rmSync(gone, { recursive: true });
    expect(ensureDepsLink(link, store)).toBe("linked");
    expect(fs.existsSync(path.join(link, "fakedep"))).toBe(true);
  });
});

test("a second install brings the new packages, whatever command links the first one left", () => {
  const { home, store } = fixture();
  const pack = path.join(home, "pack", "node_modules");
  const release = (version: string) => {
    for (const name of ["zlast", "afirst"]) {
      fs.mkdirSync(path.join(pack, name), { recursive: true });
      fs.writeFileSync(path.join(pack, name, "package.json"), JSON.stringify({ name, version }));
    }
    // As `bun install` writes it: a link, and on Windows a file.
    const command = path.join(pack, ".bin", "afirst");
    fs.mkdirSync(path.dirname(command), { recursive: true });
    fs.rmSync(command, { force: true });
    if (process.platform === "win32") fs.writeFileSync(command, version);
    else fs.symlinkSync("../afirst/package.json", command);
  };
  // What an earlier version left: a link to the folder it was unpacked in, long gone.
  if (process.platform !== "win32") {
    fs.mkdirSync(path.join(store, ".bin"), { recursive: true });
    fs.symlinkSync(path.join(home, "gone", "afirst"), path.join(store, ".bin", "afirst"));
  }
  for (const version of ["1.0.0", "2.0.0"]) {
    release(version);
    copyDeps(pack, store, process.platform === "win32");
    for (const name of ["zlast", "afirst"]) expect(JSON.parse(fs.readFileSync(path.join(store, name, "package.json"), "utf8")).version).toBe(version);
  }
  expect(fs.existsSync(path.join(store, "fakedep", "index.js"))).toBe(true);
});

describe("runtime-install — no node_modules inside a skills root", () => {
  test("the copy has no node_modules, carries the marker, and the deps link sits beside the root", () => {
    const { store, skill, skillsDir } = fixture();
    const copy = path.join(skillsDir, "harness");
    materializeRuntimeSkillCopy(skill, copy);
    expect(fs.existsSync(path.join(copy, COPY_MARKER))).toBe(true);
    expect(fs.existsSync(path.join(copy, "scripts", "probe.ts"))).toBe(true);
    expect(() => fs.lstatSync(path.join(copy, "node_modules"))).toThrow();

    const link = depsLinkFor(skillsDir);
    expect(link).toBe(path.join(path.dirname(skillsDir), "node_modules"));
    expect(ensureDepsLink(link, store)).toBe("linked");
    expect(fs.realpathSync(link)).toBe(fs.realpathSync(store));
    // Re-running replaces the link and stays idempotent.
    expect(ensureDepsLink(link, store)).toBe("linked");
  });

  test("a script inside the copy resolves its dependency through the link above the root", () => {
    const { store, skill, skillsDir } = fixture();
    const copy = path.join(skillsDir, "harness");
    materializeRuntimeSkillCopy(skill, copy);
    ensureDepsLink(depsLinkFor(skillsDir), store);
    const r = spawnSync("bun", [path.join(copy, "scripts", "probe.ts")], { encoding: "utf8", cwd: os.tmpdir() });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("42");
  }, spawnBudgetMs(1));

  test("a symlinked skill still resolves once the per-skill link is pruned, through the link beside the canonical tree", () => {
    const { home, store, skill } = fixture();
    expect(pruneDepsLinkInside(skill)).toBe(true);
    expect(pruneDepsLinkInside(skill)).toBe(false); // nothing left to prune
    ensureDepsLink(path.join(home, ".nirvana", "skills", "node_modules"), store);
    const agents = path.join(home, ".agents", "skills");
    fs.mkdirSync(agents, { recursive: true });
    fs.symlinkSync(skill, path.join(agents, "harness"));
    const r = spawnSync("bun", [path.join(agents, "harness", "scripts", "probe.ts")], { encoding: "utf8", cwd: os.tmpdir() });
    expect(r.stderr).toBe("");
    expect(r.stdout.trim()).toBe("42");
  }, spawnBudgetMs(1));

  test("a scanner that follows symlinks never reaches the store from inside either root", () => {
    const { home, store, skill, skillsDir } = fixture();
    const before = scanEntries(path.dirname(skill)); // the old layout: the link is inside the skill
    expect(before).toBeGreaterThan(300);
    pruneDepsLinkInside(skill);
    materializeRuntimeSkillCopy(skill, path.join(skillsDir, "harness"));
    ensureDepsLink(depsLinkFor(skillsDir), store);
    ensureDepsLink(path.join(home, ".nirvana", "skills", "node_modules"), store);
    expect(scanEntries(skillsDir)).toBeLessThan(10);
    const agents = path.join(home, ".agents", "skills");
    fs.mkdirSync(agents, { recursive: true });
    fs.symlinkSync(skill, path.join(agents, "harness"));
    expect(scanEntries(agents)).toBeLessThan(10);
  });

  test("a real node_modules directory is never deleted", () => {
    const { store, skillsDir } = fixture();
    const link = depsLinkFor(skillsDir);
    fs.mkdirSync(path.join(link, "somebody-elses"), { recursive: true });
    expect(ensureDepsLink(link, store)).toBe("kept-real-dir");
    expect(fs.existsSync(path.join(link, "somebody-elses"))).toBe(true);
    expect(pruneDepsLinkInside(path.dirname(link))).toBe(false);
  });
});

describe("one rule, every installer", () => {
  test("no installer links a node_modules INTO a skill directory", () => {
    const repo = path.join(import.meta.dir, "..", "..", "..");
    const main = fs.readFileSync(path.join(repo, "scripts", "install.ts"), "utf8");
    const hooks = fs.readFileSync(path.join(repo, "skills", "_shared", "scripts", "install.ts"), "utf8");
    // The per-skill forms both installers used to write.
    expect(main).not.toMatch(/linkDeps\(join\(NIRVANA_SKILLS, s, "node_modules"\)\)/);
    expect(main).not.toMatch(/join\(linkPath, "node_modules"\)/);
    expect(hooks).not.toMatch(/symlinkSync\(rootNodeModules/);
  });
});

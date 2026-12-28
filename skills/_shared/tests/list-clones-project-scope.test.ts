// list-clones-project-scope.test.ts — a project's own clones are listed.
//
// list-clones read only the global DNA library, so a clone that lives in
// `<project>/.nirvana/mind-clones` was invisible to it while index-clones and
// dispatch resolved it fine.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const SCRIPT = path.join(import.meta.dir, "..", "scripts", "list-clones.ts");
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

describe("list-clones", () => {
  test("lists the clones of the project it runs in", () => {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-list-clones-")));
    roots.push(project);
    fs.mkdirSync(path.join(project, ".nirvana", "mind-clones", "jane-doe"), { recursive: true });
    fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "schema_version: nirvana.project/v1alpha1\n");
    fs.writeFileSync(path.join(project, ".nirvana", "mind-clones", "jane-doe", "MANIFEST.yaml"),
      'manifest:\n  name: jane-doe\n  display_name: "Jane Doe"\n  version: 1.0.0\n  category: design\n');
    const r = Bun.spawnSync([process.execPath, SCRIPT], {
      cwd: project,
      env: { ...process.env, NIRVANA_SCOPE: "project", NIRVANA_PROJECT_ROOT: project },
    });
    expect(r.stdout.toString()).toContain("jane-doe");
  });

  test("says of each one its name, its slug and what it is for, and finds it by those words", () => {
    const project = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-list-clones-")));
    roots.push(project);
    const write = (dir: string, text: string) => {
      fs.mkdirSync(path.join(project, ".nirvana", "mind-clones", dir), { recursive: true });
      fs.writeFileSync(path.join(project, ".nirvana", "mind-clones", dir, "MANIFEST.yaml"), text);
    };
    fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "schema_version: nirvana.project/v1alpha1\n");
    write("jane-doe", 'manifest:\n  name: jane-doe\n  display_name: "Jane Doe"\n  version: 1.0.0\nrouting:\n  one_liner: "Lighthouse engineer:\n    optics of the lamp and the keeper\'s rounds."\n');
    write("letters/john-roe", 'manifest:\n  name: john-roe\n  display_name: "John Roe"\n  version: 1.0.0\n');
    const list = (...words: string[]) =>
      Bun.spawnSync([process.execPath, SCRIPT, ...words], { cwd: project, env: { ...process.env, NIRVANA_SCOPE: "project", NIRVANA_PROJECT_ROOT: project } }).stdout.toString();
    const all = list();
    expect(all).toContain("  Jane Doe (jane-doe) — Lighthouse engineer: optics of the lamp and the keeper's rounds.\n");
    expect(all).toContain("\nletters/\n  John Roe (john-roe)\n");
    expect(all).toContain("total: 2 mind-clones\n");
    expect(all).not.toMatch(/DNA=|cov=|canonical/);
    expect(list("--short")).toContain("  Jane Doe (jane-doe)\n");
    const found = list("lamp", "keeper");
    expect(found).toContain("jane-doe");
    expect(found).not.toContain("john-roe");
  });
});

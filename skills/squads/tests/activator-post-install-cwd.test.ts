// activator-post-install-cwd.test.ts — a squad's post_install runs inside the
// squad's own directory, whatever directory `nrv activate` was started from.
// Before, the hooks inherited the caller's cwd: `nrv deps link .` linked that
// unrelated directory to the shared store, and a relative path such as
// `./scripts/check.sh` or `test -f ./squad.yaml` resolved against it and failed.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");
const ACTIVATOR = join(REPO, "skills", "squads", "lib", "activator.js");
const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function fixture(dependencies: string) {
  const root = mkdtempSync(join(tmpdir(), "activator-cwd-")); roots.push(root);
  const squadDir = join(root, "squads", "fixture-squad");
  mkdirSync(squadDir, { recursive: true });
  writeFileSync(join(squadDir, "squad.yaml"), 'name: fixture-squad\nversion: "1.0.0"\nprotocol: "5.0"\ndescription: test\n');
  writeFileSync(join(squadDir, "dependencies.yaml"), dependencies);
  const elsewhere = join(root, "caller-cwd");
  mkdirSync(elsewhere, { recursive: true });
  return { root, squadDir, elsewhere };
}
function activate(f: { root: string; squadDir: string; elsewhere: string }) {
  const r = spawnSync(process.execPath, [ACTIVATOR, "activate", "fixture-squad"], {
    encoding: "utf8",
    cwd: f.elsewhere,
    env: { ...process.env, NIRVANA_SKILLS_DIR: join(REPO, "skills"), NIRVANA_RESOLVED_SQUAD_PATH: f.squadDir, NIRVANA_STATE_DIR: join(f.root, "state"), NIRVANA_HOME: f.root },
  });
  return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr ?? "" };
}

describe("post_install working directory", () => {
  test("hooks run in the squad directory, not in the caller's", () => {
    const f = fixture("post_install:\n  - \"test -f ./squad.yaml\"\n  - \"touch ./hook-ran-here\"\n");
    const r = activate(f);
    expect(r.status, r.stderr).toBe(0);
    expect(r.json.steps.post_install.items.map((i: any) => i.status)).toEqual(["ok", "ok"]);
    expect(Bun.file(join(f.squadDir, "hook-ran-here")).size).toBe(0);
    expect(spawnSync("test", ["-e", join(f.elsewhere, "hook-ran-here")]).status).not.toBe(0);
  });

  test("the hook sees the squad directory as its pwd", () => {
    const f = fixture("post_install:\n  - \"pwd -P > ./pwd.txt\"\n");
    activate(f);
    const seen = require("node:fs").readFileSync(join(f.squadDir, "pwd.txt"), "utf8").trim();
    expect(seen).toBe(realpathSync(f.squadDir));
  });
});

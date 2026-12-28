// install-check-only-looks.test.ts — a check installs nothing, and the engine leaves the computer's Python alone.
//
// `install.ts --check` ran `pip install` in the person's own Python, with --break-system-packages when it was
// refused. `nrv init` runs that check, so the first project of a new computer waited for a download.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");
const made: string[] = [];
afterAll(() => { for (const dir of made) rmSync(dir, { recursive: true, force: true }); });

/** A home of its own, and a PATH whose installers write down that they were called. */
function computer() {
  const root = mkdtempSync(join(tmpdir(), "only-looks-"));
  made.push(root);
  const bin = join(root, "bin");
  const home = join(root, "home");
  const called = join(root, "called.log");
  mkdirSync(bin);
  mkdirSync(home);
  for (const name of ["pip", "pip3", "python3", "npm", "uv"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\necho "${name} $*" >> "${called}"\nexit 1\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const env = { ...process.env, HOME: home, USERPROFILE: home, NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: join(REPO, "skills"), NIRVANA_NO_UPDATE_CHECK: "1",
    PATH: [bin, dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter) };
  return { root, home, env, called: () => existsSync(called) ? readFileSync(called, "utf8") : "" };
}

describe.skipIf(process.platform === "win32")("a check only looks", () => {
  test("nrv init, the first in a new home, calls no installer", () => {
    const pc = computer();
    const run = spawnSync("bun", [join(REPO, "skills/_shared/scripts/init-project.ts"), join(pc.root, "project")], { env: pc.env, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    expect(existsSync(join(pc.root, "project", ".nirvana", "project.yaml"))).toBe(true);
    expect(pc.called()).toBe("");
    // What a person reads: it is ready, and what comes next. File by file is for --verbose.
    expect(run.stdout).toMatch(/Your project is ready: .*project\n.*Next: open your AI program in this folder/);
    expect(run.stdout).not.toMatch(/wrote |created |skipping /);
    const all = spawnSync("bun", [join(REPO, "skills/_shared/scripts/init-project.ts"), join(pc.root, "second"), "--verbose"], { env: pc.env, encoding: "utf8" });
    expect(all.stdout).toMatch(/wrote .*README\.md/);
  }, 30_000);

  test("install.ts --check and --dry call no installer and leave Python out", () => {
    for (const flag of ["--check", "--dry"]) {
      const pc = computer();
      const run = spawnSync("bun", [join(REPO, "skills/_shared/scripts/install.ts"), flag], { env: pc.env, encoding: "utf8" });
      expect(run.stdout + run.stderr).not.toMatch(/\bpip\b|pydantic/);
      expect(pc.called()).toBe("");
    }
  }, 30_000);
});

describe.skipIf(process.platform === "win32")("the v4 migration needs no Python", () => {
  const migrate = (manifest: string) => {
    const pc = computer();
    const legacy = join(pc.root, "legacy");
    mkdirSync(join(legacy, "old-squad", "workflows"), { recursive: true });
    writeFileSync(join(legacy, "old-squad", "squad.yaml"), manifest);
    writeFileSync(join(legacy, "old-squad", "workflows", "write.yaml"), "name: write\ndescription: Writes the copy.\nsteps: []\n");
    const run = spawnSync("bun", [join(REPO, "skills/squads/lib/migrate-v4-to-v5.js"), "old-squad"], {
      env: { ...pc.env, SQUADS_LEGACY_DIR: legacy, SQUADS_DIR: join(pc.root, "squads") }, encoding: "utf8" });
    return { pc, run, migrated: join(pc.root, "squads", "old-squad", "squad.yaml") };
  };

  test("a good squad is migrated", () => {
    const { pc, run, migrated } = migrate("name: old-squad\nversion: 1.0.0\nprotocol: '4.0'\ndescription: Writes copy for a shop.\ncomponents:\n  workflows:\n    - write.yaml\n");
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(readFileSync(migrated, "utf8")).toContain("protocol: \"5.0\"");
    expect(pc.called()).toBe("");
  }, 30_000);

  test("one the schema refuses says which field, and leaves nothing behind", () => {
    const { run, migrated } = migrate("name: Old Squad!\nversion: 1.0.0\nprotocol: '4.0'\ndescription: Writes copy for a shop.\ncomponents:\n  workflows:\n    - write.yaml\n");
    expect(run.status).toBe(1);
    expect(run.stdout).toMatch(/✗ old-squad {2}name: /);
    expect(existsSync(migrated)).toBe(false);
  }, 30_000);
});

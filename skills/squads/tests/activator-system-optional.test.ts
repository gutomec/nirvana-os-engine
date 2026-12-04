// activator-system-optional.test.ts — `optional: true` on a system tool means the
// squad runs without it. A missing optional tool is a warning the driving agent
// can read, never a failure: before, the flag was ignored, an install line that
// could not satisfy the check (a download page, a vendor installer) failed the
// whole squad on every machine without the tool.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const REPO = join(import.meta.dir, "..", "..", "..");
const ACTIVATOR = join(REPO, "skills", "squads", "lib", "activator.js");
const roots: string[] = [];
afterEach(() => { while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true }); });

function activate(dependencies: string) {
  const root = mkdtempSync(join(tmpdir(), "activator-optional-")); roots.push(root);
  const squadDir = join(root, "squads", "fixture-squad");
  mkdirSync(squadDir, { recursive: true });
  writeFileSync(join(squadDir, "squad.yaml"), 'name: fixture-squad\nversion: "1.0.0"\nprotocol: "5.0"\ndescription: test\n');
  writeFileSync(join(squadDir, "dependencies.yaml"), dependencies);
  const r = spawnSync(process.execPath, [ACTIVATOR, "activate", "fixture-squad"], {
    encoding: "utf8",
    env: { ...process.env, NIRVANA_SKILLS_DIR: join(REPO, "skills"), NIRVANA_RESOLVED_SQUAD_PATH: squadDir, NIRVANA_STATE_DIR: join(root, "state"), NIRVANA_HOME: root },
  });
  return { status: r.status, json: JSON.parse(r.stdout), stderr: r.stderr ?? "" };
}
const tool = (optional: boolean, install: string) => [
  "system:",
  "  - name: nirvana-absent-tool",
  '    check: "nirvana-absent-tool --version"',
  ...(optional ? ["    optional: true"] : []),
  ...(install ? ["    install:", `      darwin: "${install}"`, `      linux: "${install}"`, `      win32: "${install}"`] : []),
  "",
].join("\n");

describe("optional system tools", () => {
  test("an optional tool whose install cannot satisfy the check is a warning, not a failure", () => {
    const r = activate(tool(true, "true"));
    expect(r.status, r.stderr).toBe(0);
    expect(r.json.steps.system[0].status).toBe("optional_missing");
    expect(r.json.steps.system[0].cause).toBe("install_completed_but_check_failed");
    expect(r.json.failures).toHaveLength(0);
    expect(r.json.warnings.map((w: any) => w.status)).toEqual(["optional_missing"]);
  });

  test("an optional tool with no install line for this platform is a warning too", () => {
    const r = activate(tool(true, ""));
    expect(r.status, r.stderr).toBe(0);
    expect(r.json.steps.system[0].status).toBe("optional_missing");
    expect(r.json.steps.system[0].cause).toBe("install_unsupported_platform");
  });

  test("a required tool keeps failing the squad", () => {
    const r = activate(tool(false, "true"));
    expect(r.status).toBe(1);
    expect(r.json.steps.system[0].status).toBe("install_completed_but_check_failed");
    expect(r.json.failures).toHaveLength(1);
  });
});

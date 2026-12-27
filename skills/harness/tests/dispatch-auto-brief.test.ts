// `nrv dispatch "<brief>"` never worked, and two skills taught it for months.
//
// dispatch.ts reads the first positional as the BUSINESS SLUG and the second
// as the brief (dispatch.ts:211-212), so a lone brief left `brief` empty and
// the command exited 4 with "pass an inline brief". The form that names no
// business is `--auto`, where the first positional IS the brief. The entry
// skill, the Hermes bridge and the project contract now say so; this pins it.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fakeHomeEnv } from "./helpers/fake-home.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const DISPATCH = path.join(REPO, "skills", "harness", "scripts", "dispatch.ts");
const read = (rel: string) => fs.readFileSync(path.join(REPO, rel), "utf8");

describe("the documented shell-only dispatch form is one that parses", () => {
  test("a lone positional is a slug, not a brief: exit 4", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-dispatch-"));
    const r = spawnSync(process.execPath, [DISPATCH, "write a one-page report"], {
      env: fakeHomeEnv(home, { NIRVANA_SCOPE: "global" }), encoding: "utf8", cwd: home, timeout: 30_000,
    });
    expect(r.status).toBe(4);
    expect(`${r.stdout}${r.stderr}`).toMatch(/pass an inline brief/);
    // A sentence there is a request: the answer is the commands that have it done, with the request in them.
    for (const command of ['nrv dispatch --auto "write a one-page report" --exec', 'nrv dispatch --agent-x "write a one-page report" --exec', 'nrv find "write a one-page report"']) expect(r.stderr).toContain(command);
    // One word is a business with no brief: nothing to copy.
    const slug = spawnSync(process.execPath, [DISPATCH, "agencia"], { env: fakeHomeEnv(home, { NIRVANA_SCOPE: "global" }), encoding: "utf8", cwd: home, timeout: 30_000 });
    expect(slug.status).toBe(4);
    expect(slug.stderr).toContain("pass an inline brief or --brief-file");
    expect(slug.stderr).not.toContain("--auto \"agencia\"");
    fs.rmSync(home, { recursive: true, force: true });
  }, spawnBudgetMs(2));

  test("with --auto the first positional is the brief", () => {
    // Source-level: running --auto for real routes and dispatches. The parse
    // rule is one line and it is the whole point.
    const src = read("skills/harness/scripts/dispatch.ts");
    expect(src).toMatch(/const inlineBrief = \(autoMode \|\| explicitTarget\) \? positional\[0\] : positional\[1\];/);
  });

  test("without --exec the command refuses and prints the form that carries it", () => {
    // Measured 2026-09-16: `nrv dispatch --auto "<brief>" --runtime=grok-cli`
    // exited having written brief.md, agent-prompt.md and HANDOFF.json, and
    // its last line read "(exit 3 — nothing dispatched, nothing judged;
    // delivery only with --exec)". A shell-only runtime has nobody to paste
    // the prompt into; --exec is the whole delivery. Now the command refuses
    // before it writes anything, and --scaffold-only is the explicit way to
    // ask for the folder alone.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-dispatch-"));
    const r = spawnSync(process.execPath, [DISPATCH, "--auto", "write a one-page report"], {
      env: fakeHomeEnv(home, { NIRVANA_SCOPE: "global", NRV_HOST_ANCESTRY: "0" }), encoding: "utf8", cwd: home, timeout: 30_000,
    });
    expect(r.status).toBe(4);
    expect(r.stderr).toContain('nrv dispatch --auto "write a one-page report" --exec');
    // Nothing of the engine's: no outputs, no store, no logs (a runtime cache such
    // as ~/Library, ~/AppData or Bun's own ~/.bun on Linux may appear).
    expect(fs.readdirSync(home).filter((name) => !["Library", "AppData", ".bun"].includes(name))).toEqual([]);
    fs.rmSync(home, { recursive: true, force: true });
    const src = read("skills/harness/scripts/dispatch.ts");
    expect(src).toMatch(/function wantsExec\(\)/);
    expect(src).toMatch(/delivery only with --exec/);
  });

  test("every place that teaches the shell-only form teaches --auto --exec", () => {
    for (const rel of [
      "skills/nirvana/SKILL.md",
      "skills/_shared/adapters/hermes/skills/nirvana/nirvana-os-hermes/SKILL.md",
      "skills/_shared/templates/AGENTS.md",
      "AGENTS.md",
      "AGENT-QUICKSTART.md",
    ]) {
      const text = read(rel);
      expect(text, rel).toMatch(/nrv dispatch --auto --exec "/);
      expect(text, rel).not.toMatch(/nrv dispatch --auto "/);
      expect(text, rel).not.toMatch(/nrv dispatch "</);
    }
  });
});

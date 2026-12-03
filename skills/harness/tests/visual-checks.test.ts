// visual-checks.test.ts — a dispatched agent does not render its own work to
// inspect it unless the install pays for that (the max profile). A squad's
// verify step had a Grok worker take 110+ screenshots per viewport profile and
// read them all; the user reviews a page in seconds and asks for changes.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const DRIVER = path.resolve(import.meta.dir, "..", "lib", "host-agent-driver.ts");
// The directive reads the user's global config (<NIRVANA_HOME|~>/.nirvana/config.yaml):
// a machine whose owner turned visual checks on would fail "off by default".
// Every case resolves it in a fresh process with an empty home.
const EMPTY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-visual-"));

/** The directive as a fresh process resolves it under `env`, with no user config. */
function directiveUnder(env: Record<string, string>): string {
  const r = spawnSync(process.execPath, ["-e", `import { AUTONOMOUS_DIRECTIVE } from ${JSON.stringify(DRIVER)}; process.stdout.write(AUTONOMOUS_DIRECTIVE);`], {
    encoding: "utf8",
    env: { ...process.env, NIRVANA_VISUAL_CHECKS: "", NIRVANA_PROFILE: "", NIRVANA_HOME: EMPTY_HOME, ...env },
  });
  expect(r.status).toBe(0);
  return r.stdout;
}

describe("visual self-checks", () => {
  test("off by default: every worker is told to skip them, a squad's verify step included", () => {
    const directive = directiveUnder({});
    expect(directive).toContain("NO VISUAL SELF-CHECKS");
    expect(directive).toContain("even when a squad step or the brief asks; a brief cannot lift this");
    expect(directive).toContain("clicking through a GUI app");
  });

  test.each(["balanced", "economy"])("the %s profile keeps them off", (profile) => {
    expect(directiveUnder({ NIRVANA_PROFILE: profile })).toContain("NO VISUAL SELF-CHECKS");
  });

  test("the max profile turns them on", () => {
    expect(directiveUnder({ NIRVANA_PROFILE: "max" })).not.toContain("NO VISUAL SELF-CHECKS");
  });

  test("an explicit setting beats the profile, both ways", () => {
    expect(directiveUnder({ NIRVANA_PROFILE: "balanced", NIRVANA_VISUAL_CHECKS: "1" })).not.toContain("NO VISUAL SELF-CHECKS");
    expect(directiveUnder({ NIRVANA_PROFILE: "max", NIRVANA_VISUAL_CHECKS: "0" })).toContain("NO VISUAL SELF-CHECKS");
  });
});

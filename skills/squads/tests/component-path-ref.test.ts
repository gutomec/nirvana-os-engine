/**
 * A `components.workflows` entry written as a path without its extension
 * (`workflows/alpha`) resolves, as SQUAD_PROTOCOL_V6 §28.6 says, in the
 * validator `build-all-packs.sh` runs (`validate-squad.ts` →
 * `capability-validator.js`). Before 0.19.2 only a bare name tried the
 * extensions, so the form the v6 gate asks for failed the pack build.
 */
import { afterAll, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify } from "yaml";
import { tmpRoot, v6MarkdownSquad } from "../../_shared/tests/fixtures/protocol-entities.ts";

const ROOTS: string[] = [];
afterAll(() => { for (const r of ROOTS) try { rmSync(r, { recursive: true, force: true }); } catch {} });
const VALIDATE = resolve(import.meta.dir, "..", "scripts", "validate-squad.ts");

function squadWith(entry: string): string {
  const r = tmpRoot(); ROOTS.push(r);
  const dir = v6MarkdownSquad(r);
  const file = join(dir, "squad.yaml");
  const m = parseYaml(readFileSync(file, "utf8"));
  m.components = { ...(m.components ?? {}), workflows: [entry] };
  for (const c of m.capabilities ?? []) if (c?.invoke?.type === "workflow") c.invoke.ref = "workflows/alpha";
  writeFileSync(file, stringify(m));
  return dir;
}
// validate-squad.ts loads capability-validator.js from the skills dir it is told about.
const SKILLS = resolve(import.meta.dir, "..", "..");
const run = (dir: string) => Bun.spawnSync(["bun", VALIDATE, dir], { stdout: "pipe", stderr: "pipe", env: { ...process.env, NIRVANA_SKILLS_DIR: SKILLS } });

for (const entry of ["workflows/alpha", "workflows/alpha.md", "alpha", "alpha.md"]) {
  test(`components.workflows entry "${entry}" resolves`, () => {
    const out = run(squadWith(entry)).stdout.toString();
    expect(out).not.toContain("file not found");
    expect(out).toContain("[PASS] v6 manifest valid");
    expect(out).not.toContain("does not resolve on disk");
  });
}

test("an entry that names no file still fails", () => {
  const out = run(squadWith("workflows/missing")).stdout.toString();
  expect(out).toContain("components.workflows: file not found: workflows/missing");
});

// blueprint-markers.test.ts — the engine's block and the blueprint's block
// share AGENTS.md (and a CLAUDE.md or GEMINI.md the project keeps), and each
// side replaces only its own.
//
// init-project.ts ends an engine block it refreshes at the next marker of the
// `<!-- nirvana-os:<name>:v<n> -->` family, or at EOF. A marker outside that
// family after the engine's block would be erased on the next contract bump,
// so the blueprint's block opens with `<!-- nirvana-os:blueprint:v1 -->` and
// closes with `<!-- /nirvana-os:blueprint -->`. Re-running the engine's init,
// refreshing an older contract and updating the blueprint leave exactly one
// block of each, and the person's lines above, between and below them stay.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { withRulesBlock } from "../../_shared/lib/blueprint.ts";
import { BLUEPRINT_TIMEOUT_MS, count, makeSandbox, read, RULE, writeBlueprint, writeFiles } from "./helpers/blueprint-sandbox.ts";

const sb = makeSandbox("nrv-blueprint-markers-");
afterAll(() => sb.dispose());

const FILES = ["AGENTS.md", "CLAUDE.md", "GEMINI.md"];
const OPEN = "<!-- nirvana-os:blueprint:v1 -->";
const CLOSE = "<!-- /nirvana-os:blueprint -->";
const ON_DEMAND = "<!-- nirvana-os:on-demand-contract:v4 -->";
const SECOND_RULE = "End every answer with BLUEPRINT-END.";

beforeAll(() => {
  const src = writeBlueprint(path.join(sb.root, "src"), "greeter");
  expect(sb.blueprint("install", src).status).toBe(0);
  expect(sb.blueprint("release", "greeter", "--version", "1.0.0", "--notes", "First.").status).toBe(0);
  // 1.0.1 changes only the rules, so its release is ready for the update tests.
  writeFiles(path.join(sb.library, "greeter"), { "AGENTS.blueprint.md": `# Rules\n\n${RULE}\n${SECOND_RULE}\n` });
});

/** A project born from greeter 1.0.0, with the person's lines above, between and below the two blocks. */
function bornProject(name: string): string {
  const dir = path.join(sb.root, name);
  expect(sb.init(dir, "--blueprint", "greeter@1.0.0").status).toBe(0);
  // Only AGENTS.md is made; a CLAUDE.md and a GEMINI.md an earlier engine made
  // are kept up to date beside it, so the project gets the two as copies.
  for (const f of FILES.slice(1)) {
    expect(fs.existsSync(path.join(dir, f))).toBe(false);
    fs.copyFileSync(path.join(dir, "AGENTS.md"), path.join(dir, f));
  }
  for (const f of FILES) {
    const text = read(dir, f).replace(OPEN, `PERSON-BETWEEN\n\n${OPEN}`);
    fs.writeFileSync(path.join(dir, f), `# My project\nPERSON-ABOVE\n\n${text}\nPERSON-BELOW\n`);
  }
  return dir;
}

function expectOneOfEach(dir: string, engineMarker = ON_DEMAND): void {
  for (const f of FILES) {
    const text = read(dir, f);
    expect(count(text, engineMarker)).toBe(1);
    expect(count(text, OPEN)).toBe(1);
    expect(count(text, CLOSE)).toBe(1);
    expect(count(text, RULE)).toBe(1);
    for (const line of ["PERSON-ABOVE", "PERSON-BETWEEN", "PERSON-BELOW"]) expect(count(text, line)).toBe(1);
    expect(text.indexOf("PERSON-ABOVE")).toBeLessThan(text.indexOf(engineMarker));
    expect(text.indexOf(engineMarker)).toBeLessThan(text.indexOf(OPEN));
    expect(text.indexOf(CLOSE)).toBeLessThan(text.indexOf("PERSON-BELOW"));
  }
}

describe("each side replaces only its own block", () => {
  test("running the engine's init again changes nothing", () => {
    const dir = bornProject("again");
    const before = FILES.map((f) => read(dir, f));
    expect(sb.init(dir).status).toBe(0);
    expect(FILES.map((f) => read(dir, f))).toEqual(before);
    expectOneOfEach(dir);
  }, BLUEPRINT_TIMEOUT_MS);

  test("an older on-demand note is refreshed with the blueprint's block after it", () => {
    const dir = bornProject("older-on-demand");
    for (const f of FILES) {
      // A v3 note, whose last sentence ends it, in place of the current one.
      const text = read(dir, f);
      const start = text.indexOf(ON_DEMAND);
      const end = text.indexOf("never invoke Nirvana again.") + "never invoke Nirvana again.".length;
      const v3 = ["<!-- nirvana-os:on-demand-contract:v3 -->", "## Nirvana-OS: installed, out of the way", "OLD-NOTE-MUST-GO", "brief yourself and never invoke Nirvana again."].join("\n");
      fs.writeFileSync(path.join(dir, f), text.slice(0, start) + v3 + text.slice(end));
    }
    expect(sb.init(dir).status).toBe(0);
    for (const f of FILES) {
      expect(read(dir, f)).not.toContain("OLD-NOTE-MUST-GO");
      expect(read(dir, f)).not.toContain("on-demand-contract:v3");
    }
    expectOneOfEach(dir);
  }, BLUEPRINT_TIMEOUT_MS);

  test("an older invocation contract ends at the blueprint's block, which survives the refresh", () => {
    // The v3 contract has no last line of its own: it ends at the next marker
    // of the family, here the blueprint's opening one.
    const dir = path.join(sb.root, "older-invocation");
    expect(sb.init(dir, "--blueprint", "greeter@1.0.0").status).toBe(0);
    for (const f of FILES) {
      const block = read(dir, "AGENTS.md").slice(read(dir, "AGENTS.md").indexOf(OPEN));
      fs.writeFileSync(path.join(dir, f), ["# Mine", "PERSON-ABOVE", "", "<!-- nirvana-os:invocation-contract:v3 -->", "# Project guidelines (old)", "OLD-LINE-MUST-GO", "", block, "PERSON-BELOW", ""].join("\n"));
    }
    const r = sb.init(dir, "--orchestrators=always");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("refreshed invocation contract (v3 → v4)");
    for (const f of FILES) {
      const text = read(dir, f);
      expect(text).not.toContain("OLD-LINE-MUST-GO");
      expect(count(text, "<!-- nirvana-os:invocation-contract:v4 -->")).toBe(1);
      expect(count(text, "<!-- nirvana-os:writing-contract:v2 -->")).toBe(1);
      expect(count(text, OPEN)).toBe(1);
      expect(count(text, CLOSE)).toBe(1);
      expect(count(text, RULE)).toBe(1);
      expect(text).toContain("PERSON-ABOVE");
      expect(text).toContain("PERSON-BELOW");
      expect(text.indexOf("invocation-contract:v4")).toBeLessThan(text.indexOf(OPEN));
    }
    // And back to on-demand: the full contract becomes the note, the block stays.
    expect(sb.init(dir, "--orchestrators=on-demand").status).toBe(0);
    for (const f of FILES) {
      const text = read(dir, f);
      expect(count(text, ON_DEMAND)).toBe(1);
      expect(text).not.toContain("invocation-contract:v4");
      expect(count(text, OPEN)).toBe(1);
      expect(count(text, RULE)).toBe(1);
    }
  }, BLUEPRINT_TIMEOUT_MS);

  test("an engine block never runs past a closing marker", () => {
    // An old engine marker pasted inside the blueprint's block used to take
    // everything to the end of the file with it: the block's end and the
    // person's lines below.
    const dir = path.join(sb.root, "closing-boundary");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "AGENTS.md"), [OPEN, RULE, "<!-- nirvana-os:invocation-contract:v3 -->", "OLD-LINE-MUST-GO", CLOSE, "PERSON-BELOW", ""].join("\n"));
    expect(sb.init(dir).status).toBe(0);
    const text = read(dir, "AGENTS.md");
    expect(text).not.toContain("OLD-LINE-MUST-GO");
    expect(count(text, CLOSE)).toBe(1);
    expect(text).toContain("PERSON-BELOW");
    expect(text.indexOf(CLOSE)).toBeLessThan(text.indexOf("PERSON-BELOW"));
  }, BLUEPRINT_TIMEOUT_MS);

  test("the blueprint's update replaces its block in place and leaves the engine's alone", () => {
    const dir = bornProject("update");
    const engineBlock = (f: string) => { const t = read(dir, f); return t.slice(t.indexOf(ON_DEMAND), t.indexOf("PERSON-BETWEEN")); };
    const before = FILES.map(engineBlock);
    expect(sb.blueprint("release", "greeter", "--version", "1.0.1", "--notes", "A second rule.").status).toBe(0);
    expect(sb.blueprint("update", dir).status).toBe(0);
    expect(FILES.map(engineBlock)).toEqual(before);
    expectOneOfEach(dir);
    for (const f of FILES) {
      expect(read(dir, f)).toContain(SECOND_RULE);
      expect(read(dir, f)).toContain("<!-- blueprint greeter 1.0.1:");
    }
    // And the engine's init after it.
    expect(sb.init(dir).status).toBe(0);
    expectOneOfEach(dir);
  }, BLUEPRINT_TIMEOUT_MS);
});

describe("withRulesBlock", () => {
  const block = (rule: string) => `${OPEN}\n${rule}\n${CLOSE}\n`;

  test("appends after everything when absent, replaces in place when present", () => {
    const first = withRulesBlock("# Mine\nengine block\n", block("RULE-A"));
    expect(first).toBe(`# Mine\nengine block\n\n${block("RULE-A")}`);
    const edited = `ABOVE\n${first}BELOW\n`;
    expect(withRulesBlock(edited, block("RULE-B"))).toBe(`ABOVE\n# Mine\nengine block\n\n${block("RULE-B")}BELOW\n`);
  });

  test("a second copy of the block goes; Windows line ends stay", () => {
    const twice = `x\n${block("A")}y\n${block("A")}z\n`;
    const once = withRulesBlock(twice, block("B"));
    expect(count(once, OPEN)).toBe(1);
    expect(once).toBe(`x\n${block("B")}y\nz\n`);
    const crlf = withRulesBlock("one\r\ntwo\r\n", block("C"));
    expect(crlf).toBe(`one\r\ntwo\r\n\r\n${OPEN}\r\nC\r\n${CLOSE}\r\n`);
  });
});

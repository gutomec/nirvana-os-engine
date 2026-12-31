// runtime-rules-source.test.ts — what the cockpit writes, the engine reads.
//
// Three subsystems once had three ideas of where a person's rules live: someone
// could open the cockpit, write "USE_CODEX: when images need generating", press
// save, see it kept, and no dispatch on that machine would ever consult it. The
// cockpit, `nrv config` and the dispatch now share one place, the
// `runtime_rules` of config.yaml.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadRuntimeRules } from "../lib/runtime-rules.ts";
import { setSetting } from "../../_shared/lib/settings.ts";

/** An empty home of the engine's own: a host app's runtime-policy.json on this computer would set every rule aside. */
const ALONE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-rules-home-"));
afterAll(() => fs.rmSync(ALONE_HOME, { recursive: true, force: true }));
const alone = { NIRVANA_HOME: ALONE_HOME } as NodeJS.ProcessEnv;

const roots: string[] = [];
afterEach(() => { fs.rmSync(path.join(ALONE_HOME, ".nirvana"), { recursive: true, force: true }); });
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
function project(rules: Record<string, string>): string {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-rules-")));
  roots.push(root);
  fs.mkdirSync(path.join(root, ".nirvana"), { recursive: true });
  fs.writeFileSync(path.join(root, ".nirvana", "project.yaml"), "{}\n");
  fs.writeFileSync(path.join(root, ".nirvana", "config.yaml"), `runtime_rules:\n${Object.entries(rules).map(([key, rule]) => `  ${key}: ${rule}\n`).join("")}`);
  return root;
}

describe("a rule kept in the settings reaches the dispatch", () => {
  test("a global one, set the way the cockpit and nrv config set it", () => {
    setSetting("runtime_rules.use_codex", "for images", { scope: "global", env: alone });
    expect(loadRuntimeRules(null, alone).map((r) => [r.envKey, r.rule])).toEqual([["USE_CODEX", "for images"]]);
  });

  test("the project's own wins over it", () => {
    setSetting("runtime_rules.use_codex", "for images", { scope: "global", env: alone });
    const rules = loadRuntimeRules(project({ use_codex: "from the project" }), alone);
    expect(rules.map((r) => [r.envKey, r.rule])).toEqual([["USE_CODEX", "from the project"]]);
  });

  test("the server's rules are the settings' rules", () => {
    const server = fs.readFileSync(path.join(import.meta.dir, "..", "lib", "glance", "server.ts"), "utf8");
    expect(server).toContain("runtimeRuleLayers(");
    expect(server).not.toContain('".env")');
  });
});

describe("a USE_ variable that is not a rule", () => {
  // `USE_` is a common prefix in the wild. A CI runner with Bazel exports
  // USE_BAZEL_FALLBACK_VERSION, and every `nrv` call on that machine used to
  // print "[runtime-rules] unknown runtime ..." at it — alarming, useless, and
  // measured on this repo's own CI. A typo inside `runtime_rules` is a different
  // thing: that section holds only these rules, so it is still worth saying.
  function captureStderr(fn: () => void): string {
    const original = console.error;
    let out = "";
    console.error = (...args: unknown[]) => { out += args.join(" ") + "\n"; };
    try { fn(); } finally { console.error = original; }
    return out;
  }

  test("a stray one in the ambient environment is ignored in silence", () => {
    const err = captureStderr(() => loadRuntimeRules(null, { ...alone, USE_BAZEL_FALLBACK_VERSION: "8.1.0" }));
    expect(err).toBe("");
  });

  test("and it still produces no rule", () => {
    expect(loadRuntimeRules(null, { ...alone, USE_BAZEL_FALLBACK_VERSION: "8.1.0" })).toEqual([]);
  });

  test("a real rule in the same environment is still read", () => {
    const rules = loadRuntimeRules(null, { ...alone, USE_BAZEL_FALLBACK_VERSION: "8.1.0", USE_CODEX: "for code review" });
    expect(rules.map((r) => r.runtime)).toEqual(["codex"]);
  });

  test("a rule written by hand for a program that does not exist is reported", () => {
    const dir = project({ use_claude_kode: "for prose" });
    const err = captureStderr(() => loadRuntimeRules(dir, alone));
    expect(err).toContain("use_claude_kode");
    expect(err).toContain("rule ignored");
  });
});

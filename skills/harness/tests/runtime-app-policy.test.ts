// runtime-app-policy.test.ts — a host app's settings decide the runtime of the work.
//
// Nirvana Desktop writes runtime-policy.json beside runtime-models.json: the
// work runs where it comes from, on the runtime of the best or the cheapest
// model, or by the person's own rules. Present, it prevails over the .env USE_*
// rules and over execution.default_runtime, which until now could send the
// work of a Claude Code conversation to another runtime the person never chose.
// Only a runtime named for one piece of work (the flag, the brief) goes past it.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadRuntimeRules, readAppRuntimePolicy, resolveDefaultRuntime, resolveRunRuntime, canonicalRuntimeName } from "../lib/runtime-rules.ts";
import type { Runtime } from "../../_shared/lib/host-agent-driver.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A host files folder holding `policy` as the app's runtime-policy.json (none: no file). */
function hostDir(policy?: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-app-policy-"));
  dirs.push(dir);
  if (policy !== undefined) fs.writeFileSync(path.join(dir, "runtime-policy.json"), typeof policy === "string" ? policy : JSON.stringify(policy));
  return dir;
}

const all = () => true;
const only = (...installed: Runtime[]) => (r: Runtime) => installed.includes(r);
const IMAGES = "Generate the images for the launch page";
const imagesRule = "USE_CODEX";

describe("without an app's settings, nothing changes", () => {
  test("no file: the .env rules apply as before", () => {
    const env = { NIRVANA_HOST_DIR: hostDir(), CLAUDECODE: "1", [imagesRule]: "when generating images" };
    expect(readAppRuntimePolicy(env)).toBeNull();
    const choice = resolveRunRuntime({ brief: IMAGES, env, available: all });
    expect([choice.runtime, choice.source]).toEqual(["codex", "rule"]);
    expect(choice.policy).toBeNull();
  });

  test("a file that cannot be read, or names no mode, is no policy", () => {
    expect(readAppRuntimePolicy({ NIRVANA_HOST_DIR: hostDir("{ not json") })).toBeNull();
    expect(readAppRuntimePolicy({ NIRVANA_HOST_DIR: hostDir({ mode: "fastest", runtime: "codex" }) })).toBeNull();
  });
});

describe("the work runs where it comes from", () => {
  const conversation = { app: "Nirvana Desktop", mode: "conversation", runtime: "claude-code" };

  test("a Claude Code session runs it in Claude Code, whatever a USE_* rule of the .env says", () => {
    const env = { NIRVANA_HOST_DIR: hostDir(conversation), CLAUDECODE: "1", [imagesRule]: "when generating images" };
    expect(loadRuntimeRules(null, env)).toEqual([]);
    const choice = resolveRunRuntime({ brief: IMAGES, env, available: all });
    expect([choice.runtime, choice.source, choice.defaultFrom]).toEqual(["claude-code", "default", "host"]);
    expect(choice.policy?.app).toBe("Nirvana Desktop");
  });

  test("with no session, the app's own runtime, not execution.default_runtime", () => {
    const policy = readAppRuntimePolicy({ NIRVANA_HOST_DIR: hostDir({ ...conversation, runtime: "codex" }) });
    const decide = (available: (r: Runtime) => boolean) =>
      resolveDefaultRuntime({ detectedHost: null, envDefault: "agy", normalize: canonicalRuntimeName, firstAvailable: () => "pi", policy, available });
    expect(decide(all)).toEqual({ runtime: "codex", from: "app" });
    // The app's own one is not here: the first installed, still not the setting the app's settings replace.
    expect(decide(only("pi"))).toEqual({ runtime: "pi", from: "path-scan" });
    // Without the app, the setting is read as before.
    expect(resolveDefaultRuntime({ detectedHost: null, envDefault: "agy", normalize: canonicalRuntimeName, firstAvailable: () => "pi" })).toEqual({ runtime: "antigravity-cli", from: "env" });
  });
});

describe("set to the best or the cheapest model", () => {
  test("the app's pick runs the work, wherever it comes from", () => {
    const env = { NIRVANA_HOST_DIR: hostDir({ app: "Nirvana Desktop", mode: "best", runtime: "claude-code", pick: "codex" }), CLAUDECODE: "1" };
    const choice = resolveRunRuntime({ brief: "Write the report", env, available: all });
    expect([choice.runtime, choice.source, choice.defaultFrom]).toEqual(["codex", "default", "app"]);
  });

  test("a pick that is not installed leaves the work where it comes from", () => {
    const env = { NIRVANA_HOST_DIR: hostDir({ mode: "cheapest", runtime: "claude-code", pick: "codex" }), CLAUDECODE: "1" };
    expect(resolveRunRuntime({ brief: "Write the report", env, available: only("claude-code") }).runtime).toBe("claude-code");
  });

  test("a pick in another mode is not read", () => {
    expect(readAppRuntimePolicy({ NIRVANA_HOST_DIR: hostDir({ mode: "conversation", pick: "codex" }) })?.pick).toBeNull();
  });
});

describe("the person's own rules, in the app", () => {
  const manual = {
    app: "Nirvana Desktop",
    mode: "manual",
    runtime: "claude-code",
    rules: [
      { runtime: "codex", when: "when generating images" },
      { runtime: "agy", when: "deep research on the internet" },
      { runtime: "nobody", when: "a runtime that does not exist" },
      { runtime: "codex", when: "   " },
    ],
  };

  test("they take the place of the .env ones, and an unknown runtime or an empty rule is left out", () => {
    const env = { NIRVANA_HOST_DIR: hostDir(manual), USE_PI: "when generating images" };
    const rules = loadRuntimeRules(null, env);
    expect(rules.map((rule) => [rule.runtime, rule.rule, rule.envKey])).toEqual([
      ["codex", "when generating images", "USE_CODEX"],
      ["antigravity-cli", "deep research on the internet", "USE_ANTIGRAVITY_CLI"],
    ]);
  });

  test("a rule that matches sends the work there; what none takes stays where it comes from", () => {
    const env = { NIRVANA_HOST_DIR: hostDir(manual), CLAUDECODE: "1" };
    const images = resolveRunRuntime({ brief: IMAGES, env, available: all });
    expect([images.runtime, images.source, images.rule?.sourceFile]).toEqual(["codex", "rule", path.join(env.NIRVANA_HOST_DIR, "runtime-policy.json")]);
    expect(resolveRunRuntime({ brief: "Fix the failing test in the parser", env, available: all }).runtime).toBe("claude-code");
  });
});

describe("a runtime named for one piece of work still goes past the app", () => {
  const env = () => ({ NIRVANA_HOST_DIR: hostDir({ mode: "best", runtime: "claude-code", pick: "codex" }), CLAUDECODE: "1" });

  test("the flag", () => {
    const choice = resolveRunRuntime({ brief: "Write the report", explicit: "pi", env: env(), available: all });
    expect([choice.runtime, choice.source]).toEqual(["pi", "flag"]);
  });

  test("the brief, in the person's words", () => {
    const choice = resolveRunRuntime({ brief: "Use agy to research the market", env: env(), available: all });
    expect([choice.runtime, choice.source]).toEqual(["antigravity-cli", "brief"]);
  });
});

describe("nrv runtime-pick", () => {
  const script = path.join(import.meta.dir, "..", "scripts", "runtime-pick.ts");

  /** A PATH where claude and codex count as installed, on any system. */
  function withRuntimes(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-pick-bin-"));
    dirs.push(dir);
    for (const bin of ["claude", "codex"]) {
      if (process.platform === "win32") fs.writeFileSync(path.join(dir, `${bin}.cmd`), "@echo off\r\n");
      else fs.writeFileSync(path.join(dir, bin), "#!/bin/sh\n", { mode: 0o755 });
    }
    return [dir, process.env.PATH ?? ""].join(path.delimiter);
  }

  const pick = (args: string[], policy: unknown) => {
    const run = spawnSync(process.execPath, [script, ...args, "--json"], {
      encoding: "utf8",
      env: { ...process.env, PATH: withRuntimes(), NIRVANA_HOST_DIR: hostDir(policy), NIRVANA_HOST_RUNTIME: "", CLAUDECODE: "", NRV_HOST_ANCESTRY: "0" },
    });
    expect(run.status).toBe(0);
    return JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  };
  const manual = { app: "Nirvana Desktop", mode: "manual", runtime: "claude-code", rules: [{ runtime: "codex", when: "when generating images" }] };

  test("says the runtime of a brief by the app's rule, and why", () => {
    const answer = pick([IMAGES, "--host", "claude-code"], manual);
    expect([answer.runtime, answer.source, answer.rule?.key, answer.app?.mode]).toEqual(["codex", "rule", "USE_CODEX", "manual"]);
  });

  test("with no rule taking it, the runtime the work comes from", () => {
    const answer = pick(["Fix the failing test in the parser", "--host", "codex"], { ...manual, rules: [{ runtime: "claude-code", when: "when generating images" }] });
    expect([answer.runtime, answer.source, answer.from]).toEqual(["codex", "default", "host"]);
  });

  test("reads the brief from a file", () => {
    const file = path.join(hostDir(), "brief.md");
    fs.writeFileSync(file, IMAGES);
    expect(pick(["--brief-file", file, "--host", "claude-code"], manual).runtime).toBe("codex");
  });
});

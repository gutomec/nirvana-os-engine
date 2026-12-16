// judge-runtime-rules.test.ts — the judge consults runtime-rules
// (decideRuntime) for its host instead of blindly taking the first CLI on
// PATH, with the PATH scan kept as the no-signal fallback. Seam-injected:
// __testRuntimeRules replaces the rules module, __testDriver captures the
// CallOpts handed to callHostAgentAsync.
import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-judge-rules-test-"));
process.env.HARNESS_LOGS_DIR = path.join(TMP, "harness-logs");
// The runtime settings the judge reads (review.runtime, execution.default_runtime)
// come from an empty home, not from the global config of the machine running
// the tests, and no runtime variable of the shell that started them reaches it.
const RUNTIME_ENV = ["NIRVANA_HOME", "NIRVANA_DEFAULT_RUNTIME", "NIRVANA_REVIEW_RUNTIME", "NIRVANA_RUNTIME", "NIRVANA_AGENT_RUNTIME"] as const;
const savedEnv = Object.fromEntries(RUNTIME_ENV.map((name) => [name, process.env[name]]));
beforeEach(() => {
  for (const name of RUNTIME_ENV) delete process.env[name];
  process.env.NIRVANA_HOME = TMP;
});
afterAll(() => {
  for (const name of RUNTIME_ENV) {
    if (savedEnv[name] === undefined) delete process.env[name]; else process.env[name] = savedEnv[name];
  }
});

import { judge, type JudgeInput } from "../lib/judge.ts";
import type { RubricMeta } from "../lib/rubric-selector.ts";

const RUBRIC = {
  name: "test-rubric",
  display_name: "Test rubric",
  pass_threshold: 70,
  target_model: "any",
  body: "## Criteria\n- looks fine\n",
} as RubricMeta;

const VERDICT_JSON = JSON.stringify({ verdict: "pass", total_score: 90, criteria_scores: [], critique: [] });

function fakeDriver(captured: Array<Record<string, unknown>>, availableRuntimes?: string[]) {
  return {
    runtimeAvailable: (r: string) => (availableRuntimes ? availableRuntimes.includes(r) : true),
    callHostAgentAsync: async (_persona: string, _msg: string, opts: Record<string, unknown>) => {
      captured.push(opts);
      return { text: VERDICT_JSON, host: (opts.preferredHost as string) ?? "path-scan-host", exit_code: 0 };
    },
  };
}

function input(brief?: string): JudgeInput {
  return { rubric: RUBRIC, artifact: "the artifact body", brief };
}

describe("judge — runtime-rules consultation", () => {
  test("decideRuntime's pick flows into callHostAgentAsync as preferredHost", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const decideCalls: Array<Record<string, unknown>> = [];
    const rules = [{ runtime: "codex", rule: "whenever artifacts are judged", envKey: "USE_CODEX", sourceFile: null, negate: false }];
    const out = await judge(input("judge this report"), {
      __testDriver: fakeDriver(captured),
      __testRuntimeRules: {
        loadRuntimeRules: () => rules,
        detectCurrentHost: () => "claude-code",
        decideRuntime: (o: Record<string, unknown>) => { decideCalls.push(o); return { runtime: "codex", source: "rule", rule: rules[0] }; },
      },
    });
    expect(out.verdict).toBe("pass");
    expect(out.judge_runtime).toBe("codex");
    expect(captured[0].preferredHost).toBe("codex");
    // The consultation ran in fast mode with the judge's brief and an
    // availability probe wired to the driver.
    expect(decideCalls[0].mode).toBe("fast");
    expect(decideCalls[0].brief).toBe("judge this report");
    expect(decideCalls[0].defaultRuntime).toBe("claude-code");
    expect(typeof decideCalls[0].available).toBe("function");
  });

  test("no rules AND no detectable session host → PATH-scan fallback (no preferredHost)", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const out = await judge(input("any brief"), {
      __testDriver: fakeDriver(captured),
      __testRuntimeRules: {
        loadRuntimeRules: () => [],
        detectCurrentHost: () => null,
        decideRuntime: () => { throw new Error("must not be consulted without a signal"); },
      },
    });
    expect(out.verdict).toBe("pass");
    expect(captured[0].preferredHost).toBeUndefined();
    expect(out.judge_runtime).toBe("path-scan-host");
  });

  test("synthetic default (source=default with no session host) → PATH-scan fallback", async () => {
    const captured: Array<Record<string, unknown>> = [];
    await judge(input("brief with no match"), {
      __testDriver: fakeDriver(captured),
      __testRuntimeRules: {
        loadRuntimeRules: () => [{ runtime: "codex", rule: "something unrelated", envKey: "USE_CODEX", sourceFile: null, negate: false }],
        detectCurrentHost: () => null,
        decideRuntime: () => ({ runtime: "claude-code", source: "default" }),
      },
    });
    expect(captured[0].preferredHost).toBeUndefined();
  });

  test("session host with no rules is still a signal (judge follows the host)", async () => {
    const captured: Array<Record<string, unknown>> = [];
    await judge(input("any brief"), {
      __testDriver: fakeDriver(captured),
      __testRuntimeRules: {
        loadRuntimeRules: () => [],
        detectCurrentHost: () => "pi",
        decideRuntime: (o: Record<string, unknown>) => ({ runtime: o.defaultRuntime, source: "default" }),
      },
    });
    expect(captured[0].preferredHost).toBe("pi");
  });

  test("the session's runtime is found by detectSessionHost (the process tree too), not only by env markers", async () => {
    const captured: Array<Record<string, unknown>> = [];
    await judge(input("any brief"), {
      __testDriver: fakeDriver(captured),
      __testRuntimeRules: {
        loadRuntimeRules: () => [],
        detectSessionHost: () => "codex",
        detectCurrentHost: () => null,
        decideRuntime: (o: Record<string, unknown>) => ({ runtime: o.defaultRuntime, source: "default" }),
      },
    });
    expect(captured[0].preferredHost).toBe("codex");
  });

  test("no session host: the placeholder default is the first INSTALLED runtime, never a vendor literal", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const decideCalls: Array<Record<string, unknown>> = [];
    const driver = { ...fakeDriver(captured, ["kimi-cli"]), listRuntimes: () => [{ name: "claude-code" }, { name: "kimi-cli" }] };
    await judge(input("julgue isto"), {
      __testDriver: driver,
      __testRuntimeRules: {
        loadRuntimeRules: () => [{ runtime: "codex", rule: "nada a ver", envKey: "USE_CODEX", sourceFile: null, negate: false }],
        detectSessionHost: () => null,
        decideRuntime: (o: Record<string, unknown>) => { decideCalls.push(o); return { runtime: o.defaultRuntime, source: "default" }; },
      },
    });
    expect(decideCalls[0].defaultRuntime).toBe("kimi-cli");
    expect(captured[0].preferredHost).toBeUndefined();   // a default without a host is no signal
  });

  test("nothing installed and no host: the rules are not consulted with an invented default", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const decideCalls: Array<Record<string, unknown>> = [];
    const driver = { ...fakeDriver(captured, []), listRuntimes: () => [{ name: "claude-code" }] };
    await judge(input("julgue isto"), {
      __testDriver: driver,
      __testRuntimeRules: {
        loadRuntimeRules: () => [{ runtime: "codex", rule: "julgue", envKey: "USE_CODEX", sourceFile: null, negate: false }],
        detectSessionHost: () => null,
        decideRuntime: (o: Record<string, unknown>) => { decideCalls.push(o); return { runtime: "codex", source: "rule" }; },
      },
    });
    expect(decideCalls).toHaveLength(0);
    expect(captured[0].preferredHost).toBeUndefined();
  });

  test("rules module exploding falls back to PATH scan instead of failing the judge", async () => {
    const captured: Array<Record<string, unknown>> = [];
    const out = await judge(input("brief"), {
      __testDriver: fakeDriver(captured),
      __testRuntimeRules: {
        loadRuntimeRules: () => { throw new Error("env parse exploded"); },
        detectCurrentHost: () => "claude-code",
        decideRuntime: () => ({ runtime: "codex", source: "rule" }),
      },
    });
    expect(out.verdict).toBe("pass");
    expect(captured[0].preferredHost).toBeUndefined();
  });
});

// The order the judge's runtime is chosen in (resolveJudgePreferredRuntime):
// NIRVANA_AGENT_RUNTIME; the run's runtime with review.runtime `same`; a
// runtime the brief names or a USE_* rule; then the session, then
// execution.default_runtime, then the run's runtime; then the PATH scan. A gate
// started by the desktop app finds no session, and the PATH scan picked claude
// for a person working on antigravity-cli: every judge call failed.
describe("judge — which runtime judges", () => {
  // A rules module whose rules pick `ruled` when given, and the default otherwise.
  function rulesModule(opts: { host?: string | null; ruled?: string; decide?: Array<Record<string, unknown>> } = {}) {
    return {
      loadRuntimeRules: () => (opts.ruled ? [{ runtime: opts.ruled, rule: "judging", envKey: `USE_${opts.ruled.toUpperCase()}`, sourceFile: null, negate: false }] : []),
      detectSessionHost: () => opts.host ?? null,
      canonicalRuntimeName: (name: string) => (name === "agy" ? "antigravity-cli" : name),
      decideRuntime: (o: Record<string, unknown>) => {
        opts.decide?.push(o);
        return opts.ruled ? { runtime: opts.ruled, source: "rule" } : { runtime: o.defaultRuntime, source: "default" };
      },
    };
  }
  async function judgeRuntime(rules: ReturnType<typeof rulesModule>, installed?: string[]): Promise<unknown> {
    const captured: Array<Record<string, unknown>> = [];
    const driver = { ...fakeDriver(captured, installed), listRuntimes: () => (installed ?? []).map((name) => ({ name })) };
    await judge(input("judge this report"), { __testDriver: driver, __testRuntimeRules: rules });
    return captured[0].preferredHost;
  }
  function globalConfig(yaml: string): void {
    fs.mkdirSync(path.join(TMP, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(TMP, ".nirvana", "config.yaml"), yaml, "utf8");
  }
  afterEach(() => { fs.rmSync(path.join(TMP, ".nirvana"), { recursive: true, force: true }); });

  test("NIRVANA_AGENT_RUNTIME comes first, over a rule and the session", async () => {
    process.env.NIRVANA_AGENT_RUNTIME = "kimi-cli";
    expect(await judgeRuntime(rulesModule({ host: "claude-code", ruled: "codex" }))).toBe("kimi-cli");
  });

  test("review.runtime `same`: the run's runtime judges, over a rule and the session", async () => {
    globalConfig("review:\n  runtime: same\n");
    process.env.NIRVANA_RUNTIME = "antigravity-cli";
    expect(await judgeRuntime(rulesModule({ host: "claude-code", ruled: "codex" }))).toBe("antigravity-cli");
  });

  test("review.runtime `other` keeps its meaning: the run's runtime does not jump ahead of the session", async () => {
    globalConfig("review:\n  runtime: other\n");
    process.env.NIRVANA_RUNTIME = "antigravity-cli";
    expect(await judgeRuntime(rulesModule({ host: "claude-code" }))).toBe("claude-code");
  });

  test("a USE_* rule comes before execution.default_runtime", async () => {
    globalConfig("execution:\n  default_runtime: antigravity-cli\n");
    expect(await judgeRuntime(rulesModule({ ruled: "codex" }))).toBe("codex");
  });

  test("no session: execution.default_runtime judges (the desktop app's case)", async () => {
    globalConfig("execution:\n  default_runtime: antigravity-cli\n");
    const decide: Array<Record<string, unknown>> = [];
    expect(await judgeRuntime(rulesModule({ decide }), ["claude-code", "antigravity-cli"])).toBe("antigravity-cli");
    expect(decide[0].defaultRuntime).toBe("antigravity-cli");
  });

  test("execution.default_runtime by an alias (agy) and by its variable", async () => {
    process.env.NIRVANA_DEFAULT_RUNTIME = "agy";
    expect(await judgeRuntime(rulesModule(), ["claude-code", "antigravity-cli"])).toBe("antigravity-cli");
  });

  test("the session comes before execution.default_runtime, as for the run itself", async () => {
    globalConfig("execution:\n  default_runtime: antigravity-cli\n");
    expect(await judgeRuntime(rulesModule({ host: "pi" }))).toBe("pi");
  });

  test("no session and no default_runtime: the run's runtime, before the PATH scan", async () => {
    process.env.NIRVANA_RUNTIME = "antigravity-cli";
    expect(await judgeRuntime(rulesModule(), ["claude-code", "antigravity-cli"])).toBe("antigravity-cli");
  });

  test("a runtime that is not installed is passed over", async () => {
    process.env.NIRVANA_AGENT_RUNTIME = "grok-cli";
    process.env.NIRVANA_DEFAULT_RUNTIME = "qwen-code";
    process.env.NIRVANA_RUNTIME = "antigravity-cli";
    expect(await judgeRuntime(rulesModule(), ["claude-code", "antigravity-cli"])).toBe("antigravity-cli");
  });

  test("nothing at all: no preference, the driver's PATH scan decides", async () => {
    expect(await judgeRuntime(rulesModule(), ["claude-code", "antigravity-cli"])).toBeUndefined();
  });

  test("no signal but a NOT_USE_* rule moved the first installed runtime: the move is kept", async () => {
    const rules = {
      ...rulesModule(),
      loadRuntimeRules: () => [{ runtime: "claude-code", rule: "judging", envKey: "NOT_USE_CLAUDE", sourceFile: null, negate: true }],
      decideRuntime: () => ({ runtime: "antigravity-cli", source: "default", vetoes: [{ runtime: "claude-code" }] }),
    };
    expect(await judgeRuntime(rules, ["claude-code", "antigravity-cli"])).toBe("antigravity-cli");
  });
});

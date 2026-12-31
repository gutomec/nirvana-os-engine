// runtime-rules.test.ts — parser + resolver + precedence of the USE_* rules.
// Run with: bun test skills/harness/tests
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  loadRuntimeRules,
  resolveRuntimeByRules,
  matchedVetoes,
  decideRuntime,
  detectCurrentHost,
  detectRuntimeMention,
  formatRulesForRouterPrompt,
  formatRulesForDirective,
  type RuntimeRule,
} from "../lib/runtime-rules.ts";

// An app folder with no runtime-policy.json: Nirvana Desktop's policy, when
// this machine has one, prevails over every USE_* rule these tests write.
const NO_APP = { NIRVANA_HOST_DIR: mkdtempSync(join(tmpdir(), "rr-no-app-")) };

/** The `runtime_rules` of a project's own config.yaml. */
function writeRules(root: string, rules: Record<string, string>) {
  mkdirSync(join(root, ".nirvana"), { recursive: true });
  writeFileSync(join(root, ".nirvana", "config.yaml"), `runtime_rules:\n${Object.entries(rules).map(([key, rule]) => `  ${key}: ${JSON.stringify(rule)}\n`).join("")}`);
}

const RULES: RuntimeRule[] = [
  { runtime: "codex", rule: "When it needs to generate images or refine visuals", envKey: "USE_CODEX", sourceFile: null, negate: false },
  { runtime: "antigravity-cli", rule: "When it is deep research on the internet", envKey: "USE_ANTIGRAVITY", sourceFile: null, negate: false },
  { runtime: "kimi-cli", rule: "When the context is huge, a million tokens", envKey: "USE_KIMI", sourceFile: null, negate: false },
  { runtime: "hermes", rule: "When it needs to talk to the user over messaging", envKey: "USE_HERMES", sourceFile: null, negate: false },
];

describe("loadRuntimeRules (the settings and the environment)", () => {
  test("reads the rules of the project's config, with aliases", () => {
    const root = mkdtempSync(join(tmpdir(), "rr-"));
    writeRules(root, {
      use_codex: "When it needs to generate images",
      use_agy: "Deep research on the internet",
      use_kimi_cli: "Huge context",
      use_pi: "Run local models through Ollama",
      use_foo: "a runtime that does not exist",
      use_hermes: "",
    });
    const rules = loadRuntimeRules(root, { ...NO_APP });
    const byKey = Object.fromEntries(rules.map(r => [r.envKey, r]));
    expect(byKey.USE_CODEX.runtime).toBe("codex");
    expect(byKey.USE_CODEX.rule).toBe("When it needs to generate images");
    expect(byKey.USE_AGY.runtime).toBe("antigravity-cli");
    expect(byKey.USE_KIMI_CLI.runtime).toBe("kimi-cli");
    expect(byKey.USE_PI.runtime).toBe("pi");
    expect(byKey.USE_FOO).toBeUndefined();      // unknown → warn, ignore
    expect(byKey.USE_HERMES).toBeUndefined();   // empty value → ignore
  });

  test("a variable of the environment wins over the project, as with every setting", () => {
    const root = mkdtempSync(join(tmpdir(), "rr-"));
    writeRules(root, { use_codex: "project rule", use_pi: "project rule" });
    const rules = loadRuntimeRules(root, { ...NO_APP, USE_CODEX: "process.env rule", USE_KIMI: "only in env" });
    const byKey = Object.fromEntries(rules.map(r => [r.envKey, r]));
    expect(byKey.USE_CODEX.rule).toBe("process.env rule");
    expect(byKey.USE_PI.rule).toBe("project rule");
    expect(byKey.USE_KIMI.rule).toBe("only in env");
    expect(byKey.USE_KIMI.sourceFile).toBeNull();
  });
});

describe("resolveRuntimeByRules (BM25, fast mode)", () => {
  test("an image brief → codex", () => {
    const hit = resolveRuntimeByRules("generate the images for the landing page hero", RULES);
    expect(hit?.rule.runtime).toBe("codex");
  });
  test("a research brief → antigravity", () => {
    const hit = resolveRuntimeByRules("do a deep research on the internet about the market", RULES);
    expect(hit?.rule.runtime).toBe("antigravity-cli");
  });
  test("a huge-context brief → kimi", () => {
    const hit = resolveRuntimeByRules("analyse this huge repository, a million tokens of context", RULES);
    expect(hit?.rule.runtime).toBe("kimi-cli");
  });
  test("no match → null", () => {
    const hit = resolveRuntimeByRules("write a poem about mountains", RULES);
    expect(hit).toBeNull();
  });
  test("no rules or an empty brief → null", () => {
    expect(resolveRuntimeByRules("any brief", [])).toBeNull();
    expect(resolveRuntimeByRules("", RULES)).toBeNull();
  });
  test("hermes winning in fast mode → falls to the next one or null", () => {
    const hit = resolveRuntimeByRules("I need to talk to the user over messaging", RULES);
    expect(hit === null || hit.rule.runtime !== "hermes").toBe(true);
  });
});

describe("decideRuntime (precedence)", () => {
  test("an explicit flag ALWAYS beats a rule", () => {
    const d = decideRuntime({ brief: "generate the hero images", explicitRuntime: "claude-code", defaultRuntime: "claude-code", rules: RULES, mode: "fast" });
    expect(d.source).toBe("flag");
    expect(d.runtime).toBe("claude-code");
  });
  test("a rule beats the default", () => {
    const d = decideRuntime({ brief: "generate the hero images", explicitRuntime: null, defaultRuntime: "claude-code", rules: RULES, mode: "fast" });
    expect(d.source).toBe("rule");
    expect(d.runtime).toBe("codex");
    expect(d.method).toBe("bm25");
  });
  test("no match → default (the runtime the user is on)", () => {
    const d = decideRuntime({ brief: "write a poem", explicitRuntime: null, defaultRuntime: "kimi-cli", rules: RULES, mode: "fast" });
    expect(d.source).toBe("default");
    expect(d.runtime).toBe("kimi-cli");
  });
  test("the rule's runtime unavailable → next in the ranking → default", () => {
    const d = decideRuntime({
      brief: "generate the hero images", explicitRuntime: null, defaultRuntime: "claude-code",
      rules: RULES, mode: "fast", available: (r) => r !== "codex",
    });
    expect(d.runtime).not.toBe("codex");
  });
});

describe("NOT_USE_* vetoes (negative rules)", () => {
  // Client case: giant context attracts kimi, BUT codebase analysis vetoes it.
  const WITH_VETO: RuntimeRule[] = [
    ...RULES,
    { runtime: "kimi-cli", rule: "When it is a codebase analysis", envKey: "NOT_USE_KIMI", sourceFile: null, negate: true },
  ];

  test("the parser reads NOT_USE_* with negate=true and aliases", () => {
    const root = mkdtempSync(join(tmpdir(), "rr-"));
    writeRules(root, {
      use_kimi: "When the context is huge",
      not_use_kimi: "When it is a codebase analysis",
      not_use_agy: "When it involves sensitive client data",
    });
    const rules = loadRuntimeRules(root, { ...NO_APP });
    const byKey = Object.fromEntries(rules.map(r => [r.envKey, r]));
    expect(byKey.USE_KIMI.negate).toBe(false);
    expect(byKey.NOT_USE_KIMI.negate).toBe(true);
    expect(byKey.NOT_USE_KIMI.runtime).toBe("kimi-cli");
    expect(byKey.NOT_USE_AGY.negate).toBe(true);
    expect(byKey.NOT_USE_AGY.runtime).toBe("antigravity-cli");
  });

  test("matchedVetoes matches the brief against the negatives", () => {
    const v = matchedVetoes("do the codebase analysis of the repository", WITH_VETO);
    expect(v.length).toBe(1);
    expect(v[0].rule.envKey).toBe("NOT_USE_KIMI");
  });

  test("a VETO BEATS a positive rule: a brief matching both → kimi is not used", () => {
    const d = decideRuntime({
      brief: "codebase analysis of a huge repository, a million tokens of context",
      explicitRuntime: null, defaultRuntime: "claude-code",
      rules: WITH_VETO, mode: "fast", available: () => true,
    });
    expect(d.runtime).not.toBe("kimi-cli");
    expect(d.vetoes?.some(v => v.envKey === "NOT_USE_KIMI")).toBe(true);
  });

  test("a veto applies to the DEFAULT: a vetoed default → the next available", () => {
    const rules: RuntimeRule[] = [
      { runtime: "claude-code", rule: "When it is a codebase analysis", envKey: "NOT_USE_CLAUDE", sourceFile: null, negate: true },
    ];
    const d = decideRuntime({
      brief: "codebase analysis of the repository",
      explicitRuntime: null, defaultRuntime: "claude-code",
      rules, mode: "fast", available: () => true,
    });
    expect(d.runtime).not.toBe("claude-code");
    expect(d.source).toBe("default");
  });

  test("EVERYTHING vetoed → vetoes ignored with a warning, never bricks", () => {
    const rules: RuntimeRule[] = (["claude-code", "codex", "antigravity-cli", "kimi-cli", "grok-cli", "pi"] as const)
      .map((rt, i) => ({ runtime: rt, rule: "When it is a codebase analysis", envKey: `NOT_USE_X${i}`, sourceFile: null, negate: true }));
    // synthetic envKeys: forces ALL exec runtimes to be vetoed
    rules.forEach((r, i) => (r.envKey = ["NOT_USE_CLAUDE", "NOT_USE_CODEX", "NOT_USE_AGY", "NOT_USE_KIMI", "NOT_USE_GROK", "NOT_USE_PI"][i]));
    const d = decideRuntime({
      brief: "codebase analysis of the repository",
      explicitRuntime: null, defaultRuntime: "claude-code",
      rules, mode: "fast", available: () => true,
    });
    expect(d.runtime).toBe("claude-code"); // stays on the default even vetoed
  });

  test("an explicit flag beats even the veto", () => {
    const d = decideRuntime({
      brief: "codebase analysis",
      explicitRuntime: "kimi-cli", defaultRuntime: "claude-code",
      rules: WITH_VETO, mode: "fast", available: () => true,
    });
    expect(d.runtime).toBe("kimi-cli");
    expect(d.source).toBe("flag");
  });

  test("formatters include the vetoes as NEVER", () => {
    expect(formatRulesForRouterPrompt(WITH_VETO)).toContain("NEVER use kimi-cli");
    expect(formatRulesForDirective(WITH_VETO)).toContain("NEVER use kimi-cli");
  });
});

describe("a runtime mentioned in the brief (detectRuntimeMention)", () => {
  test("the owner's case, a Portuguese 'Use o agy para pesquisar...' → antigravity", () => {
    const m = detectRuntimeMention("Use o agy para pesquisar na internet sobre candidatos a presidência do Brasil");
    expect(m?.runtime).toBe("antigravity-cli");
  });
  test("Portuguese and English cue variations", () => {
    expect(detectRuntimeMention("faça o site usando o codex")?.runtime).toBe("codex");
    expect(detectRuntimeMention("rode pelo kimi a análise")?.runtime).toBe("kimi-cli");
    expect(detectRuntimeMention("build this using claude code")?.runtime).toBe("claude-code");
    expect(detectRuntimeMention("despache via antigravity cli")?.runtime).toBe("antigravity-cli");
    expect(detectRuntimeMention("rode via pi o refactor do módulo")?.runtime).toBe("pi");
  });
  test("CONTENT is not an instruction: a brief about Hermes/Gemini with no instrumental cue", () => {
    expect(detectRuntimeMention("write an article about the statue of Hermes in mythology")).toBeNull();
    expect(detectRuntimeMention("horoscope for the Gemini sign")).toBeNull();
    expect(detectRuntimeMention("compute the value of pi to 100 decimal places")).toBeNull();
  });
  test("two runtimes named → ambiguous → null", () => {
    expect(detectRuntimeMention("use codex or use kimi, either is fine")).toBeNull();
  });
  test("a mention BEATS a rule and a veto; loses to the flag", () => {
    const withVeto: RuntimeRule[] = [
      { runtime: "codex", rule: "When it needs to generate images", envKey: "USE_CODEX", sourceFile: null, negate: false },
      { runtime: "antigravity-cli", rule: "research on the internet", envKey: "NOT_USE_AGY", sourceFile: null, negate: true },
    ];
    // the brief asks for agy explicitly, even with NOT_USE_AGY matching → mention wins
    const d = decideRuntime({ brief: "Use agy to research on the internet about the elections", explicitRuntime: null, defaultRuntime: "claude-code", rules: withVeto, mode: "fast", available: () => true });
    expect(d.runtime).toBe("antigravity-cli");
    expect(d.source).toBe("brief");
    // the flag is still stronger
    const df = decideRuntime({ brief: "Use agy to research on the internet", explicitRuntime: "claude-code", defaultRuntime: "claude-code", rules: withVeto, mode: "fast", available: () => true });
    expect(df.source).toBe("flag");
  });
  test("a named runtime that is unavailable → the decision is marked unavailable, with no vendor swap", () => {
    const d = decideRuntime({ brief: "Use agy to research on the internet", explicitRuntime: null, defaultRuntime: "claude-code", rules: RULES, mode: "fast", available: (r) => r === "claude-code" });
    expect(d.runtime).toBe("antigravity-cli");
    expect(d.source).toBe("brief");
    expect(d.unavailable).toBe(true);
  });
  test("a loose preposition and a mention outside the user's request do not fire", () => {
    expect(detectRuntimeMention("a landing page with Claude Code as its subject")).toBeNull();
    expect(detectRuntimeMention("using pi to 5 digits")).toBeNull();
    expect(detectRuntimeMention("use codex to review")?.runtime).toBe("codex");
    expect(detectRuntimeMention("run it on agy")?.runtime).toBe("antigravity-cli");
    expect(detectRuntimeMention("use `codex` as an example")).toBeNull();
    const brief = "## Context\nuse codex in the previous step\n\n## Request (verbatim)\nwrite the post\n\n## Done when\nuse kimi\n";
    expect(detectRuntimeMention(brief)).toBeNull();
    expect(detectRuntimeMention("## Request (verbatim)\nrun it on agy\n## Done when\nx\n")?.runtime).toBe("antigravity-cli");
  });
  test("hermes named in the brief → does not become exec (the normal flow goes on)", () => {
    const d = decideRuntime({ brief: "use hermes to notify the client", explicitRuntime: null, defaultRuntime: "claude-code", rules: [], mode: "fast", available: () => true });
    expect(d.runtime).toBe("claude-code");
    expect(d.source).toBe("default");
  });
});

describe("a runtime request in a split brief belongs to its part", () => {
  const six = (req: string, dec: string, part: string) => `## Request (verbatim)\n${req}\n\n## Decisions\n${dec}\n\n## Your part\n${part}\n`;
  const REQ = "Write the sales copy and use kimi to build the html";
  test("the user's words travel in every part's brief and choose no runtime there", () => {
    expect(detectRuntimeMention(six(REQ, "- squad copywriting-infoprodutos", "Deliver the copy."))).toBeNull();
  });
  test("the orchestrator's words for this part choose it: a marker or an instruction", () => {
    expect(detectRuntimeMention(six(REQ, "- runtime kimi\n- squad brandcraft", "Build the HTML."))?.runtime).toBe("kimi-cli");
    expect(detectRuntimeMention(six("x", "- None.", "Use kimi to build the HTML."))?.runtime).toBe("kimi-cli");
  });
  test("a raw brief, with no orchestrator in between, is the user's words", () => {
    expect(detectRuntimeMention("use codex to review the code")?.runtime).toBe("codex");
    expect(detectRuntimeMention("## Request (verbatim)\nrun the analysis via agy\n")?.runtime).toBe("antigravity-cli");
  });
});

describe("detectCurrentHost", () => {
  test("each CLI's session markers", () => {
    expect(detectCurrentHost({ CLAUDECODE: "1" })).toBe("claude-code");
    expect(detectCurrentHost({ CODEX_SANDBOX: "seatbelt" })).toBe("codex");
    expect(detectCurrentHost({ KIMI_SESSION_ID: "x" })).toBe("kimi-cli");
    expect(detectCurrentHost({ PI_CODING_AGENT: "true" })).toBe("pi");
    expect(detectCurrentHost({ PI_SESSION_ID: "abc" })).toBe("pi");
    expect(detectCurrentHost({})).toBeNull();
  });
  test("NIRVANA_HOST_RUNTIME is an explicit override", () => {
    expect(detectCurrentHost({ NIRVANA_HOST_RUNTIME: "codex", CLAUDECODE: "1" })).toBe("codex");
  });
});

describe("prompt formatters", () => {
  test("the router prompt includes the rules verbatim and the runtime field contract", () => {
    const s = formatRulesForRouterPrompt(RULES);
    expect(s).toContain("USE_CODEX");
    expect(s).toContain("When it needs to generate images or refine visuals");
    expect(s).toContain('"runtime"');
    expect(s).toContain("hermes is NEVER");
  });
  test("the directive includes hermes -z delegation and --exec per runtime", () => {
    const s = formatRulesForDirective(RULES);
    expect(s).toContain("--exec=codex");
    expect(s).toContain("hermes -z");
  });
  test("empty → empty string", () => {
    expect(formatRulesForRouterPrompt([])).toBe("");
    expect(formatRulesForDirective([])).toBe("");
  });
});

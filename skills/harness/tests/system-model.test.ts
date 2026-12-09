// system-model.test.ts — system model resolver + sanitising.
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanModelId, isEffortLevel, resolvePinnedEffort, resolveSystemModel, runModelsRecord, runtimeModelsFile, sanitizeModelId, toAlias } from "../../_shared/lib/system-model.ts";
import { mkdirSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { restoreEnv } from "./helpers/env.ts";

describe("toAlias (always the alias for the Claude family)", () => {
  test("full ids → alias", () => {
    expect(toAlias("claude-fable-5")).toBe("fable");
    expect(toAlias("claude-opus-4-8")).toBe("opus");
    expect(toAlias("claude-sonnet-5")).toBe("sonnet");
    expect(toAlias("claude-haiku-4-5-20251001")).toBe("haiku");
  });
  test("aliases pass through untouched", () => {
    expect(toAlias("opus")).toBe("opus");
    expect(toAlias("fable")).toBe("fable");
  });
  test("non-Claude models pass through untouched", () => {
    expect(toAlias("gpt-5.3-codex")).toBe("gpt-5.3-codex");
    expect(toAlias("gemini-3-pro")).toBe("gemini-3-pro");
  });
});

describe("sanitizeModelId", () => {
  test("a REAL user case: ANSI '[1m]' corruption leaked by /model", () => {
    expect(sanitizeModelId("claude-fable-5[1m]")).toBe("claude-fable-5");
  });
  test("a real ANSI escape (ESC [1m)", () => {
    expect(sanitizeModelId("\x1b[1mclaude-opus-4-8\x1b[22m")).toBe("claude-opus-4-8");
  });
  test("clean ids pass through untouched", () => {
    expect(sanitizeModelId("claude-fable-5")).toBe("claude-fable-5");
    expect(sanitizeModelId("opus")).toBe("opus");
    expect(sanitizeModelId("gpt-5.3-codex")).toBe("gpt-5.3-codex");
  });
  test("empty/null → empty string", () => {
    expect(sanitizeModelId("")).toBe("");
    expect(sanitizeModelId(null)).toBe("");
    expect(sanitizeModelId(undefined)).toBe("");
  });
});

describe("resolveSystemModel — nothing unless the user pinned it", () => {
  // Owner doctrine (2026-09-12): no model and no effort is ever specified by
  // default; the default is whatever the user's own system is set to. So null is
  // the normal answer and null means "pass no --model".
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.NIRVANA_MODEL;
    delete process.env.NIRVANA_EFFORT;
    delete process.env.ANTHROPIC_MODEL;
    delete process.env.CLAUDE_CONFIG_DIR;
  });
  afterEach(() => { restoreEnv(saved); });

  test("no pin: every runtime gets nothing, so every CLI keeps its own default", () => {
    for (const rt of ["claude-code", "codex", "antigravity-cli", "kimi-cli", "grok-cli", "pi", "qwen-code", "opencode"]) {
      expect(resolveSystemModel(rt), `${rt} was given a model nobody asked for`).toBeNull();
    }
  });

  test("a VENDOR env var is not a pin — this is the leak that made it into nine CLIs", () => {
    // ANTHROPIC_MODEL is set on many machines and has nothing to do with
    // Nirvana. Measured before this cut: with it exported, the resolver
    // answered `opus` for every runtime, so the driver ran
    // `agy --model opus`, `pi --model opus`, `qwen --model opus` — ids those
    // vendors do not have.
    process.env.ANTHROPIC_MODEL = "claude-opus-5";
    expect(resolveSystemModel("claude-code")).toBeNull();
    expect(resolveSystemModel("antigravity-cli")).toBeNull();
    expect(resolveSystemModel("pi")).toBeNull();
  });

  test("the user's own claude settings are not a pin either — claude reads that file itself", () => {
    const cfg = mkdtempSync(join(tmpdir(), "cc-"));
    writeFileSync(join(cfg, "settings.json"), JSON.stringify({ model: "claude-fable-5" }));
    process.env.CLAUDE_CONFIG_DIR = cfg;
    expect(resolveSystemModel("claude-code")).toBeNull();
  });

  test("NIRVANA_MODEL IS a pin: the user set it for this engine, on purpose", () => {
    process.env.NIRVANA_MODEL = "claude-opus-4-8";
    expect(resolveSystemModel("claude-code")).toBe("opus");   // still aliased
  });

  test("a pin applies to whatever runtime is dispatched — the adapter guards the mismatch", () => {
    // Not silently rewritten: the codex adapter drops a non-OpenAI id and the
    // Orca worker does the same, so a Claude alias pinned while dispatching
    // codex never reaches `-m opus`.
    process.env.NIRVANA_MODEL = "opus";
    expect(resolveSystemModel("codex")).toBe("opus");
  });

  test("ANSI corruption in a pin is still sanitised (the /model '[1m]' case)", () => {
    process.env.NIRVANA_MODEL = "claude-fable-5[1m]";
    expect(resolveSystemModel("claude-code")).toBe("fable");
  });
});

describe("resolvePinnedEffort — same contract as the model", () => {
  const saved = { ...process.env };
  beforeEach(() => { delete process.env.NIRVANA_EFFORT; });
  afterEach(() => { restoreEnv(saved); });

  test("unset is null, so a dispatch passes no effort at all", () => {
    // Measured on the owner's machine: ~/.codex/config.toml carries
    // `model_reasoning_effort = "xhigh"`. Passing nothing is what lets that
    // value stand; passing a guess is what overwrites it.
    expect(resolvePinnedEffort()).toBeNull();
  });

  test("a level the user pinned comes back, normalised", () => {
    process.env.NIRVANA_EFFORT = "  XHIGH ";
    expect(resolvePinnedEffort()).toBe("xhigh");
  });

  test("every level the CLIs accept is accepted here", () => {
    for (const level of ["low", "medium", "high", "xhigh", "max"]) {
      process.env.NIRVANA_EFFORT = level;
      expect(resolvePinnedEffort()).toBe(level);
      expect(isEffortLevel(level)).toBe(true);
    }
  });

  test("a value that is not a level is refused, not forwarded", () => {
    process.env.NIRVANA_EFFORT = "altissimo";
    expect(resolvePinnedEffort()).toBeNull();
    expect(isEffortLevel("altissimo")).toBe(false);
  });
});

describe("resolveSystemModel — the person's choice for a runtime: the run's, the host's, then the pin", () => {
  const saved = { ...process.env };
  beforeEach(() => {
    delete process.env.NIRVANA_MODEL;
    delete process.env.NIRVANA_RUN_MODELS;
    rmSync(runtimeModelsFile(), { force: true });
  });
  afterEach(() => {
    restoreEnv(saved);
    rmSync(runtimeModelsFile(), { force: true });
  });
  const keep = (models: Record<string, unknown>) => {
    mkdirSync(dirname(runtimeModelsFile()), { recursive: true });
    writeFileSync(runtimeModelsFile(), JSON.stringify({ models }));
  };

  test("the tests read a host folder of their own, never a host app on this machine", () => {
    expect(runtimeModelsFile()).toBe(join(process.env.NIRVANA_HOST_DIR!, "runtime-models.json"));
  });

  test("a run's model is its runtime's only, kept whole, and beats the host's and the pin", () => {
    process.env.NIRVANA_MODEL = "opus";
    keep({ "claude-code": "sonnet" });
    process.env.NIRVANA_RUN_MODELS = JSON.stringify({ "claude-code": "claude-fable-5-2", codex: "gpt-5.5" });
    expect(resolveSystemModel("claude-code")).toBe("claude-fable-5-2");
    expect(resolveSystemModel("codex")).toBe("gpt-5.5");
    // The pin still applies where nothing more specific was chosen.
    expect(resolveSystemModel("pi")).toBe("opus");
    expect(runModelsRecord()).toEqual({ "claude-code": "claude-fable-5-2", codex: "gpt-5.5" });
  });

  test("a host's model for a runtime applies to that runtime's runs, and never to another's", () => {
    keep({ "antigravity-cli": "gemini-3-pro", codex: "bad id;" });
    expect(resolveSystemModel("antigravity-cli")).toBe("gemini-3-pro");
    expect(resolveSystemModel("codex")).toBeNull();
    expect(resolveSystemModel("claude-code")).toBeNull();
    // Without a runtime, only the pin: what nrv doctor reports.
    expect(resolveSystemModel()).toBeNull();
  });

  test("a broken file or variable is no choice at all", () => {
    mkdirSync(dirname(runtimeModelsFile()), { recursive: true });
    writeFileSync(runtimeModelsFile(), "{ not json");
    process.env.NIRVANA_RUN_MODELS = "nope";
    expect(resolveSystemModel("claude-code")).toBeNull();
    expect(runModelsRecord()).toBeNull();
  });

  test("cleanModelId keeps provider/model and auto ids, and refuses anything a shell would read", () => {
    expect(cleanModelId("gemini/gemini-2.5-pro")).toBe("gemini/gemini-2.5-pro");
    expect(cleanModelId(" auto/best-free ")).toBe("auto/best-free");
    expect(cleanModelId("qwen3-coder:free")).toBe("qwen3-coder:free");
    for (const bad of ["", "-m", "a b", "x;y", "$(id)", "a`b`", 42]) expect(cleanModelId(bad)).toBe("");
  });
});

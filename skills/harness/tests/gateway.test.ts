// gateway.test.ts — claude and codex calls go through a host's model gateway.
//
// A host that runs a gateway (Nirvana Desktop runs OmniRoute) names it in
// NIRVANA_GATEWAY_* or in <NIRVANA_HOME>/.nirvana/gateway.json with its pid.
// While it is named and alive, every claude or codex call the driver makes
// carries the gateway's address, key and the model chosen for that runtime, in
// place of any other model; a runtime not named, a dead host's file or no
// gateway leaves the call as it was. The fakes record what they were started with.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gatewayArgs, gatewayFile, gatewayRoute, readGateway, type GatewayRoute } from "../../_shared/lib/gateway.ts";
import { callHostAgent, runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { CAPTURE_PRELUDE, readCapturedArgs, writeFakeCli } from "./helpers/fake-cli.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-gateway-"));
const BIN = path.join(TMP, "bin");
const CAP = path.join(TMP, "capture");
const HOME = path.join(TMP, "home");
for (const dir of [BIN, CAP, HOME]) fs.mkdirSync(dir, { recursive: true });

const GATEWAY_VARS = ["NIRVANA_GATEWAY_URL", "NIRVANA_GATEWAY_KEY", "NIRVANA_GATEWAY_MODELS"];
const MANAGED = [...GATEWAY_VARS, "NIRVANA_RUN_MODELS", "NIRVANA_HOME", "NIRVANA_MODEL", "ANTHROPIC_MODEL", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "PATH", "FAKE_CAPTURE_DIR", "NIRVANA_AGENT_RUNTIME"];
const SAVED: Record<string, string | undefined> = {};
const ENV_SEEN = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "NIRVANA_GATEWAY_KEY"];
const RECORD_ENV = `if (captureDir) fs.writeFileSync(path.join(captureDir, name + "-env.json"), JSON.stringify(Object.fromEntries(${JSON.stringify(ENV_SEEN)}.map(k => [k, process.env[k] ?? null]))));`;

beforeAll(() => {
  for (const key of MANAGED) SAVED[key] = process.env[key];
  for (const key of [...GATEWAY_VARS, "NIRVANA_MODEL", "ANTHROPIC_MODEL", "NIRVANA_AGENT_RUNTIME"]) delete process.env[key];
  process.env.NIRVANA_HOME = HOME;
  process.env.PATH = `${BIN}${path.delimiter}${SAVED.PATH ?? ""}`;
  process.env.FAKE_CAPTURE_DIR = CAP;
  // The person's own credentials, which a routed claude must not carry to the gateway.
  process.env.ANTHROPIC_API_KEY = "sk-ant-own";
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "own-oauth";
  writeFakeCli(BIN, "claude", CAPTURE_PRELUDE + RECORD_ENV + `await stdinLen(); process.stdout.write(JSON.stringify({ type: "result", is_error: false, result: "ok", session_id: "s1", total_cost_usd: 0 }));`);
  writeFakeCli(BIN, "codex", CAPTURE_PRELUDE + RECORD_ENV + `await stdinLen(); const oi = argv.indexOf("-o"); if (oi >= 0) fs.writeFileSync(argv[oi + 1], "ok"); console.log(JSON.stringify({ type: "turn.completed" }));`);
});

afterEach(() => {
  for (const key of GATEWAY_VARS) delete process.env[key];
  delete process.env.NIRVANA_MODEL;
  fs.rmSync(gatewayFile(), { force: true });
  for (const file of fs.readdirSync(CAP)) fs.rmSync(path.join(CAP, file), { force: true });
});

afterAll(() => {
  for (const key of MANAGED) {
    if (SAVED[key] === undefined) delete process.env[key];
    else process.env[key] = SAVED[key];
  }
  fs.rmSync(TMP, { recursive: true, force: true });
});

const name = (runtime: string, models: Record<string, string>) => {
  process.env.NIRVANA_GATEWAY_URL = "http://127.0.0.1:20128/";
  process.env.NIRVANA_GATEWAY_KEY = "sk-gateway";
  process.env.NIRVANA_GATEWAY_MODELS = JSON.stringify(models);
  return runtime;
};
const note = (pid: number, models: Record<string, string> = { "claude-code": "auto/cheap" }) => {
  fs.mkdirSync(path.dirname(gatewayFile()), { recursive: true });
  fs.writeFileSync(gatewayFile(), JSON.stringify({ url: "http://127.0.0.1:20999", key: "sk-file", pid, models }));
};
const seenEnv = (cli: string) => JSON.parse(fs.readFileSync(path.join(CAP, `${cli}-env.json`), "utf8"));
const run = (runtime: "claude-code" | "codex") => {
  const r = runHeadless({ runtime, prompt: "do the task", cwd: TMP, timeoutMs: 20_000 });
  expect(r.ok, r.error ?? r.stderr).toBe(true);
  return readCapturedArgs(CAP, runtime === "claude-code" ? "claude" : "codex");
};

describe("readGateway", () => {
  test("names nothing by default", () => {
    expect(readGateway()).toBeNull();
  });

  test("reads the variables, which win over a host's file", () => {
    note(process.pid);
    name("codex", { codex: "auto/best-free", "antigravity-cli": "ignored" });
    expect(readGateway()).toEqual({ url: "http://127.0.0.1:20128", key: "sk-gateway", models: { codex: "auto/best-free" } });
  });

  test("reads a live host's file, and ignores a dead host's", () => {
    note(process.pid);
    expect(readGateway()).toEqual({ url: "http://127.0.0.1:20999", key: "sk-file", models: { "claude-code": "auto/cheap" } });
    const gone = Bun.spawnSync(["bun", "-e", "0"]).pid;
    note(gone);
    expect(readGateway()).toBeNull();
  });

  test("names nothing without a key, an http address or a routed runtime", () => {
    name("claude-code", { "claude-code": "auto/cheap" });
    delete process.env.NIRVANA_GATEWAY_KEY;
    expect(readGateway()).toBeNull();
    name("claude-code", { "claude-code": "auto/cheap" });
    process.env.NIRVANA_GATEWAY_URL = "file:///etc";
    expect(readGateway()).toBeNull();
    name("claude-code", {});
    expect(readGateway()).toBeNull();
  });
});

describe("gatewayArgs", () => {
  const route = (runtime: "claude-code" | "codex"): GatewayRoute => ({ runtime, model: "auto/cheap", gateway: { url: "http://127.0.0.1:1", key: "k", models: {} } });

  test("claude: the gateway's model in place of any other", () => {
    expect(gatewayArgs(route("claude-code"), ["-p", "--model", "opus", "--output-format", "json", "--model=sonnet"])).toEqual(["--model", "auto/cheap", "-p", "--output-format", "json"]);
  });

  test("codex: its provider and model before the subcommand; other settings kept", () => {
    const args = gatewayArgs(route("codex"), ["exec", "--model", "gpt-5.3-codex", "-m", "o3", "-c", 'model_provider="openai"', "-c", 'model_reasoning_effort="low"', "-c", 'model="x"', "resume", "abc"]);
    expect(args.slice(args.indexOf("exec"))).toEqual(["exec", "-c", 'model_reasoning_effort="low"', "resume", "abc"]);
    expect(args.slice(0, args.indexOf("exec"))).toEqual([
      "-c", 'model_provider="nirvana_gateway"',
      "-c", 'model_providers.nirvana_gateway.name="Nirvana gateway"',
      "-c", 'model_providers.nirvana_gateway.base_url="http://127.0.0.1:1/v1"',
      "-c", 'model_providers.nirvana_gateway.env_key="NIRVANA_GATEWAY_KEY"',
      "-c", 'model_providers.nirvana_gateway.wire_api="responses"',
      "-c", "model_providers.nirvana_gateway.requires_openai_auth=false",
      "-c", 'model="auto/cheap"',
    ]);
  });

  test("only a model call is routed", () => {
    name("claude-code", { "claude-code": "auto/cheap", codex: "auto/cheap" });
    expect(gatewayRoute("claude", ["--version"])).toBeNull();
    expect(gatewayRoute("codex", ["login", "status"])).toBeNull();
    expect(gatewayRoute("agy", ["-p"])).toBeNull();
    expect(gatewayRoute("claude.cmd", ["-p"])?.runtime).toBe("claude-code");
  });
});

describe("the driver", () => {
  test("claude: the gateway's address, key and model, with the person's own credentials and pin left out", () => {
    name("claude-code", { "claude-code": "auto/best-free" });
    process.env.NIRVANA_MODEL = "opus";
    const args = run("claude-code");
    expect(args.filter(arg => arg === "--model")).toHaveLength(1);
    expect(args[args.indexOf("--model") + 1]).toBe("auto/best-free");
    expect(seenEnv("claude")).toEqual({
      ANTHROPIC_BASE_URL: "http://127.0.0.1:20128",
      ANTHROPIC_AUTH_TOKEN: "sk-gateway",
      ANTHROPIC_API_KEY: null,
      CLAUDE_CODE_OAUTH_TOKEN: null,
      ANTHROPIC_MODEL: "auto/best-free",
      ANTHROPIC_DEFAULT_HAIKU_MODEL: "auto/best-free",
      NIRVANA_GATEWAY_KEY: "sk-gateway",
    });
  });

  test("codex: the gateway as its provider, and the key in the variable that provider reads", () => {
    name("codex", { codex: "auto/cheap" });
    const args = run("codex");
    expect(args.slice(0, 2)).toEqual(["-c", 'model_provider="nirvana_gateway"']);
    expect(args).toContain('model_providers.nirvana_gateway.base_url="http://127.0.0.1:20128/v1"');
    expect(args).toContain('model="auto/cheap"');
    expect(args.indexOf("exec")).toBeGreaterThan(args.indexOf('model="auto/cheap"'));
    expect(seenEnv("codex").NIRVANA_GATEWAY_KEY).toBe("sk-gateway");
  });

  test("a run's own model goes through the gateway in place of the runtime's", () => {
    name("claude-code", { "claude-code": "auto/best-free", codex: "auto/best-free" });
    process.env.NIRVANA_RUN_MODELS = JSON.stringify({ "claude-code": "gemini/gemini-2.5-pro" });
    try {
      const args = run("claude-code");
      expect(args[args.indexOf("--model") + 1]).toBe("gemini/gemini-2.5-pro");
      expect(seenEnv("claude").ANTHROPIC_MODEL).toBe("gemini/gemini-2.5-pro");
      // Another runtime keeps the gateway's model for it.
      expect(run("codex")).toContain('model="auto/best-free"');
    } finally {
      delete process.env.NIRVANA_RUN_MODELS;
    }
  });

  test("a runtime the gateway does not route goes directly", () => {
    name("codex", { codex: "auto/cheap" });
    const args = run("claude-code");
    expect(args).not.toContain("--model");
    expect(seenEnv("claude")).toMatchObject({ ANTHROPIC_BASE_URL: null, ANTHROPIC_API_KEY: "sk-ant-own", CLAUDE_CODE_OAUTH_TOKEN: "own-oauth" });
  });

  test("a live host's file routes; once its host is gone, the call goes directly", () => {
    note(process.pid);
    expect(run("claude-code")).toContain("auto/cheap");
    expect(seenEnv("claude").ANTHROPIC_AUTH_TOKEN).toBe("sk-file");
    note(Bun.spawnSync(["bun", "-e", "0"]).pid);
    expect(run("claude-code")).not.toContain("--model");
    expect(seenEnv("claude").ANTHROPIC_BASE_URL).toBeNull();
  });

  test("a single call to the host runtime goes through it too", () => {
    name("claude-code", { "claude-code": "auto/cheap" });
    process.env.NIRVANA_AGENT_RUNTIME = "claude-code";
    try {
      const r = callHostAgent("", "one question", { timeoutMs: 20_000 });
      expect("error" in r ? r.error : "").toBe("");
      expect(readCapturedArgs(CAP, "claude").slice(0, 2)).toEqual(["--model", "auto/cheap"]);
      expect(seenEnv("claude").ANTHROPIC_BASE_URL).toBe("http://127.0.0.1:20128");
    } finally {
      delete process.env.NIRVANA_AGENT_RUNTIME;
    }
  });
});

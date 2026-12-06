// gateway.ts — a model gateway the runtimes' calls go through while a host runs one.
//
// A host that runs a gateway on this computer, as Nirvana Desktop runs OmniRoute,
// writes <NIRVANA_HOME|~>/.nirvana/gateway.json while it runs and removes it when
// the gateway stops:
//
//   { "url": "http://127.0.0.1:20128", "key": "sk-…", "pid": 4242,
//     "models": { "claude-code": "auto/best-free", "codex": "auto/best-free" } }
//
// NIRVANA_GATEWAY_URL, NIRVANA_GATEWAY_KEY and NIRVANA_GATEWAY_MODELS (JSON) say
// the same for one process and win over the file. A file whose pid is gone is a
// gateway that died with its host: it is ignored, so no run waits on an address
// nobody answers, and the runtime goes directly as before.
//
// Only Claude Code and Codex are routed, and only the ones `models` names: both
// take another address for their own process alone, claude through environment
// variables and codex through `-c` settings. The model is the run's own when it
// was started with one (`nrv dispatch --model`, a model the gateway offers),
// otherwise the gateway's for that runtime, which replaces any other, the
// person's pin included, because it is the model the person chose for that
// runtime's runs. The runtime's own sign-in and settings files are not touched.
import * as fs from "node:fs";
import * as path from "node:path";
import { hostFilesDir } from "./settings.ts";
import { runModel } from "./system-model.ts";

export const GATEWAY_RUNTIMES = ["claude-code", "codex"] as const;
export type GatewayRuntime = (typeof GATEWAY_RUNTIMES)[number];

export interface Gateway {
  /** Its address, without a trailing slash: Anthropic's API at the root, OpenAI's under /v1. */
  url: string;
  key: string;
  models: Partial<Record<GatewayRuntime, string>>;
}

export interface GatewayRoute {
  runtime: GatewayRuntime;
  model: string;
  gateway: Gateway;
}

/** The variable codex reads the gateway's key from, as its provider's `env_key`. */
export const GATEWAY_KEY_ENV = "NIRVANA_GATEWAY_KEY";
const PROVIDER = "nirvana_gateway";

export function gatewayFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(hostFilesDir(env), "gateway.json");
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // Someone else's process: alive, only not ours to signal.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function gateway(url: unknown, key: unknown, models: unknown): Gateway | null {
  if (typeof url !== "string" || !/^https?:\/\/[^\s/]+/.test(url.trim())) return null;
  if (typeof key !== "string" || !key.trim()) return null;
  const routed: Gateway["models"] = {};
  for (const runtime of GATEWAY_RUNTIMES) {
    const model = models && typeof models === "object" ? (models as Record<string, unknown>)[runtime] : undefined;
    if (typeof model === "string" && model.trim()) routed[runtime] = model.trim();
  }
  if (!Object.keys(routed).length) return null;
  return { url: url.trim().replace(/\/+$/, ""), key: key.trim(), models: routed };
}

/** The gateway named for this process, or null: the variables first, then a live host's file. */
export function readGateway(env: NodeJS.ProcessEnv = process.env): Gateway | null {
  const named = env.NIRVANA_GATEWAY_URL?.trim();
  if (named) {
    let models: unknown = null;
    try { models = JSON.parse(env.NIRVANA_GATEWAY_MODELS || "{}"); } catch { models = null; }
    return gateway(named, env[GATEWAY_KEY_ENV], models);
  }
  let note: { url?: unknown; key?: unknown; pid?: unknown; models?: unknown } | null;
  try { note = JSON.parse(fs.readFileSync(gatewayFile(env), "utf8")); } catch { return null; }
  if (!note || !alive(note.pid)) return null;
  return gateway(note.url, note.key, note.models);
}

const RUNTIME_OF_CLI: Record<string, GatewayRuntime> = { claude: "claude-code", codex: "codex" };

/**
 * Where this launch goes: through the gateway with the model chosen for its
 * runtime, or null for directly. Only a model call is routed (`claude -p`,
 * `codex exec`); a version check or any other subcommand goes as it is.
 */
export function gatewayRoute(cli: string, args: string[], env: NodeJS.ProcessEnv = process.env): GatewayRoute | null {
  const runtime = RUNTIME_OF_CLI[path.basename(cli).replace(/\.(cmd|exe|ps1)$/i, "")];
  if (!runtime) return null;
  const call = runtime === "claude-code" ? args.includes("-p") || args.includes("--print") : args.includes("exec");
  if (!call) return null;
  const found = readGateway(env);
  const routed = found?.models[runtime];
  return found && routed ? { runtime, model: runModel(runtime, env) ?? routed, gateway: found } : null;
}

/** The arguments without the `flag value` and `flag=value` pairs of these flags whose value `drop` names. */
function without(args: string[], flags: string[], drop: (value: string) => boolean = () => true): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (flags.includes(arg) && i + 1 < args.length && drop(args[i + 1]!)) {
      i++;
      continue;
    }
    const eq = arg.indexOf("=");
    if (arg.startsWith("-") && eq > 0 && flags.includes(arg.slice(0, eq)) && drop(arg.slice(eq + 1))) continue;
    out.push(arg);
  }
  return out;
}

/** A launch's arguments through the gateway: its model in place of any other, and for codex its provider. */
export function gatewayArgs(route: GatewayRoute, args: string[]): string[] {
  if (route.runtime === "claude-code") return ["--model", route.model, ...without(args, ["--model"])];
  const own = (value: string) => /^model(_provider)?\s*=/.test(value) || value.startsWith("model_providers.");
  const kept = without(without(args, ["--model", "-m"]), ["-c", "--config"], own);
  const set = (key: string, value: string | boolean) => ["-c", `${key}=${typeof value === "string" ? JSON.stringify(value) : String(value)}`];
  // Before the subcommand: codex lays its root settings over every subcommand's, `exec resume` included.
  return [
    ...set("model_provider", PROVIDER),
    ...set(`model_providers.${PROVIDER}.name`, "Nirvana gateway"),
    ...set(`model_providers.${PROVIDER}.base_url`, `${route.gateway.url}/v1`),
    ...set(`model_providers.${PROVIDER}.env_key`, GATEWAY_KEY_ENV),
    ...set(`model_providers.${PROVIDER}.wire_api`, "responses"),
    ...set(`model_providers.${PROVIDER}.requires_openai_auth`, false),
    ...set("model", route.model),
    ...kept,
  ];
}

/** The child's environment through the gateway, changed in place and returned. */
export function gatewayEnv<T extends Record<string, string | undefined>>(route: GatewayRoute, env: T): T {
  const out = env as Record<string, string | undefined>;
  if (route.runtime === "codex") {
    out[GATEWAY_KEY_ENV] = route.gateway.key;
    return env;
  }
  // Its own key, sign-in token and cloud switches would take it elsewhere.
  for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete out[name];
  out.ANTHROPIC_BASE_URL = route.gateway.url;
  out.ANTHROPIC_AUTH_TOKEN = route.gateway.key;
  // The smaller and larger models too, so no call asks for a Claude model the gateway may not have.
  for (const name of ["ANTHROPIC_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_SMALL_FAST_MODEL"]) out[name] = route.model;
  return env;
}

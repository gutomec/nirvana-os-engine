/**
 * config-schema.ts — Whitelist of editable env keys exposed in the Glance
 * Settings panel, grouped by category, with type/default/description metadata.
 *
 * Anything NOT in this schema is invisible to the UI (cannot be read or written).
 * Adding a key here is an opt-in to web-UI editability.
 *
 * The operational settings of the engine (routing mode, the pinned model, DNA
 * injection, the stall threshold, ...) are NOT here: they are keys of
 * _shared/lib/settings-schema.ts, edited by the engine section of the same
 * panel over /api/v1/settings, and a variable set here would only pin them.
 * This whitelist keeps what has no schema key: secrets, library scope, paths,
 * verbosity, the legacy host defaults and LLM_CASCADE.
 */

import { listRuntimes } from "../../../_shared/lib/host-agent-driver.ts";

/** Both pickers below are DERIVED from the driver's roster. Written by hand
 *  they listed five and four of the nine runtimes respectively, so the Settings
 *  panel could not offer a user the CLI they were actually sitting in. */
const RUNTIME_OPTIONS: string[] = listRuntimes().map((r) => r.name);
const HOST_CLI_OPTIONS: string[] = listRuntimes().map((r) => r.cli);

export type FieldType =
  | "enum"
  | "string"
  | "path"
  | "boolean"
  | "csv"
  | "secret";

export interface ConfigField {
  key: string;
  type: FieldType;
  label: string;
  description: string;
  default?: string;
  options?: string[];      // for enum
  placeholder?: string;
  sensitive?: boolean;     // mask value in GET, never include in plaintext
  recommendedScope?: "project" | "global";
  requiresRestart?: boolean; // changes require a Glance restart to fully apply
}

export interface ConfigGroup {
  id: string;
  label: string;
  description: string;
  fields: ConfigField[];
}

export const CONFIG_SCHEMA: ConfigGroup[] = [
  {
    id: "scope",
    label: "Scope",
    description: "How this project sees squads, businesses and mind-clones",
    fields: [
      {
        key: "NIRVANA_SCOPE",
        type: "enum",
        label: "Scope mode",
        description: "The project's own is stored in .nirvana/project.yaml, every project's in the global config.yaml. global → ~/squads + ~/businesses · project → only .nirvana/* · merge → both, project overrides",
        options: ["global", "project", "merge"],
        default: "global",
        recommendedScope: "project",
      },
      {
        key: "NIRVANA_PROJECT_ROOT",
        type: "path",
        label: "Project root override",
        description: "Absolute path. Empty → autodetected via .env / .nirvana / .git markers",
        recommendedScope: "project",
        requiresRestart: true,
      },
      {
        key: "NIRVANA_GLOBAL_INCLUDE_ONLY",
        type: "csv",
        label: "Global include-only",
        description: "When merge mode: CSV of slugs to include from globals (empty = all)",
        recommendedScope: "project",
      },
      {
        key: "NIRVANA_GLOBAL_EXCLUDE",
        type: "csv",
        label: "Global exclude",
        description: "When merge mode: CSV of slugs to exclude from globals",
        recommendedScope: "project",
      },
    ],
  },
  {
    id: "paths",
    label: "Paths",
    description: "Filesystem locations for libraries, registries and logs",
    fields: [
      {
        key: "NIRVANA_HOME",
        type: "path",
        label: "Nirvana home",
        description: "Parent of squads/ and businesses/",
        default: "$HOME",
        recommendedScope: "global",
      },
      {
        key: "SQUADS_DIR",
        type: "path",
        label: "Squads directory",
        default: "$NIRVANA_HOME/squads",
        description: "Where global squads live",
        recommendedScope: "global",
      },
      {
        key: "BUSINESSES_DIR",
        type: "path",
        label: "Businesses directory",
        default: "$NIRVANA_HOME/businesses",
        description: "Where global businesses live",
        recommendedScope: "global",
      },
      {
        key: "BUSINESSES_LIBRARY",
        type: "path",
        label: "Businesses library",
        default: "$NIRVANA_HOME/businesses/_library",
        description: "Mind-clone library root",
        recommendedScope: "global",
      },
      {
        key: "DNA_LIBRARY",
        type: "path",
        label: "DNA library",
        default: "$NIRVANA_HOME/businesses/_library/dna",
        description: "Where mind-clone categories live (often symlinks to external storage)",
        recommendedScope: "global",
      },
      {
        key: "MAESTRO_DIR",
        type: "path",
        label: "Maestro squad path",
        default: "$NIRVANA_HOME/squads/business-nirvana-maestro",
        description: "Maestro orchestrator squad location",
        recommendedScope: "global",
      },
      {
        key: "HARNESS_LOGS_DIR",
        type: "path",
        label: "Harness logs",
        default: "$HOME/.harness-logs",
        description: "Harness execution logs",
        recommendedScope: "global",
      },
      {
        key: "BUSINESSES_REGISTRY_PATH",
        type: "path",
        label: "Businesses registry",
        default: "$HOME/.businesses-registry.json",
        description: "Cached registry of businesses (regenerated by index-businesses)",
        recommendedScope: "global",
        requiresRestart: true,
      },
      {
        key: "SQUADS_REGISTRY_PATH",
        type: "path",
        label: "Squads registry",
        default: "$HOME/.squads-registry.json",
        description: "Cached registry of squads (regenerated by index-squads)",
        recommendedScope: "global",
        requiresRestart: true,
      },
      {
        key: "PROJECTS_OUTPUT_DIR",
        type: "path",
        label: "Projects output",
        default: ".projects-outputs",
        description: "Where harness writes project artifacts",
        recommendedScope: "project",
      },
    ],
  },
  {
    id: "runtime",
    label: "Runtime",
    description: "Verbosity and runtime flags",
    fields: [
      {
        key: "NIRVANA_VERBOSE",
        type: "boolean",
        label: "Verbose mode",
        description: "Stream sub-process stdout/stderr in real time",
        default: "0",
        recommendedScope: "global",
      },
      {
        key: "MAESTRO_ACTIVATOR_VERBOSE",
        type: "boolean",
        label: "Maestro activator verbose",
        description: "Verbose output for max-power activator scripts",
        default: "0",
        recommendedScope: "global",
      },
    ],
  },
  {
    id: "host_agents",
    label: "Host agent runtimes",
    description: "Defaults for AI host (claude/codex/agy/qwen/opencode)",
    fields: [
      {
        key: "NIRVANA_DEFAULT_HOST",
        type: "enum",
        label: "Default host agent",
        description: "Which CLI to invoke for sub-agent calls",
        options: HOST_CLI_OPTIONS,
        default: "claude",
        recommendedScope: "global",
      },
      {
        key: "NIRVANA_DEFAULT_MODEL",
        type: "string",
        label: "Default model",
        description: "Model id passed to host (e.g. claude-opus-4-7, gpt-5-codex)",
        recommendedScope: "global",
      },
      {
        key: "NIRVANA_HOST_RUNTIME",
        type: "enum",
        label: "Host runtime override",
        description: "Forces the session runtime (default = detected automatically by the host)",
        options: ["", ...RUNTIME_OPTIONS],
        recommendedScope: "global",
      },
      {
        key: "NIRVANA_HEARTBEAT_INTERVAL_MS",
        type: "string",
        label: "Heartbeat interval (ms)",
        description: "Stall watchdog poll interval; default 5000",
        recommendedScope: "global",
      },
    ],
  },
  {
    id: "routing",
    label: "Routing & resilience",
    description: "Quota failover and router tuning. Routing mode, pinned model and DNA injection live in the Engine section (nrv config).",
    fields: [
      {
        key: "LLM_CASCADE",
        type: "string",
        label: "LLM cascade (quota failover)",
        description: "Ordered, comma-separated chain of runtime:model@provider$budget. If one runs out of quota, the next takes over. E.g.: claude-code:opus,codex:gpt-6.1-sol$10,antigravity-cli:gemini-3-flash",
        placeholder: "claude-code,codex,antigravity-cli",
        recommendedScope: "global",
      },
      {
        key: "NIRVANA_RULE_MIN_SCORE",
        type: "string",
        label: "Rule match threshold",
        description: "Match sensitivity of the USE_* rules (a keyword match over the request). Default 0.15",
        placeholder: "0.15",
        recommendedScope: "global",
      },
      {
        key: "NIRVANA_COOLDOWN_FILE",
        type: "path",
        label: "Cooldown file override",
        description: "Where the cascade stores the cooldowns of exhausted runtimes. Empty → <project>/.nirvana/state/runtime-cooldowns.json",
        recommendedScope: "global",
      },
    ],
  },
  {
    id: "secrets",
    label: "API keys & secrets",
    description: "Credentials read by host agents and integrations. Values are masked; leave blank to keep current.",
    fields: [
      { key: "OPENAI_API_KEY",         type: "secret", label: "OpenAI",         description: "OpenAI API key",          sensitive: true, recommendedScope: "global" },
      { key: "ANTHROPIC_API_KEY",      type: "secret", label: "Anthropic",      description: "Anthropic API key",       sensitive: true, recommendedScope: "global" },
      // Project-scoped on purpose. Exported globally (shell rc), it makes the
      // *interactive* Claude Code session authenticate as a setup-token, and
      // that profile omits `subscriptionType` — the model picker then cannot
      // confirm the user's plan and walls plan-included models behind
      // "requires usage credits". Nirvana never needs the export: detectHost()
      // finds the runtime by PATH and the spawned CLI uses its own login.
      { key: "CLAUDE_CODE_OAUTH_TOKEN",type: "secret", label: "Claude Code OAuth", description: "Claude Code CLI OAuth token — optional. Keep it project-scoped; a global export hides plan-included models in the interactive model picker.", sensitive: true, recommendedScope: "project" },
      { key: "GOOGLE_API_KEY",         type: "secret", label: "Google",         description: "Google AI Studio key",    sensitive: true, recommendedScope: "global" },
      { key: "GEMINI_API_KEY",         type: "secret", label: "Gemini",         description: "Gemini API key",          sensitive: true, recommendedScope: "global" },
      { key: "GROQ_API_KEY",           type: "secret", label: "Groq",           description: "Groq API key",            sensitive: true, recommendedScope: "global" },
      { key: "APIFY_API_TOKEN",        type: "secret", label: "Apify",          description: "Apify scraping platform", sensitive: true, recommendedScope: "global" },
      { key: "FIRECRAWL_API_KEY",      type: "secret", label: "Firecrawl",      description: "Firecrawl scraping",      sensitive: true, recommendedScope: "global" },
      { key: "JINA_AI_API_KEY",        type: "secret", label: "Jina AI",        description: "Jina AI search/embeddings", sensitive: true, recommendedScope: "global" },
      { key: "META_ACCESS_TOKEN",      type: "secret", label: "Meta Ads token", description: "Meta marketing API",      sensitive: true, recommendedScope: "global" },
      { key: "YOUTUBE_DATA_API_KEY",   type: "secret", label: "YouTube Data",   description: "YouTube Data API",        sensitive: true, recommendedScope: "global" },
    ],
  },
];

/** Flatten schema into a Map for O(1) lookup */
export function buildKeyIndex(): Map<string, ConfigField> {
  const m = new Map<string, ConfigField>();
  for (const g of CONFIG_SCHEMA) for (const f of g.fields) m.set(f.key, f);
  return m;
}

export function isEditableKey(key: string): boolean {
  return buildKeyIndex().has(key);
}

export function getField(key: string): ConfigField | undefined {
  return buildKeyIndex().get(key);
}

export function maskSecret(v: string): string {
  if (!v) return "";
  if (v.length <= 6) return "***";
  return v.slice(0, 4) + "***" + v.slice(-2);
}

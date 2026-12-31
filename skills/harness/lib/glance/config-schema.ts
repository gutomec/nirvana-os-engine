/**
 * config-schema.ts — the keys the Glance Settings panel offers to keep.
 *
 * They are kept by _shared/lib/keys.ts (`nrv keys`), and the panel is told only
 * which are there, never a value. Every other setting of the engine is a key of
 * _shared/lib/settings-schema.ts, edited by the engine section of the same
 * panel over /api/v1/settings.
 */

export interface ConfigField {
  key: string;
  label: string;
  description: string;
  recommendedScope?: "project" | "global";
}

export interface ConfigGroup {
  id: string;
  label: string;
  description: string;
  fields: ConfigField[];
}

export const CONFIG_SCHEMA: ConfigGroup[] = [
  {
    id: "secrets",
    label: "Keys of services",
    description: "Keys the squads and the decision models use, kept on this computer for you alone. Leave blank to keep the current one.",
    fields: [
      { key: "OPENAI_API_KEY",         label: "OpenAI",         description: "OpenAI API key", recommendedScope: "global" },
      { key: "ANTHROPIC_API_KEY",      label: "Anthropic",      description: "Anthropic API key", recommendedScope: "global" },
      // Project-scoped on purpose. Exported globally (shell rc), it makes the
      // *interactive* Claude Code session authenticate as a setup-token, and
      // that profile omits `subscriptionType` — the model picker then cannot
      // confirm the user's plan and walls plan-included models behind
      // "requires usage credits". Nirvana never needs the export: detectHost()
      // finds the runtime by PATH and the spawned CLI uses its own login.
      { key: "CLAUDE_CODE_OAUTH_TOKEN",label: "Claude Code OAuth", description: "Claude Code CLI OAuth token — optional. Keep it project-scoped; a global export hides plan-included models in the interactive model picker.", recommendedScope: "project" },
      { key: "GOOGLE_API_KEY",         label: "Google",         description: "Google AI Studio key", recommendedScope: "global" },
      { key: "GEMINI_API_KEY",         label: "Gemini",         description: "Gemini API key", recommendedScope: "global" },
      { key: "GROQ_API_KEY",           label: "Groq",           description: "Groq API key", recommendedScope: "global" },
      { key: "APIFY_API_TOKEN",        label: "Apify",          description: "Apify scraping platform", recommendedScope: "global" },
      { key: "FIRECRAWL_API_KEY",      label: "Firecrawl",      description: "Firecrawl scraping", recommendedScope: "global" },
      { key: "JINA_AI_API_KEY",        label: "Jina AI",        description: "Jina AI search/embeddings", recommendedScope: "global" },
      { key: "META_ACCESS_TOKEN",      label: "Meta Ads token", description: "Meta marketing API", recommendedScope: "global" },
      { key: "YOUTUBE_DATA_API_KEY",   label: "YouTube Data",   description: "YouTube Data API", recommendedScope: "global" },
    ],
  },
];

const EDITABLE = new Set(CONFIG_SCHEMA.flatMap((group) => group.fields.map((field) => field.key)));

export function isEditableKey(key: string): boolean {
  return EDITABLE.has(key);
}

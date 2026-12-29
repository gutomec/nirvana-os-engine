// media-capabilities.ts — what this machine can make besides text.
//
// A worker asked for an image, a narrated video or a voiceover had no way to
// know whether anything here could make one, so it either faked the media or
// gave up on the whole delivery. This module answers once per dispatch, cheaply
// and offline: which API keys are set (never their values), which MCP servers
// the host runtimes configure, and which programs are on PATH. Nothing is
// called, nothing is spent. `nrv media` prints it; dispatch writes it into the
// brief of a squad or business that declares media needs.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { depsCache } from "./deps-home.ts";
import { OWN_MEDIA, ownMedia, ownMediaInWords } from "./runtime-abilities.ts";

const require = createRequire(import.meta.url);
const hostMcp = require("./host-mcp.js") as {
  listMcpServers: (opts?: { cwd?: string; home?: string }) => Array<{ name: string; configured_in: string[] }>;
};

export type MediaKind = "image" | "video" | "tts";
export const MEDIA_KINDS: MediaKind[] = ["image", "video", "tts"];
export type Provider = { id: string; via: "mcp" | "env" | "cli" | "browser" | "runtime"; detail: string };
export type MediaCapabilities = { image: Provider[]; video: Provider[]; tts: Provider[]; tools: Record<string, boolean> };

/** API keys, first name set wins per provider; the detail names the variable, never its value. */
const ENV_PROVIDERS: Array<{ vars: string[]; offers: Array<[MediaKind, string]> }> = [
  { vars: ["OPENAI_API_KEY"], offers: [["image", "gpt-image"], ["tts", "openai"]] },
  { vars: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], offers: [["image", "imagen"], ["video", "veo"], ["tts", "gemini-tts"]] },
  { vars: ["ELEVENLABS_API_KEY"], offers: [["tts", "elevenlabs"]] },
  { vars: ["REPLICATE_API_TOKEN"], offers: [["image", "replicate"], ["video", "replicate"]] },
  { vars: ["FAL_KEY"], offers: [["image", "fal"], ["video", "fal"]] },
  { vars: ["RUNWAY_API_KEY"], offers: [["video", "runway"]] },
  { vars: ["LUMA_API_KEY"], offers: [["video", "luma"]] },
  { vars: ["HEYGEN_API_KEY"], offers: [["video", "heygen"]] },
];

/** MCP server names, read by what they suggest. A word naming the medium wins
 *  over the vendor (`fal-video` is video only); a name that suggests nothing is
 *  not listed. */
const MCP_WORDS: Array<[RegExp, MediaKind[]]> = [
  [/image|imagen|dall-?e|midjourney|flux|stability|ideogram|recraft/, ["image"]],
  [/video|veo|sora|kling|pika/, ["video"]],
  [/tts|speech|voice|audio/, ["tts"]],
];
const MCP_VENDORS: Array<[RegExp, MediaKind[]]> = [
  [/higgsfield|replicate|(^|[^a-z])fal([^a-z]|$)/, ["image", "video"]],
  [/elevenlabs/, ["tts"]],
  [/heygen|runway|luma/, ["video"]],
];

export function classifyMcp(name: string): MediaKind[] {
  const n = name.toLowerCase();
  const pick = (rules: Array<[RegExp, MediaKind[]]>) => {
    const kinds = new Set<MediaKind>();
    for (const [re, ks] of rules) if (re.test(n)) ks.forEach((k) => kinds.add(k));
    return MEDIA_KINDS.filter((k) => kinds.has(k));
  };
  const words = pick(MCP_WORDS);
  return words.length ? words : pick(MCP_VENDORS);
}

/** Where Playwright keeps its browsers: the run's own setting, the engine's
 *  cache (deps-home.ts), then the platform default. */
export function playwrightDirs(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform, engineCache: string): string[] {
  const dirs = [env.PLAYWRIGHT_BROWSERS_PATH, engineCache];
  if (platform === "darwin") dirs.push(path.join(home, "Library", "Caches", "ms-playwright"));
  else if (platform === "win32") dirs.push(path.join(env.LOCALAPPDATA || path.join(home, "AppData", "Local"), "ms-playwright"));
  else dirs.push(path.join(env.XDG_CACHE_HOME || path.join(home, ".cache"), "ms-playwright"));
  return dirs.filter((d): d is string => !!d && d !== "0");
}

function hasBrowsers(dir: string): boolean {
  try { return fs.readdirSync(dir).some((e) => /^(chromium|firefox|webkit)/.test(e)); } catch { return false; }
}

export interface DetectOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  cwd?: string;
  platform?: NodeJS.Platform;
  /** PATH lookup; Bun.which resolves PATHEXT on Windows. */
  which?: (bin: string) => string | null;
}

/** A Chromium profile with a cookie store: Default/Cookies or, on newer
 *  builds, Default/Network/Cookies. */
export function hasAiStudioSession(profileDir: string): boolean {
  return ["Cookies", path.join("Network", "Cookies")].some((f) => fs.existsSync(path.join(profileDir, "Default", f)));
}

export function detectMediaCapabilities(opts: DetectOptions = {}): MediaCapabilities {
  const env = opts.env ?? process.env;
  const home = opts.home ?? os.homedir();
  const platform = opts.platform ?? process.platform;
  const which = opts.which ?? ((bin: string) => Bun.which(bin));
  const out: MediaCapabilities = { image: [], video: [], tts: [], tools: {} };
  const add = (kind: MediaKind, p: Provider) => { if (!out[kind].some((q) => q.id === p.id && q.via === p.via)) out[kind].push(p); };

  for (const { vars, offers } of ENV_PROVIDERS) {
    const set = vars.find((v) => !!env[v]?.trim());
    if (set) for (const [kind, id] of offers) add(kind, { id, via: "env", detail: set });
  }

  let servers: Array<{ name: string; configured_in: string[] }> = [];
  try { servers = hostMcp.listMcpServers({ cwd: opts.cwd, home: opts.home }); } catch { /* no host config */ }
  for (const s of servers) for (const kind of classifyMcp(s.name)) add(kind, { id: s.name, via: "mcp", detail: s.configured_in.join(", ") });

  const on = (bin: string) => !!which(bin);
  out.tools = {
    ffmpeg: on("ffmpeg"),
    ffprobe: on("ffprobe"),
    hyperframes: on("hyperframes"),
    playwright_browsers: playwrightDirs(env, home, platform, opts.home ? path.join(opts.home, ".nirvana", "cache", "playwright") : depsCache("playwright")).some(hasBrowsers),
    whisper: on("whisper"),
    whisper_cpp: on("whisper-cpp") || on("whisper-cli"),
    say: platform === "darwin" && on("say"),
    edge_tts: on("edge-tts"),
    piper: on("piper"),
  };
  if (out.tools.hyperframes) add("video", { id: "hyperframes", via: "cli", detail: "renders HTML compositions to video" });
  // The person's own Google AI Studio, through the browser profile a squad
  // signs in once (tutorial-video's aistudio-login). Its presence says a
  // session was saved, not that it is still valid; nothing is opened here.
  if (hasAiStudioSession(path.join(home, ".nirvana", "cache", "aistudio-profile"))) {
    add("tts", { id: "aistudio", via: "browser", detail: "Google AI Studio session, gemini-3.8-flash-tts" });
  }
  if (out.tools.say) add("tts", { id: "say", via: "cli", detail: "macOS voices" });
  if (out.tools.edge_tts) add("tts", { id: "edge-tts", via: "cli", detail: "edge-tts" });
  if (out.tools.piper) add("tts", { id: "piper", via: "cli", detail: "piper" });
  return out;
}

const TOOL_LABEL: Record<string, string> = {
  ffmpeg: "ffmpeg", ffprobe: "ffprobe", hyperframes: "hyperframes", playwright_browsers: "playwright browsers",
  whisper: "whisper", whisper_cpp: "whisper-cpp", say: "say", edge_tts: "edge-tts", piper: "piper",
};

const providerLine = (ps: Provider[]) => ps.length ? ps.map((p) => `${p.id} (${p.via}: ${p.detail})`).join("; ") : "none";
const toolsLine = (tools: Record<string, boolean>) => Object.keys(tools).filter((k) => tools[k]).map((k) => TOOL_LABEL[k] ?? k).join(", ") || "none";

/** Which runtime reads each host configuration file (host-mcp.js), by the first word of its label. */
const HOST_OF_LABEL: Record<string, string> = { "claude-code": "claude-code", codex: "codex", antigravity: "antigravity-cli", project: "claude-code" };

export interface MediaReach {
  /** The runtime the worker runs on. */
  runtime: string;
  /** The runtimes it may call for a piece of its work (runtime-calls.ts). */
  callable: readonly string[];
}

/**
 * What THIS worker reaches. An MCP server belongs to the runtimes that
 * configure it: a worker on Claude Code was told it could make images with
 * servers only Codex has, and had no way to them. A server of its own runtime is
 * listed as it is; one of a runtime it may call is listed as that runtime, to be
 * asked; any other is left out. Keys, programs and the browser session are the
 * machine's, so they stay.
 */
export function mediaWithinReach(caps: MediaCapabilities, reach: MediaReach): { own: MediaCapabilities; through: Partial<Record<MediaKind, string[]>> } {
  const own: MediaCapabilities = { image: [], video: [], tts: [], tools: caps.tools };
  const through: Partial<Record<MediaKind, string[]>> = {};
  for (const kind of MEDIA_KINDS) {
    for (const p of caps[kind]) {
      const hosts = p.via === "mcp" ? [...new Set(p.detail.split(", ").map((label) => HOST_OF_LABEL[label.split(" ")[0]]).filter(Boolean))] : [];
      if (p.via !== "mcp" || hosts.includes(reach.runtime)) { own[kind].push(p); continue; }
      for (const rt of hosts) if (reach.callable.includes(rt) && !through[kind]?.includes(rt)) (through[kind] ??= []).push(rt);
    }
  }
  // What a runtime makes with tools of its own, with no server configured: this
  // worker's first, then those of the runtimes it may call.
  for (const m of ownMedia(reach.runtime)) own[m.kind].unshift({ id: "this program's own generator", via: "runtime", detail: `${m.does}; always this one, unless the brief asks for another` });
  for (const rt of reach.callable) {
    if (rt === reach.runtime) continue;
    for (const m of ownMedia(rt)) if (!through[m.kind]?.includes(rt)) (through[m.kind] ??= []).push(rt);
  }
  return { own, through };
}

/** The worker's `## Media available` section. With `reach`, only what that worker can get to, and how. */
export function mediaSection(caps: MediaCapabilities, reach?: MediaReach): string {
  const { own, through } = reach ? mediaWithinReach(caps, reach) : { own: caps, through: {} as Partial<Record<MediaKind, string[]>> };
  const line = (k: MediaKind) => {
    const asked = (through[k] ?? []).map((rt) => `${rt} (ask it: nrv exec --runtime=${rt} --work --piece "<name>" --detach "<request>")`);
    return own[k].length || !asked.length ? [providerLine(own[k]), ...asked].join("; ") : asked.join("; ");
  };
  return [
    "## Media available",
    ...MEDIA_KINDS.map((k) => `${k}: ${line(k)}`),
    `tools: ${toolsLine(own.tools)}`,
    "Use only what is listed here. When the user asked for media that is not listed, do not fake it (no placeholder or stand-in presented as the real thing): research how the user can enable it (web search), explain it in the delivery under \"What to enable\", and deliver the rest.",
  ].join("\n");
}

/** Plain English for `nrv media`. */
export function renderMediaCapabilities(caps: MediaCapabilities): string {
  return [
    "Media this machine can make (detected offline: API key names, MCP servers configured for the runtimes, programs on PATH):",
    "",
    ...MEDIA_KINDS.map((k) => `  ${k.padEnd(6)} ${providerLine(caps[k])}`),
    `  ${"tools".padEnd(6)} ${toolsLine(caps.tools)}`,
    "",
    "What each runtime makes with a generator of its own (one not listed makes text and code):",
    "",
    ...Object.keys(OWN_MEDIA).map((rt) => `  ${rt.padEnd(16)} ${ownMediaInWords(rt)}`),
    "",
    "A key or server being present does not prove it works or has credit; nothing was called.",
  ].join("\n");
}

// Underscore counts as a separator: `image_generation` and `tts` are both needs.
const MEDIA_WORDS = /(^|[^a-z])(images?|videos?|tts|text[-_ ]?to[-_ ]?speech|voice-?over|narration)([^a-z]|$)/i;

function readYaml(file: string): any {
  try { return Bun.YAML.parse(fs.readFileSync(file, "utf8")); } catch { return null; }
}

/** Whether a squad or business declares media needs: `media:` in its manifest,
 *  or (a squad) a capability's `tools_required` or its dependencies.yaml naming
 *  image, video or speech. */
export function declaresMediaNeeds(kind: "squad" | "business", dir: string): boolean {
  const manifest = readYaml(path.join(dir, kind === "squad" ? "squad.yaml" : "business.yaml"));
  if (Array.isArray(manifest?.media) && manifest.media.length) return true;
  if (kind === "business") return false;
  const caps: any[] = Array.isArray(manifest?.capabilities) ? manifest.capabilities : [];
  if (caps.some((c) => Array.isArray(c?.tools_required) && c.tools_required.some((t: unknown) => typeof t === "string" && MEDIA_WORDS.test(t)))) return true;
  try { return MEDIA_WORDS.test(fs.readFileSync(path.join(dir, "dependencies.yaml"), "utf8")); } catch { return false; }
}

// nirvana-bots.ts — the person's own bots: agents that keep a name, a role,
// a runtime and their instructions, and run one turn at a time with the
// engine's MCP server, so they use Nirvana the way the person does. They live
// next to the library, one folder each under BOTS_DIR (~/bots by default):
//
//   <BOTS_DIR>/<id>/bot.yaml     name, description, runtime, model, effort, created_at
//   <BOTS_DIR>/<id>/SOUL.md      who the bot is and how it works (its system prompt)
//   <BOTS_DIR>/<id>/.state.json  the runtime session it continues, written by the engine
//
// Everything is a file the person can read and change. The engine writes a
// bot only when asked (`nrv bot create`, `nrv bot edit`) and removes one only
// when asked. A SOUL.md it wrote follows a new name or description; one the
// person wrote changes only when they give new instructions.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse, stringify } from "yaml";
import { paths } from "./bun-helpers.ts";
import { envPath } from "./env-path.js";
import { connectorsWorkOn, readConnectors, type BotConnector } from "./bot-connectors.ts";

/** A bot's id: its folder's name, what `nrv bot ask` takes. */
export const BOT_ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
/** The runtimes a bot can run on: the ones the engine can hand its MCP server to. */
export const BOT_RUNTIMES = ["claude-code", "codex"] as const;
export type BotRuntime = (typeof BOT_RUNTIMES)[number];

/** The efforts a bot may run at, by runtime: claude `--effort`, codex `model_reasoning_effort`. */
export const BOT_EFFORTS: Record<BotRuntime, readonly string[]> = {
  "claude-code": ["low", "medium", "high", "xhigh", "max"],
  codex: ["low", "medium", "high", "xhigh"],
};

/** The effort as given, checked against the runtime: null for the runtime's own. Throws with a sentence the person can act on. */
function effortFor(value: unknown, runtime: BotRuntime): string | null {
  if (value === null || value === undefined || value === "") return null;
  const level = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (!BOT_EFFORTS[runtime].includes(level)) throw new Error(`A bot on ${runtime} runs at ${BOT_EFFORTS[runtime].join(", ")}, or at the runtime's own effort (got "${String(value)}").`);
  return level;
}

export interface NirvanaBot {
  id: string;
  dir: string;
  name: string;
  description: string;
  runtime: BotRuntime;
  model: string | null;
  /** The effort it answers at; null for its runtime's own. */
  effort: string | null;
  created_at: string | null;
  /** The person's connectors it may use (bot-connectors.ts); none by default. */
  connectors: BotConnector[];
}

export function botsDir(): string {
  const configured = (paths as Record<string, string | undefined>).BOTS_DIR;
  if (configured) return configured;
  return envPath("BOTS_DIR") || path.join(envPath("NIRVANA_HOME") || os.homedir(), "bots");
}

/** A name as an id: "Café Studio" → "cafe-studio". */
export function botIdFor(name: string): string {
  return name.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
}

const isRuntime = (value: unknown): value is BotRuntime => typeof value === "string" && (BOT_RUNTIMES as readonly string[]).includes(value);

export function readBot(id: string): NirvanaBot | null {
  if (!BOT_ID_RE.test(id)) return null;
  const dir = path.join(botsDir(), id);
  let raw: Record<string, unknown>;
  try {
    raw = parse(fs.readFileSync(path.join(dir, "bot.yaml"), "utf8")) ?? {};
  } catch {
    return null;
  }
  if (typeof raw !== "object" || !isRuntime(raw.runtime)) return null;
  return {
    id,
    dir,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : id,
    description: typeof raw.description === "string" ? raw.description.trim() : "",
    runtime: raw.runtime,
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
    // One its runtime does not take, as after a change of runtime by hand, is the runtime's own.
    effort: typeof raw.effort === "string" && BOT_EFFORTS[raw.runtime].includes(raw.effort) ? raw.effort : null,
    created_at: typeof raw.created_at === "string" ? raw.created_at : null,
    connectors: readConnectors(raw.connectors),
  };
}

function writeAtomic(file: string, text: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, text, "utf8");
  fs.renameSync(temporary, file);
}

/** A bot's bot.yaml as written, other keys kept, changed by `change`. */
function rewriteBotYaml(bot: NirvanaBot, change: (raw: Record<string, unknown>) => void): void {
  const file = path.join(bot.dir, "bot.yaml");
  const raw = (parse(fs.readFileSync(file, "utf8")) ?? {}) as Record<string, unknown>;
  change(raw);
  writeAtomic(file, stringify(raw));
}

/** Gives the bot these connectors, in place of the ones it had; an empty list takes them all away. */
export function setBotConnectors(id: string, connectors: unknown): NirvanaBot {
  const bot = readBot(id);
  if (!bot) throw new Error(`There is no bot "${id}".`);
  if (!Array.isArray(connectors)) throw new Error("The connectors are a list.");
  const list = readConnectors(connectors);
  if (list.length !== connectors.length) throw new Error("Each connector needs a name, an access of ask or allowed, and an https URL when it has one.");
  if (list.length && !connectorsWorkOn(bot.runtime)) throw new Error(`${bot.name} runs on ${bot.runtime}, and connectors work on claude-code bots for now.`);
  rewriteBotYaml(bot, raw => {
    if (list.length) raw.connectors = list;
    else delete raw.connectors;
  });
  return readBot(id)!;
}

export interface BotChanges {
  name?: unknown;
  description?: unknown;
  runtime?: unknown;
  /** A model's id, or null (or "") for the runtime's default. */
  model?: unknown;
  /** An effort its runtime takes, or null (or "") for the runtime's own. */
  effort?: unknown;
  /** New instructions; null (or blank) writes them again from the name and description. */
  soul?: unknown;
}

const MAX_SOUL = 40_000;

/** Whether a bot's SOUL.md is still the one the engine wrote for its name and description. */
export function soulIsWritten(bot: NirvanaBot, soul: string = botSoul(bot)): boolean {
  return soul === soulFor(bot.name, bot.description);
}

/**
 * Changes a bot: its name (its id and folder stay), what it does, its runtime,
 * its model and its instructions. Throws with a sentence the person can act on.
 */
export function updateBot(id: string, changes: BotChanges): NirvanaBot {
  const bot = readBot(id);
  if (!bot) throw new Error(`There is no bot "${id}".`);
  const text = (value: unknown, what: string) => {
    if (typeof value !== "string") throw new Error(`${what} is text.`);
    return value.trim();
  };
  const name = changes.name === undefined ? bot.name : text(changes.name, "A name");
  if (!name || name.length > 60) throw new Error("A bot needs a name of 1 to 60 characters.");
  const description = changes.description === undefined ? bot.description : text(changes.description, "A description");
  if (description.length > 2000) throw new Error("The description is longer than 2000 characters.");
  const runtime = changes.runtime === undefined ? bot.runtime : changes.runtime;
  if (!isRuntime(runtime)) throw new Error(`A bot runs on ${BOT_RUNTIMES.join(" or ")} (got "${String(runtime)}").`);
  const model = changes.model === undefined ? bot.model : changes.model === null ? null : text(changes.model, "A model") || null;
  if (model && (model.length > 120 || /\s/.test(model))) throw new Error("A model is one id, such as opus or gpt-6.1-sol.");
  // Another runtime takes other efforts: one it does not take goes back to the runtime's own unless a new one is given.
  const effort = changes.effort !== undefined ? effortFor(changes.effort, runtime) : bot.effort && BOT_EFFORTS[runtime].includes(bot.effort) ? bot.effort : null;
  if (bot.connectors.length && !connectorsWorkOn(runtime)) {
    throw new Error(`${bot.name} has connectors of yours, which work on claude-code bots for now: take them away first, or keep it on claude-code.`);
  }
  let soul: string | undefined;
  if (changes.soul !== undefined) {
    const given = changes.soul === null ? "" : text(changes.soul, "The instructions");
    if (given.length > MAX_SOUL) throw new Error(`The instructions are longer than ${MAX_SOUL} characters.`);
    soul = given ? `${given}\n` : soulFor(name, description);
  } else if ((name !== bot.name || description !== bot.description) && soulIsWritten(bot)) {
    soul = soulFor(name, description);
  }
  rewriteBotYaml(bot, raw => {
    raw.name = name;
    raw.description = description;
    raw.runtime = runtime;
    if (model) raw.model = model;
    else delete raw.model;
    if (effort) raw.effort = effort;
    else delete raw.effort;
    raw.updated_at = new Date().toISOString();
  });
  if (soul !== undefined) writeAtomic(path.join(bot.dir, "SOUL.md"), soul);
  return readBot(id)!;
}

/** Every bot whose bot.yaml reads, by name. */
export function nirvanaBots(): NirvanaBot[] {
  let names: string[];
  try {
    names = fs.readdirSync(botsDir());
  } catch {
    return [];
  }
  return names.map(readBot).filter((bot): bot is NirvanaBot => bot !== null).sort((a, b) => a.name.localeCompare(b.name));
}

/** The bot a name or id points to: the id, or the name without case. */
export function findBot(reference: string): NirvanaBot | null {
  const want = reference.replace(/^@/, "").trim();
  return readBot(want) ?? nirvanaBots().find((bot) => bot.name.toLowerCase() === want.toLowerCase()) ?? null;
}

export function soulFor(name: string, description: string): string {
  return [
    `# ${name}`,
    "",
    `You are ${name}, one of the person's bots in Nirvana.`,
    "",
    "## What you do",
    "",
    description.trim() || "Help with the part of the work you are given.",
    "",
    "## How you work",
    "",
    "- Do the task you are given, then say in a few lines what you did and where the files are.",
    "- Ask only what you cannot decide yourself; say what you assumed otherwise.",
    "- Reply in the language of the task.",
    "",
  ].join("\n");
}

export interface NewBot {
  name: string;
  description: string;
  runtime: string;
  model?: string | null;
  /** An effort its runtime takes; none: the runtime's own. */
  effort?: string | null;
  /** The folder name; made from the name when omitted. */
  id?: string;
}

/** Writes a new bot's folder. Throws with a sentence the person can act on. */
export function createBot(input: NewBot, now: Date = new Date()): NirvanaBot {
  const name = input.name.trim();
  if (!name || name.length > 60) throw new Error("A bot needs a name of 1 to 60 characters.");
  const description = input.description.trim();
  if (description.length > 2000) throw new Error("The description is longer than 2000 characters.");
  if (!isRuntime(input.runtime)) throw new Error(`A bot runs on ${BOT_RUNTIMES.join(" or ")} (got "${input.runtime}").`);
  const effort = effortFor(input.effort, input.runtime);
  const id = input.id?.trim() || botIdFor(name);
  if (!BOT_ID_RE.test(id)) throw new Error(`"${id}" cannot be a bot's id: lowercase letters, digits and dashes, up to 48.`);
  const dir = path.join(botsDir(), id);
  if (fs.existsSync(dir)) throw new Error(`There is already a bot "${id}" (${dir}).`);
  fs.mkdirSync(dir, { recursive: true });
  const yaml = { name, description, runtime: input.runtime, ...(input.model?.trim() ? { model: input.model.trim() } : {}), ...(effort ? { effort } : {}), created_at: now.toISOString() };
  fs.writeFileSync(path.join(dir, "bot.yaml"), stringify(yaml), "utf8");
  fs.writeFileSync(path.join(dir, "SOUL.md"), soulFor(name, description), "utf8");
  return readBot(id)!;
}

/** Removes a bot's folder: its definition, instructions and session. Its calls' files stay. */
export function removeBot(id: string): boolean {
  const bot = readBot(id);
  if (!bot) return false;
  fs.rmSync(bot.dir, { recursive: true, force: true });
  return true;
}

export function botSoul(bot: NirvanaBot): string {
  try {
    return fs.readFileSync(path.join(bot.dir, "SOUL.md"), "utf8");
  } catch {
    return soulFor(bot.name, bot.description);
  }
}

interface BotState {
  session?: { runtime: string; id: string };
}

const stateFile = (bot: NirvanaBot) => path.join(bot.dir, ".state.json");

/** The runtime session the bot continues, when it ran on the same runtime before. */
export function botSession(bot: NirvanaBot): string | null {
  try {
    const state = JSON.parse(fs.readFileSync(stateFile(bot), "utf8")) as BotState;
    return state.session?.runtime === bot.runtime && typeof state.session.id === "string" ? state.session.id : null;
  } catch {
    return null;
  }
}

export function saveBotSession(bot: NirvanaBot, sessionId: string | null): void {
  const state: BotState = sessionId ? { session: { runtime: bot.runtime, id: sessionId } } : {};
  try {
    fs.writeFileSync(stateFile(bot), JSON.stringify(state, null, 2), "utf8");
  } catch {
    /* the bot was removed while it worked: nothing to keep */
  }
}

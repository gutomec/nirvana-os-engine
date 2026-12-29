// model-catalog.ts — every model of every runtime here, what it reads and its
// place in the public rankings, as Nirvana Desktop keeps it for the engine.
//
// The app builds the catalog (each runtime's own model list, models.dev and
// LMArena's rankings) and leaves it in `model-catalog.json`, best placed first,
// beside runtime-models.json. The engine only reads it: with no app there is no
// catalog, and each runtime's own list is named instead.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownMediaInWords, playsInWords } from "./runtime-abilities.ts";

export interface CatalogBoard { id: string; name: string; published: string | null; total: number }
export interface CatalogEntry {
  runtime: string; id: string; label: string; kind: "chat" | "image"; default?: boolean;
  reads?: string[]; writes?: string[]; context?: number | null;
  /** What its maker charges for a million tokens, in dollars. A person on a subscription does not pay it. */
  price?: { input: number; output: number } | null;
  /** Place on each board, by the board's id. */
  places: Record<string, number>;
}
export interface ModelCatalogFile { readAt: string; boards: CatalogBoard[]; models: CatalogEntry[] }

/** How a person or an agent lists a runtime's models without the catalog: names only, no places. */
export const OWN_LISTS: Readonly<Record<string, string>> = {
  "claude-code": "/model inside Claude Code",
  codex: "codex debug models",
  "antigravity-cli": "agy models",
  "grok-cli": "grok models",
  pi: "pi --list-models",
  opencode: "opencode models",
  "muse-code": "muse exec --list-models",
};

/** Beside the host's other files (settings.ts, hostFilesDir), said here again so that no parser is loaded: this answers at once. */
export function modelCatalogPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.NIRVANA_HOST_DIR?.trim() || path.join(env.NIRVANA_HOME?.trim() || os.homedir(), ".nirvana"), "model-catalog.json");
}

/** The catalog as the app last left it, or null when there is none that can be read. */
export function readModelCatalog(env: NodeJS.ProcessEnv = process.env): ModelCatalogFile | null {
  try {
    const kept = JSON.parse(fs.readFileSync(modelCatalogPath(env), "utf8")) as Partial<ModelCatalogFile>;
    if (!Array.isArray(kept.models) || !Array.isArray(kept.boards)) return null;
    const models = kept.models.filter((m) => m && typeof m.runtime === "string" && typeof m.id === "string" && m.places && typeof m.places === "object");
    return models.length ? { readAt: String(kept.readAt ?? ""), boards: kept.boards, models } : null;
  } catch {
    return null;
  }
}

const placesOf = (m: CatalogEntry, boards: CatalogBoard[]): string =>
  boards.flatMap((b) => (m.places[b.id] ? [`${b.name} #${m.places[b.id]}`] : [])).join(", ");

function abilitiesOf(m: CatalogEntry): string {
  return [
    m.reads?.length ? `reads ${m.reads.join(", ")}` : "",
    m.writes?.length ? `writes ${m.writes.join(", ")}` : "",
    m.context ? `holds ${m.context.toLocaleString("en-US")} tokens` : "",
    m.price ? `list price $${m.price.input} in and $${m.price.output} out` : "",
  ].filter(Boolean).join(", ");
}

function lineOf(m: CatalogEntry, boards: CatalogBoard[]): string {
  return `- ${m.id}${m.label !== m.id ? ` (${m.label})` : ""}${m.default ? ", its default" : ""}: ${[placesOf(m, boards) || "in no ranking", abilitiesOf(m)].filter(Boolean).join("; ")}`;
}

const sourceOf = (c: ModelCatalogFile): string => {
  const last = c.boards.map((b) => b.published ?? "").sort().at(-1);
  return `LMArena's public rankings${last ? `, as published up to ${last}` : ""}; #1 is the best of all makers`;
};

const chatModels = (c: ModelCatalogFile, runtime: string): CatalogEntry[] =>
  c.models.filter((m) => m.runtime === runtime && m.kind === "chat" && m.id !== "default");

/** How many one answer names: Pi alone offers hundreds, and those past these are placed below them or nowhere. */
const SHOWN = 60;

/** One runtime's models, best placed for work first. */
export function renderRuntimeModels(c: ModelCatalogFile, runtime: string, all = false): string {
  const models = chatModels(c, runtime);
  const shown = all ? models : models.slice(0, SHOWN);
  const drawn = c.models.filter((m) => m.runtime === runtime && m.kind === "image");
  return [
    `Models of ${runtime}, the best placed for work first (${sourceOf(c)}):`,
    ...shown.map((m) => lineOf(m, c.boards)),
    ...(shown.some((m) => m.price) ? ["List prices are the maker's, per million tokens: on a subscription they tell only how fast a model uses up its limit."] : []),
    ...(models.length > shown.length ? [`- and ${models.length - shown.length} more, placed below these or in no ranking: nrv models ${runtime} --all`] : []),
    `It makes text and code${ownMediaInWords(runtime) ? `, and with a generator of its own it ${ownMediaInWords(runtime)}` : "; it has no image, video or speech tool of its own"}.${playsInWords(runtime)}`,
    ...drawn.map((m) => `The best image model of its maker in the rankings is ${m.label}${placesOf(m, c.boards) ? ` (${placesOf(m, c.boards)})` : ""}; its generator picks the one it uses.`),
  ].join("\n");
}

/** Every runtime in one line: which of its models leads on each ranking. */
export function renderBestModels(c: ModelCatalogFile): string {
  const runtimes = [...new Set(c.models.map((m) => m.runtime))];
  const lines = runtimes.flatMap((runtime) => {
    const leads = new Map<CatalogEntry, string[]>();
    for (const b of c.boards) {
      const best = c.models.filter((m) => m.runtime === runtime && m.places[b.id]).sort((x, y) => x.places[b.id]! - y.places[b.id]!)[0];
      if (best) leads.set(best, [...(leads.get(best) ?? []), `${b.name} #${best.places[b.id]}`]);
    }
    const count = chatModels(c, runtime).length;
    return [`- ${runtime} (${count} model${count === 1 ? "" : "s"}): ${[...leads].map(([m, places]) => `${m.id} (${places.join(", ")})`).join("; ") || "none in a ranking"}`];
  });
  return [`Best placed models of each runtime here (${sourceOf(c)}):`, ...lines, "", "nrv models <runtime> lists all of one, best first, with what each reads."].join("\n");
}

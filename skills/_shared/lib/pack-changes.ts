/**
 * pack-changes.ts — what the last update of a pack changed on this computer, and
 * the way back for a component the user had edited.
 *
 * The overlay already copied an edited component aside before writing over it,
 * and said so in a line of a terminal nobody reads when the app updates packs on
 * its own. The account of the last update is kept in the pack's own record
 * (`last_update` in ~/.nirvana/packs/<slug>.json), for `nrv update <pack>
 * --changes` and for the app to show.
 *
 * A component the user takes back is theirs from then on: it is listed in
 * ~/.nirvana/pack-kept.json, and no pack writes over it until the user asks for
 * the pack's copy again (`--take`). Without that, the next automatic update
 * would replace it once more.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PACK_KINDS, type PackKind } from "./pack-claims.ts";
import { hashDir, kindDir, mirror, nirvanaHome, packsDir, ROOT_ONLY_EXCLUDES, RUNSTATE_EXCLUDES } from "./pack-overlay.ts";

export interface PackChanges {
  at: string;
  from: string | null;
  to: string | null;
  /** Each as `<kind>/<slug>`. */
  added: string[];
  updated: string[];
  removed: string[];
  /** What the user had changed and the update replaced, with where the user's copy is. */
  replaced: Array<{ component: string; copy: string }>;
  /** What the pack has newer and the user keeps as it is. */
  kept: string[];
  /** What the pack says of itself since the last update, by language. */
  notes?: Record<string, string>;
}

const parse = (file: string): Record<string, unknown> => { try { return JSON.parse(readFileSync(file, "utf8")) ?? {}; } catch { return {}; } };

const keptFile = (): string => join(nirvanaHome(), ".nirvana", "pack-kept.json");
/** The components no pack writes over, as `<kind>/<slug>`. */
export function keptComponents(): Set<string> { return new Set(Object.keys(parse(keptFile()))); }
export function setKept(component: string, kept: boolean): void {
  const all = parse(keptFile());
  if (kept) all[component] = new Date().toISOString(); else delete all[component];
  mkdirSync(dirname(keptFile()), { recursive: true });
  writeFileSync(keptFile(), JSON.stringify(all, null, 2) + "\n");
}

/** `<kind>/<slug>` as its two parts, or null when it is not one: the slug becomes a folder name. */
export function componentOf(value: string): { kind: PackKind; slug: string } | null {
  const [kind, slug, ...more] = value.split("/");
  if (more.length || !PACK_KINDS.includes(kind as PackKind) || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(slug ?? "")) return null;
  return { kind: kind as PackKind, slug };
}

export function lastUpdate(pack: string): PackChanges | null {
  const last = parse(join(packsDir(), `${pack}.json`)).last_update as PackChanges | undefined;
  return last && typeof last.at === "string" ? last : null;
}

export type Restored = { ok: true; component: string } | { ok: false; error: string };

/** Puts back the copy the user had of `component`, and keeps it from the packs' next updates. */
export function restoreComponent(pack: string, component: string): Restored {
  const part = componentOf(component);
  const copy = lastUpdate(pack)?.replaced.find((r) => r.component === component)?.copy;
  if (!part || !copy) return { ok: false, error: `the last update of '${pack}' replaced nothing of yours called '${component}'` };
  if (!existsSync(copy)) return { ok: false, error: `the copy of '${component}' is no longer at ${copy}` };
  mirror(copy, join(kindDir(part.kind), part.slug), RUNSTATE_EXCLUDES[part.kind] ?? [], ROOT_ONLY_EXCLUDES.has(part.kind));
  setKept(component, true);
  return { ok: true, component };
}

/** The user wants the pack's copy again: the next overlay writes it, whatever the record says is installed. */
export function takeFromPack(pack: string, component: string): Restored {
  const part = componentOf(component);
  const file = join(packsDir(), `${pack}.json`);
  const record = parse(file) as Record<string, Record<string, string>>;
  if (!part || !(part.slug in (record[part.kind] ?? {}))) return { ok: false, error: `'${pack}' brings no '${component}'` };
  record[part.kind][part.slug] = "";
  writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
  setKept(component, false);
  return { ok: true, component };
}

/** Whether the user's copy still differs from what is installed: a restored one does not. */
export function stillReplaced(entry: { component: string; copy: string }): boolean {
  const part = componentOf(entry.component);
  if (!part || !existsSync(entry.copy)) return false;
  const ex = RUNSTATE_EXCLUDES[part.kind] ?? [];
  return hashDir(entry.copy, ex) !== hashDir(join(kindDir(part.kind), part.slug), ex);
}

const letters = (s: string): string => s.normalize("NFD").toLowerCase().replace(/[^a-z0-9]/g, "");

/**
 * What the pack's changelog says since `since` (an ISO date), by language: the sections (`## YYYY-MM-DD…`)
 * of that day on that name this pack. `CHANGELOG.md` is the Portuguese one; `CHANGELOG.<lang>.md` the others.
 */
export function packNotes(content: string, pack: string, since: string): Record<string, string> {
  const notes: Record<string, string> = {};
  for (const dir of [content, dirname(content)]) {
    let files: string[] = [];
    try { files = readdirSync(dir).filter((f) => /^CHANGELOG(\.[A-Za-z-]+)?\.md$/.test(f)); } catch { continue; }
    for (const file of files) {
      const lang = file.slice("CHANGELOG".length, -".md".length).slice(1) || "pt-BR";
      const sections = readFileSync(join(dir, file), "utf8").split(/^(?=## )/m).filter((s) => {
        const day = s.match(/^## (\d{4}-\d{2}-\d{2})/)?.[1];
        return day && day >= since.slice(0, 10) && letters(s).includes(letters(pack));
      });
      if (sections.length) notes[lang] ??= sections.map((s) => s.trim()).join("\n\n");
    }
  }
  return notes;
}

/** `lists` as the record of this update, or null when it changed nothing. */
export function changesOf(lists: Omit<PackChanges, "at" | "notes">, notes: Record<string, string>): PackChanges | null {
  if (lists.from === lists.to && !lists.added.length && !lists.updated.length && !lists.removed.length && !lists.replaced.length) return null;
  return { at: new Date().toISOString(), ...lists, ...(Object.keys(notes).length ? { notes } : {}) };
}


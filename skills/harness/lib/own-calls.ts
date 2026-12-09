// own-calls.ts — the choices a run made that its brief did not.
//
// A worker that meets an open question decides with a professional default and
// writes it down (host-agent-driver.ts AUTONOMOUS_DIRECTIVE: an assumptions
// section in the deliverable's language). The brief proxy marks the decisions
// it took for the absent client with "(assumed)" (brief-proxy.ts), and the
// squad forge lists the facts it had to supply as premises. Each of these used
// to stay inside the file that held it. This module gathers them into one list,
// `own_calls[]` in `_STATUS.json`, one item per choice with the file and line
// it lives on, so the person reads them in one place and keeps or changes each.
// Changing one is an ordinary revision (`nrv revise`, the MCP `revise` tool).
//
// Pure reads, bounded: never throws, never writes.

import * as fs from "node:fs";
import * as path from "node:path";

export interface OwnCall {
  text: string;
  /** Absolute path of the file the choice is written in; "brief" for a choice
   *  of a brief that has no file on disk holding that line. */
  file: string;
  /** 1-based line of the choice in that file. */
  line: number;
}

/** At most this many items reach `_STATUS.json`. */
export const OWN_CALLS_MAX = 200;
/** Files above this are not read for own calls. */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const ITEM_MAX_CHARS = 400;

/** Word stems of an assumptions heading, accents folded and lowercased, in the
 *  languages the engine meets. The judge is told not to punish such a section
 *  "in any language" (judge.ts SEVERITY_LINES); this is the same section, read
 *  by code. Hypothesis words are left out on purpose: a research report's
 *  "Hypotheses" section is its subject, not a choice made for the person. */
export const ASSUMPTION_HEADING_STEMS: readonly string[] = [
  "assum",                 // assumptions, assumed (en); assumidas (pt)
  "premis",                // premises (en), premisas (es)
  "premiss",               // premissas (pt), prémisses (fr)
  "pressupost",            // pressupostos (pt)
  "presupuest",            // presupuestos (es)
  "presuppost",            // presupposti (it)
  "suposic",               // suposições (pt), suposiciones (es)
  "supuest",               // supuestos (es)
  "postulat",              // postulats (fr), postulate (de)
  "annahme",               // Annahmen (de)
  "aanname",               // aannames (nl)
  "assunzion",             // assunzioni (it)
  "zalozeni",              // założenia (pl)
  "допущ", "предполож",    // ru
  "前提", "假设", "假定", "仮定", "가정",
];

const fold = (s: string): string => s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\u0142/g, "l");

/** True when a heading's text names an assumptions section. */
export function isAssumptionHeading(title: string): boolean {
  const words = fold(title).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return ASSUMPTION_HEADING_STEMS.some((stem) => (/^[a-z]/.test(stem) ? words.some((w) => w.startsWith(stem)) : fold(title).includes(stem)));
}

const clean = (s: string): string => {
  const t = s.replace(/<[^>]+>/g, " ").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim();
  return t.length > ITEM_MAX_CHARS ? `${t.slice(0, ITEM_MAX_CHARS - 1)}…` : t;
};

type Line =
  | { kind: "heading"; level: number; title: string }
  | { kind: "item"; text: string }
  | { kind: "text"; text: string }
  | { kind: "blank" };

/** One line of markdown or HTML, classified. HTML is read line by line, so a
 *  page written one element per line keeps its line numbers. */
function classify(raw: string): Line {
  const line = raw.trim();
  if (!line) return { kind: "blank" };
  let m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
  if (m) return { kind: "heading", level: m[1].length, title: m[2] };
  m = /<h([1-6])[^>]*>(.*?)<\/h\1>/i.exec(line);
  if (m) return { kind: "heading", level: Number(m[1]), title: clean(m[2]) };
  // A line in bold alone ("**Assumptions:**") is a heading below every # level.
  m = /^(?:\*\*|__)([^*_]+?)(?:\*\*|__):?$/.exec(line);
  if (m) return { kind: "heading", level: 7, title: m[1] };
  m = /^(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line);
  if (m) return { kind: "item", text: m[1] };
  m = /<li[^>]*>(.*?)(?:<\/li>|$)/i.exec(line);
  if (m) return { kind: "item", text: m[1] };
  // A table's separator row carries nothing; its other rows are read as text.
  if (/^\|?[\s:|-]+\|?$/.test(line) && line.includes("-")) return { kind: "blank" };
  return { kind: "text", text: line.replace(/^\||\|$/g, "").replace(/\s*\|\s*/g, " | ") };
}

/** The items of every assumptions section in a markdown or HTML text: its list
 *  items, or, in a section with no list, each line of text. */
export function ownCallsInText(text: string, file: string): OwnCall[] {
  const out: OwnCall[] = [];
  const lines = text.split(/\r?\n/);
  let fence = false;
  let section: { level: number; items: OwnCall[]; texts: OwnCall[] } | null = null;
  const close = () => {
    if (section) out.push(...(section.items.length ? section.items : section.texts));
    section = null;
  };
  lines.forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) { fence = !fence; return; }
    if (fence) return;
    const l = classify(raw);
    if (l.kind === "heading") {
      if (section && l.level > section.level) return; // a sub-heading stays inside the section
      close();
      if (isAssumptionHeading(l.title)) section = { level: l.level, items: [], texts: [] };
      return;
    }
    if (!section || l.kind === "blank") return;
    const t = clean(l.text);
    if (!t) return;
    (l.kind === "item" ? section.items : section.texts).push({ text: t, file, line: i + 1 });
  });
  close();
  return out;
}

/** The brief's decisions taken for the absent client: lines that end in
 *  "(assumed)" (brief-proxy.ts asks for exactly that marker). */
export function assumedDecisionsInText(text: string, file: string): OwnCall[] {
  const out: OwnCall[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const m = /^\s*(?:[-*+]|\d+[.)])?\s*(.*?)\s*\(assumed\)[\s.;,]*$/i.exec(raw);
    if (m && clean(m[1])) out.push({ text: clean(m[1]), file, line: i + 1 });
  });
  return out;
}

/** The premises a JSON file lists at its root (`premises: [...]`, as the squad
 *  forge's classification.json does), each with the line it is written on. */
export function premisesInJson(text: string, file: string): OwnCall[] {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { return []; }
  const list = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>).premises : null;
  if (!Array.isArray(list)) return [];
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, lines.findIndex((l) => /"premises"\s*:/.test(l)));
  return list.flatMap((p) => {
    const value = typeof p === "string" ? p : p && typeof p === "object" ? Object.values(p as Record<string, unknown>).filter((v) => typeof v === "string").join(": ") : "";
    const t = clean(value);
    if (!t) return [];
    const needle = typeof p === "string" ? JSON.stringify(p).slice(1, -1) : String(Object.values(p as Record<string, unknown>).find((v) => typeof v === "string") ?? "");
    const at = lines.findIndex((l, i) => i >= start && needle && l.includes(needle));
    return [{ text: t, file, line: (at >= 0 ? at : start) + 1 }];
  });
}

const HEADING_EXTS = new Set([".md", ".markdown", ".txt", ".html", ".htm"]);

function readSmall(file: string): string | null {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, "utf8");
  } catch { return null; }
}

/** Every own call of a run: the brief's decisions marked "(assumed)" and its
 *  assumptions section, then each delivered file's assumptions sections and
 *  premises, in that order, at most OWN_CALLS_MAX. A brief choice is located in
 *  `briefFile` (the brief on disk) when that file holds its line; otherwise its
 *  file is "brief" and its line is the line of the brief text. */
export function collectOwnCalls(o: { files: readonly string[]; brief?: string; briefFile?: string | null }): OwnCall[] {
  const out: OwnCall[] = [];
  const brief = o.brief ?? "";
  if (brief.trim()) {
    const onDisk = o.briefFile ? readSmall(path.resolve(o.briefFile)) : null;
    const diskLines = onDisk ? onDisk.split(/\r?\n/) : [];
    const briefLines = brief.split(/\r?\n/);
    for (const c of [...assumedDecisionsInText(brief, "brief"), ...ownCallsInText(brief, "brief")]) {
      const raw = briefLines[c.line - 1]?.trim() ?? "";
      const at = raw ? diskLines.findIndex((l) => l.trim() === raw) : -1;
      out.push(at >= 0 ? { ...c, file: path.resolve(o.briefFile!), line: at + 1 } : c);
    }
  }
  for (const f of [...new Set(o.files.map((x) => path.resolve(x)))].sort()) {
    if (out.length >= OWN_CALLS_MAX) break;
    const ext = path.extname(f).toLowerCase();
    if (!HEADING_EXTS.has(ext) && ext !== ".json") continue;
    const text = readSmall(f);
    if (text === null) continue;
    out.push(...(ext === ".json" ? premisesInJson(text, f) : ownCallsInText(text, f)));
  }
  // A brief's "(assumed)" line inside its own assumptions section is one choice, not two.
  const seen = new Set<string>();
  return out.filter((c) => { const k = `${c.file}\u0000${c.line}`; if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, OWN_CALLS_MAX);
}

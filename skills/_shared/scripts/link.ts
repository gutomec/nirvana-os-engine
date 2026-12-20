#!/usr/bin/env bun
// link.ts — `nrv link`: a project that keeps to its own library uses items of the computer's, by links.
//
//   nrv link                                              what this project uses that way
//   nrv link <squad|business|mind-clone> <slug>... [--alone] [--json]
//   nrv link <kind>:<slug>...                             the same, with kinds mixed
//   nrv link <folder>... [--outside]                      the squad, business or mind-clone a folder holds
//   nrv link <kind> <slug>... --remove [--json]           takes the links out
//   nrv link --list --json                                every item of the computer's library, and how it stands here
//
// There is one copy of each item, the one in the computer's library, so what
// changes there changes in every project that links it. A link is a symbolic
// link, or a junction on Windows, which needs no administrator. A business
// brings the mind-clones its seats work with and the squads it names, since a
// project that sees only its own library would not find them; --alone leaves
// them out. Nothing is ever written over, and --remove only takes out links:
// an item that is the project's own stays.
//
// A folder is named by its path: absolute, or starting with ./, ../ or ~. One of
// the computer's library is linked as its name would be. One kept anywhere else
// becomes part of the library the project writes to (its own, or the computer's
// when that is the one it sees), and what it holds runs with the person's
// permissions, so it needs their word: --outside.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { EXIT, paths } from "../lib/bun-helpers.ts";
import { dirLink } from "../lib/deps-home.ts";
import { creationRefusal } from "../lib/dispatch-depth.ts";
import { readCloneBindings, slugOf } from "../lib/entity-graph.ts";
import { entryFolder, entryFolders, isLink } from "../lib/library-links.js";
import { resolveScope, writeDir, type ResolvedScope } from "../lib/scope.ts";
import { preflightReindex } from "../../harness/lib/preflight-index.ts";

const USAGE = [
  "usage: nrv link <squad|business|mind-clone> <slug>... [--alone] [--json]",
  "       nrv link <kind>:<slug>... [--alone] [--json]",
  "       nrv link <folder>... [--outside] [--alone] [--json]",
  "       nrv link <kind> <slug>... --remove [--json]",
  "       nrv link [--list] [--json]",
  "",
  "Uses items of the computer's library in a project that sees only its own, by links: one copy, so updates reach the project.",
  "A business brings the mind-clones and the squads it works with; --alone leaves them out.",
  "A folder is a path: absolute, or starting with ./, ../ or ~. One kept outside the computer's library is linked only with --outside, in any project.",
].join("\n");

type Kind = "squad" | "business" | "mind-clone";
type Ref = { kind: Kind; slug: string };
type State = "available" | "linked" | "own" | "broken";
type Entry = Ref & { dir: string | null; state: State; outside?: true; uses?: Ref[] };

const KINDS: Record<Kind, { folder: "squads" | "businesses" | "mind-clones"; root: string; manifests: string[] }> = {
  squad: { folder: "squads", root: paths.SQUADS_DIR, manifests: ["squad.yaml"] },
  business: { folder: "businesses", root: paths.BUSINESSES_DIR, manifests: ["business.yaml"] },
  "mind-clone": { folder: "mind-clones", root: paths.DNA_LIBRARY, manifests: ["MANIFEST.yaml", "manifest.yaml"] },
};
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const FLAGS = new Set(["alone", "remove", "list", "outside", "json", "help"]);

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2)));
const words = argv.filter((a) => !a.startsWith("--"));
const json = flags.has("json");
/** Folders another program names for the person: a path is free text, and on Windows `nrv` starts through a shell that would read it as part of the command. */
const named: string[] = (() => {
  try { const list = JSON.parse(process.env.NIRVANA_LINK_FOLDERS ?? "[]"); return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string" && path.isAbsolute(x)) : []; } catch { return []; }
})();

function fail(line: string, code: number = EXIT.INVALID_ARGS): never {
  if (json) console.log(JSON.stringify({ ok: false, error: line }));
  else console.error(line);
  process.exit(code);
}

if (flags.has("help") || words.includes("-h")) { console.log(USAGE); process.exit(EXIT.OK); }
const unknown = [...flags].find((f) => !FLAGS.has(f));
if (unknown) fail(`link: there is no --${unknown}\n${USAGE}`);

const isKind = (word: string): word is Kind => Object.hasOwn(KINDS, word);

/** Whether a word is a folder's path: never a name, so a name with a slash in it stays a mistake. */
const isPath = (word: string) => path.isAbsolute(word) || /^(~|\.{1,2})([\\/]|$)/.test(word);

/** What was asked for: `<kind> <slug>...`, `<kind>:<slug>...`, folders, or all of them. */
function asked(): { refs: Ref[]; folders: string[] } {
  const out: Ref[] = [];
  const folders: string[] = [...named];
  let kind: Kind | null = null;
  for (const word of words) {
    if (kind === null && isPath(word)) { folders.push(word); continue; }
    const at = word.indexOf(":");
    const named = at > 0 ? word.slice(0, at) : null;
    if (named === null && kind === null) {
      if (!isKind(word)) fail(`link: say the kind first: squad, business or mind-clone\n${USAGE}`);
      kind = word;
      continue;
    }
    const of = named ?? kind!;
    const slug = named === null ? word : word.slice(at + 1);
    if (!isKind(of)) fail(`link: "${of}" is not a kind: squad, business or mind-clone`);
    if (!SLUG_RE.test(slug)) fail(`link: "${slug}" is not the name of a ${of}`);
    out.push({ kind: of, slug });
  }
  if (kind && !out.length) fail(`link: which ${kind}?\n${USAGE}`);
  return { refs: out, folders };
}

/** Why a folder cannot be linked: the code is for a program, which says it in the person's language. */
type Trouble = { code: "not-a-folder" | "no-item" | "bad-name"; why: string };

/** The squad, the business or the mind-clone a folder holds, by its manifest; or why it holds none. */
function itemIn(word: string): { ref: Ref; dir: string } | Trouble {
  const at = path.resolve(word.replace(/^~(?=$|[\\/])/, os.homedir()));
  const dir = entryFolder(at)?.dir;
  if (!dir) return { code: "not-a-folder", why: "it is not a folder" };
  const holds = (name: string) => fs.existsSync(path.join(dir, name));
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const manifest = KINDS[kind].manifests.find(holds);
    // Other tools write a manifest.yaml too: a mind-clone's comes with its AGENT.md.
    if (!manifest || (kind === "mind-clone" && !holds("AGENT.md") && !holds(path.join("agent", "AGENT.md")))) continue;
    if (SLUG_RE.test(path.basename(at))) return { ref: { kind, slug: path.basename(at) }, dir };
    // A folder named with spaces or accents: the item's own name, which every manifest has.
    try {
      const data = Bun.YAML.parse(fs.readFileSync(path.join(dir, manifest), "utf8")) as Record<string, any> | null;
      const name = kind === "mind-clone" ? data?.manifest?.name ?? data?.name : data?.name;
      if (typeof name === "string" && SLUG_RE.test(name)) return { ref: { kind, slug: name }, dir };
    } catch { /* a manifest that does not parse is what `nrv validate` reports */ }
    return { code: "bad-name", why: "its name has a space, an accent or a symbol: rename the folder with letters, numbers and dashes" };
  }
  return { code: "no-item", why: "it holds no squad.yaml, no business.yaml and no mind-clone" };
}

/** The items of the computer's library: each folder with its manifest, a mind-clone also one category down. */
function libraryItems(kind: Kind): Map<string, string> {
  const { root, manifests } = KINDS[kind];
  const holds = (dir: string) => manifests.some((m) => fs.existsSync(path.join(dir, m)));
  const items = new Map<string, string>();
  const categories: string[] = [];
  for (const { name, dir } of entryFolders(root)) {
    if (holds(dir)) items.set(name, path.join(root, name));
    else if (kind === "mind-clone") categories.push(path.join(root, name));
  }
  for (const category of categories) {
    for (const { name, dir } of entryFolders(category)) if (holds(dir) && !items.has(name)) items.set(name, path.join(category, name));
  }
  return items;
}

const listOf = (value: unknown): string[] => (Array.isArray(value) ? value.filter((x): x is string => typeof x === "string") : []);

/** What each business works with that the library has: the mind-clones of its seats and the squads it names. */
function businessUses(library: Record<Kind, Map<string, string>>, outside?: { slug: string; dir: string }): Map<string, Ref[]> {
  const uses = new Map<string, Map<string, Ref>>();
  const add = (business: string, ref: Ref) => {
    if (!library[ref.kind].has(ref.slug)) return;
    if (!uses.has(business)) uses.set(business, new Map());
    uses.get(business)!.set(`${ref.kind}:${ref.slug}`, ref);
  };
  for (const [business, dir] of outside ? [[outside.slug, outside.dir] as const] : library.business) {
    try {
      const manifest = Bun.YAML.parse(fs.readFileSync(path.join(dir, "business.yaml"), "utf8")) as Record<string, unknown> | null;
      for (const squad of [...listOf(manifest?.squads_preferred), ...listOf(manifest?.squads_authorized)]) add(business, { kind: "squad", slug: slugOf(squad) });
    } catch { /* a manifest that does not parse is what `nrv validate` reports */ }
  }
  const roots = outside ? { businessesDir: path.dirname(outside.dir), business: path.basename(outside.dir) } : { businessesDir: KINDS.business.root };
  for (const { business, clone } of readCloneBindings({ ...roots, clonesDir: KINDS["mind-clone"].root }).bindings) {
    add(outside ? outside.slug : business, { kind: "mind-clone", slug: clone });
  }
  return new Map([...uses].map(([business, refs]) => [business, [...refs.values()]]));
}

const refused = creationRefusal("link to the computer's library");
if (refused && (words.length || named.length)) fail(refused, EXIT.FAILURES);

let scope!: ResolvedScope;
try { scope = resolveScope(); } catch (e) { fail(`link: ${(e as Error).message}`); }
const { refs, folders } = asked();
/** A project that sees only its own library: the one a link to the computer's is for. */
const isolated = scope.mode === "project";
// A folder, and a link to take out, are for any project; a name of the library's is for one that does not see it.
if (!folders.length || refs.length) {
  if (!scope.projectRoot) fail("link: this folder is not a Nirvana project; run it in one, or make one with `nrv init .`");
  if (!isolated && !(refs.length && flags.has("remove"))) fail(`link: this project sees the computer's library already (scope: ${scope.mode}), so there is nothing to link. A link is for a project that sees only its own library: \`nrv init . --scope=project\`.`);
}

const projectDirs: Record<Kind, string[]> = { squad: scope.squadDirs, business: scope.businessDirs, "mind-clone": scope.mindCloneDirs };
const home = (kind: Kind) => writeDir(scope, KINDS[kind].folder);

/** Where the project has something by that name, a link that leads nowhere included. */
function placeOf({ kind, slug }: Ref): string | null {
  for (const dir of new Set([home(kind), ...projectDirs[kind]])) {
    const at = path.join(dir, slug);
    if (isLink(at) || fs.existsSync(at)) return at;
  }
  return null;
}

const sameFolder = (a: string, b: string) => fs.realpathSync(a) === fs.realpathSync(b);

/** How the project stands with an item; `elsewhere` is the folder of a link that leads to something other than the source. */
function stateOf(ref: Ref, source: string | undefined): { state: State; elsewhere?: string } {
  const at = placeOf(ref);
  if (!at) return { state: "available" };
  // A folder of the project's own, named by its path: it is here already.
  if (!isLink(at)) return { state: source && entryFolder(at) && sameFolder(source, at) ? "linked" : "own" };
  const here = entryFolder(at);
  if (!here) return { state: "broken" };
  // Both by their real path: the library itself may be reached through a link.
  return source && sameFolder(source, here.dir) ? { state: "linked" } : { state: "own", elsewhere: here.dir };
}

const library = Object.fromEntries((Object.keys(KINDS) as Kind[]).map((kind) => [kind, libraryItems(kind)])) as Record<Kind, Map<string, string>>;

if (!refs.length && !folders.length) {
  if (flags.has("remove")) fail(`link: say which links to take out\n${USAGE}`);
  const uses = businessUses(library);
  const entries: Entry[] = [];
  for (const kind of Object.keys(KINDS) as Kind[]) {
    for (const [slug, dir] of library[kind]) {
      const brings = kind === "business" ? uses.get(slug) : undefined;
      const { state, elsewhere } = stateOf({ kind, slug }, dir);
      entries.push({ kind, slug, ...(elsewhere ? { dir: elsewhere, state: "linked", outside: true } : { dir, state }), ...(brings ? { uses: brings } : {}) });
    }
    // Links the library's own list does not have: to a folder kept elsewhere, and to an item that left.
    for (const dir of projectDirs[kind]) {
      for (const slug of fs.readdirSync(dir)) {
        const at = path.join(dir, slug);
        if (library[kind].has(slug) || !isLink(at)) continue;
        const here = entryFolder(at);
        if (!here) entries.push({ kind, slug, dir: null, state: "broken" });
        else if (KINDS[kind].manifests.some((m) => fs.existsSync(path.join(here.dir, m)))) entries.push({ kind, slug, dir: here.dir, state: "linked", outside: true });
      }
    }
  }
  if (json) {
    console.log(JSON.stringify({ ok: true, project: scope.projectRoot, entries }));
  } else {
    const here = entries.filter((e) => e.state === "linked" || e.state === "broken");
    console.log(here.length ? `This project uses ${here.length} item(s) by links:` : "This project uses nothing of the computer's library.");
    for (const e of here) console.log(`  ${e.kind} ${e.slug}${e.state === "broken" ? " (no longer in the library)" : e.outside ? ` (kept outside the library, in ${e.dir})` : ""}`);
    console.log(`The library has ${entries.filter((e) => e.state === "available").length} more. Link one with: nrv link <squad|business|mind-clone> <slug>`);
  }
  process.exit(EXIT.OK);
}

type Done = Ref & { path: string; used_by?: string; outside?: true };
const changed: Done[] = [];
const already: Ref[] = [];
const left: Array<{ why: string; code?: string } & (Ref | { folder: string })> = [];
/** Folders kept outside the library, which wait for --outside. */
const waiting: Array<Ref & { dir: string }> = [];

if (flags.has("remove")) {
  for (const folder of folders) left.push({ folder, why: "a link is taken out by its name: nrv link squad <slug> --remove" });
  for (const ref of refs) {
    const at = placeOf(ref);
    if (!at) { already.push(ref); continue; }
    if (!isLink(at)) { left.push({ ...ref, why: `it is ${isolated ? "this project's" : "the library's"} own, not a link, so it stays` }); continue; }
    try {
      fs.unlinkSync(at); // the link alone: never recursive, so the folder it leads to cannot be reached
      changed.push({ ...ref, path: at });
    } catch (e) { left.push({ ...ref, why: (e as Error).message }); }
  }
} else {
  type Wanted = Ref & { used_by?: string; source?: string; outside?: true };
  const wanted = new Map<string, Wanted>();
  const want = (item: Wanted) => { const key = `${item.kind}:${item.slug}`; if (!wanted.has(key)) wanted.set(key, item); };
  for (const ref of refs) want({ ...ref, source: library[ref.kind].get(ref.slug) });
  for (const folder of folders) {
    const found = itemIn(folder);
    if ("why" in found) { left.push({ folder, ...found }); continue; }
    const { kind } = found.ref;
    const known = [...library[kind]].find(([, dir]) => sameFolder(dir, found.dir));
    if (known && !isolated) already.push({ kind, slug: known[0] });
    else if (known) want({ kind, slug: known[0], source: known[1] });
    else want({ ...found.ref, source: found.dir, outside: true });
  }
  if (!flags.has("alone") && isolated) {
    const businesses = [...wanted.values()].filter((item) => item.kind === "business");
    const uses = businesses.some((item) => !item.outside) ? businessUses(library) : new Map<string, Ref[]>();
    for (const { slug, source, outside } of businesses) {
      const used = outside ? businessUses(library, { slug, dir: source! }).get(slug) : uses.get(slug);
      for (const ref of used ?? []) want({ ...ref, source: library[ref.kind].get(ref.slug), used_by: slug });
    }
  }
  for (const { used_by, source, outside, ...ref } of wanted.values()) {
    const { state } = stateOf(ref, source);
    if (state === "linked") { already.push(ref); continue; }
    // What a business brings and the project has already is the project's choice.
    if (state === "own") { if (used_by) already.push(ref); else left.push({ ...ref, code: "taken", why: `${isolated ? "this project" : "the library"} has another ${ref.kind} by that name, and it stays as it is` }); continue; }
    if (!source) { left.push({ ...ref, why: `the computer's library has no ${ref.kind} by that name` }); continue; }
    if (outside && !flags.has("outside")) { waiting.push({ ...ref, dir: source }); continue; }
    if (used_by && waiting.some((item) => item.kind === "business" && item.slug === used_by)) continue;
    const at = path.join(home(ref.kind), ref.slug);
    try {
      fs.mkdirSync(path.dirname(at), { recursive: true });
      if (state === "broken") fs.unlinkSync(placeOf(ref)!);
      dirLink(source, at);
      changed.push({ ...ref, path: at, ...(used_by ? { used_by } : {}), ...(outside ? { outside } : {}) });
    } catch (e) { left.push({ ...ref, why: (e as Error).message }); }
  }
}
if (changed.length) preflightReindex();

const done = left.length === 0 && waiting.length === 0;
if (json) {
  console.log(JSON.stringify({ ok: done, project: scope.projectRoot, scope: scope.mode, [flags.has("remove") ? "removed" : "linked"]: changed, already, left, ...(waiting.length ? { outside: waiting } : {}) }));
} else {
  const did = flags.has("remove") ? "Taken out (the folder each one led to stays)" : `Linked in ${isolated || scope.mode === "merge" ? "this project" : "the computer's library"}`;
  if (changed.length) console.log(`${did}:\n${changed.map((c) => `  ${c.kind} ${c.slug}${c.used_by ? ` (${c.used_by} works with it)` : ""}`).join("\n")}`);
  if (already.length) console.log(`${flags.has("remove") ? "Not here" : "Here already"}: ${already.map((r) => `${r.kind} ${r.slug}`).join(", ")}`);
  for (const item of left) console.error(`link: ${"folder" in item ? item.folder : `${item.kind} ${item.slug}`}: ${item.why}`);
  for (const item of waiting) console.error(`link: ${item.kind} ${item.slug} is kept outside the computer's library, in ${item.dir}. What it holds runs with your permissions: if you trust it, run this again with --outside.`);
}
process.exit(done ? EXIT.OK : EXIT.FAILURES);

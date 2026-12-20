#!/usr/bin/env bun
// link.ts — `nrv link`: a project that keeps to its own library uses items of the computer's, by links.
//
//   nrv link                                              what this project uses that way
//   nrv link <squad|business|mind-clone> <slug>... [--alone] [--json]
//   nrv link <kind>:<slug>...                             the same, with kinds mixed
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
import * as fs from "node:fs";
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
  "       nrv link <kind> <slug>... --remove [--json]",
  "       nrv link [--list] [--json]",
  "",
  "Uses items of the computer's library in a project that sees only its own, by links: one copy, so updates reach the project.",
  "A business brings the mind-clones and the squads it works with; --alone leaves them out.",
].join("\n");

type Kind = "squad" | "business" | "mind-clone";
type Ref = { kind: Kind; slug: string };
type State = "available" | "linked" | "own" | "broken";
type Entry = Ref & { dir: string | null; state: State; uses?: Ref[] };

const KINDS: Record<Kind, { folder: "squads" | "businesses" | "mind-clones"; root: string; manifests: string[] }> = {
  squad: { folder: "squads", root: paths.SQUADS_DIR, manifests: ["squad.yaml"] },
  business: { folder: "businesses", root: paths.BUSINESSES_DIR, manifests: ["business.yaml"] },
  "mind-clone": { folder: "mind-clones", root: paths.DNA_LIBRARY, manifests: ["MANIFEST.yaml", "manifest.yaml"] },
};
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;
const FLAGS = new Set(["alone", "remove", "list", "json", "help"]);

const argv = process.argv.slice(2);
const flags = new Set(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2)));
const words = argv.filter((a) => !a.startsWith("--"));
const json = flags.has("json");

function fail(line: string, code: number = EXIT.INVALID_ARGS): never {
  if (json) console.log(JSON.stringify({ ok: false, error: line }));
  else console.error(line);
  process.exit(code);
}

if (flags.has("help") || words.includes("-h")) { console.log(USAGE); process.exit(EXIT.OK); }
const unknown = [...flags].find((f) => !FLAGS.has(f));
if (unknown) fail(`link: there is no --${unknown}\n${USAGE}`);

const isKind = (word: string): word is Kind => Object.hasOwn(KINDS, word);

/** What was asked for: `<kind> <slug>...`, `<kind>:<slug>...`, or both. */
function asked(): Ref[] {
  const out: Ref[] = [];
  let kind: Kind | null = null;
  for (const word of words) {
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
  return out;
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
function businessUses(library: Record<Kind, Map<string, string>>): Map<string, Ref[]> {
  const uses = new Map<string, Map<string, Ref>>();
  const add = (business: string, ref: Ref) => {
    if (!library[ref.kind].has(ref.slug)) return;
    if (!uses.has(business)) uses.set(business, new Map());
    uses.get(business)!.set(`${ref.kind}:${ref.slug}`, ref);
  };
  for (const [business, dir] of library.business) {
    try {
      const manifest = Bun.YAML.parse(fs.readFileSync(path.join(dir, "business.yaml"), "utf8")) as Record<string, unknown> | null;
      for (const squad of [...listOf(manifest?.squads_preferred), ...listOf(manifest?.squads_authorized)]) add(business, { kind: "squad", slug: slugOf(squad) });
    } catch { /* a manifest that does not parse is what `nrv validate` reports */ }
  }
  for (const { business, clone } of readCloneBindings({ businessesDir: KINDS.business.root, clonesDir: KINDS["mind-clone"].root }).bindings) {
    add(business, { kind: "mind-clone", slug: clone });
  }
  return new Map([...uses].map(([business, refs]) => [business, [...refs.values()]]));
}

const refused = creationRefusal("link to the computer's library");
if (refused && words.length) fail(refused, EXIT.FAILURES);

let scope!: ResolvedScope;
try { scope = resolveScope(); } catch (e) { fail(`link: ${(e as Error).message}`); }
if (!scope.projectRoot) fail("link: this folder is not a Nirvana project; run it in one, or make one with `nrv init .`");
if (scope.mode !== "project") fail(`link: this project sees the computer's library already (scope: ${scope.mode}), so there is nothing to link. A link is for a project that sees only its own: nrv init . --scope=project`);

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

function stateOf(ref: Ref, source: string | undefined): State {
  const at = placeOf(ref);
  if (!at) return "available";
  if (!isLink(at)) return "own";
  const here = entryFolder(at);
  if (!here) return "broken";
  // Both by their real path: the library itself may be reached through a link.
  return source && fs.realpathSync(source) === here.dir ? "linked" : "own";
}

const library = Object.fromEntries((Object.keys(KINDS) as Kind[]).map((kind) => [kind, libraryItems(kind)])) as Record<Kind, Map<string, string>>;
const refs = asked();

if (!refs.length) {
  if (flags.has("remove")) fail(`link: say which links to take out\n${USAGE}`);
  const uses = businessUses(library);
  const entries: Entry[] = [];
  for (const kind of Object.keys(KINDS) as Kind[]) {
    for (const [slug, dir] of library[kind]) {
      const brings = kind === "business" ? uses.get(slug) : undefined;
      entries.push({ kind, slug, dir, state: stateOf({ kind, slug }, dir), ...(brings ? { uses: brings } : {}) });
    }
    // A link whose item left the computer's library: nothing else shows it.
    for (const dir of projectDirs[kind]) {
      for (const slug of fs.readdirSync(dir)) {
        if (!library[kind].has(slug) && isLink(path.join(dir, slug)) && !entryFolder(path.join(dir, slug))) entries.push({ kind, slug, dir: null, state: "broken" });
      }
    }
  }
  if (json) {
    console.log(JSON.stringify({ ok: true, project: scope.projectRoot, entries }));
  } else {
    const here = entries.filter((e) => e.state === "linked" || e.state === "broken");
    console.log(here.length ? `This project uses ${here.length} item(s) of the computer's library, by links:` : "This project uses nothing of the computer's library.");
    for (const e of here) console.log(`  ${e.kind} ${e.slug}${e.state === "broken" ? " (no longer in the library)" : ""}`);
    console.log(`The library has ${entries.filter((e) => e.state === "available").length} more. Link one with: nrv link <squad|business|mind-clone> <slug>`);
  }
  process.exit(EXIT.OK);
}

type Done = Ref & { path: string; used_by?: string };
const changed: Done[] = [];
const already: Ref[] = [];
const left: Array<Ref & { why: string }> = [];

if (flags.has("remove")) {
  for (const ref of refs) {
    const at = placeOf(ref);
    if (!at) { already.push(ref); continue; }
    if (!isLink(at)) { left.push({ ...ref, why: "it is this project's own, not a link, so it stays" }); continue; }
    try {
      fs.unlinkSync(at); // the link alone: never recursive, so the library's folder cannot be reached
      changed.push({ ...ref, path: at });
    } catch (e) { left.push({ ...ref, why: (e as Error).message }); }
  }
} else {
  const uses = !flags.has("alone") && refs.some((r) => r.kind === "business") ? businessUses(library) : new Map<string, Ref[]>();
  const wanted = new Map<string, Ref & { used_by?: string }>(refs.map((ref) => [`${ref.kind}:${ref.slug}`, ref]));
  for (const ref of refs) {
    if (ref.kind !== "business") continue;
    for (const used of uses.get(ref.slug) ?? []) if (!wanted.has(`${used.kind}:${used.slug}`)) wanted.set(`${used.kind}:${used.slug}`, { ...used, used_by: ref.slug });
  }
  for (const { used_by, ...ref } of wanted.values()) {
    const source = library[ref.kind].get(ref.slug);
    const state = stateOf(ref, source);
    if (state === "linked") { already.push(ref); continue; }
    // What a business brings and the project has already is the project's choice.
    if (state === "own") { if (used_by) already.push(ref); else left.push({ ...ref, why: `this project has a ${ref.kind} of its own by that name, and it stays as it is` }); continue; }
    if (!source) { left.push({ ...ref, why: `the computer's library has no ${ref.kind} by that name` }); continue; }
    const at = path.join(home(ref.kind), ref.slug);
    try {
      fs.mkdirSync(path.dirname(at), { recursive: true });
      if (state === "broken") fs.unlinkSync(placeOf(ref)!);
      dirLink(source, at);
      changed.push({ ...ref, path: at, ...(used_by ? { used_by } : {}) });
    } catch (e) { left.push({ ...ref, why: (e as Error).message }); }
  }
}
if (changed.length) preflightReindex();

if (json) {
  console.log(JSON.stringify({ ok: left.length === 0, project: scope.projectRoot, [flags.has("remove") ? "removed" : "linked"]: changed, already, left }));
} else {
  const did = flags.has("remove") ? "Taken out of this project (the library keeps them)" : "Linked in this project";
  if (changed.length) console.log(`${did}:\n${changed.map((c) => `  ${c.kind} ${c.slug}${c.used_by ? ` (${c.used_by} works with it)` : ""}`).join("\n")}`);
  if (already.length) console.log(`${flags.has("remove") ? "Not here" : "Here already"}: ${already.map((r) => `${r.kind} ${r.slug}`).join(", ")}`);
  for (const item of left) console.error(`link: ${item.kind} ${item.slug}: ${item.why}`);
}
process.exit(left.length ? EXIT.FAILURES : EXIT.OK);

// chief.ts — a chief of staff as files, so a pack can carry one.
//
// A chief of staff is who the person talks the work through with in an app such
// as Nirvana Desktop: a name, who they are, how they write the brief, and a
// face. The app keeps the ones the person makes; the ones that come in a pack
// are installed here, beside the squads, businesses, mind-clones and
// blueprints, and the app reads them from this folder.
//
//   <NIRVANA_HOME or home>/chiefs-of-staff/<slug>/
//     chief.yaml     schema_version, slug, name, version, description
//     SOUL.md        who they are and how they talk
//     BRIEF.md       how they write the brief of the work (optional: the app's own way)
//     avatar.png     their face (optional)
//     README.md      for people (optional)
//
// It is text and a picture, and nothing else is accepted: installing one runs
// nothing and gives it no tool, no permission and no access. What an app tells
// its chiefs about tools and rules is the app's own and comes after this text.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { defaultDotenvFiles, knownSecrets, scanText } from "./secret-scan.ts";

export const CHIEF_SCHEMA = "nirvana.chief/v1";
export const CHIEF_FILE = "chief.yaml";
const FILES = new Set([CHIEF_FILE, "SOUL.md", "BRIEF.md", "avatar.png", "README.md"]);
const LITTER = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
/** What an app shows and sends whole: a name on one line, texts a person reads. */
const LIMITS = { name: 40, description: 200, soul: 20_000, brief: 8_000 };
const AVATAR_MAX_BYTES = 4 * 1024 * 1024;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export interface ChiefFiles { slug: string; name: string; version: string; description: string; soul: string; brief: string | null; avatar: boolean }
export interface ChiefReport { ok: boolean; errors: string[]; chief?: ChiefFiles }

export function chiefsDir(): string { return path.join(process.env.NIRVANA_HOME || os.homedir(), "chiefs-of-staff"); }

/** A text as the chief is given it: a Markdown comment line (`[//]: # (...)`) is not part of it. */
export function chiefText(raw: string): string {
  return raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n").filter((line) => !/^\[\/\/\]: # \(.*\)\s*$/.test(line)).join("\n").trim();
}

/** The gate: a valid manifest whose slug is its folder, only the files above, no link, no secret. Reads only. */
export function validateChief(dir: string): ChiefReport {
  const errors: string[] = [];
  const texts: Record<string, string> = {};
  let names: fs.Dirent[];
  try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { ok: false, errors: ["the folder cannot be read"] }; }
  for (const entry of names) {
    if (LITTER.has(entry.name)) continue;
    if (!entry.isFile() || !FILES.has(entry.name)) { errors.push(`${entry.name} is not part of a chief of staff: only ${[...FILES].join(", ")}`); continue; }
    if (entry.name === "avatar.png") {
      const bytes = fs.readFileSync(path.join(dir, entry.name));
      if (bytes.length > AVATAR_MAX_BYTES) errors.push(`avatar.png is over ${AVATAR_MAX_BYTES / 1024 / 1024} MB`);
      else if (!bytes.subarray(0, 8).equals(PNG)) errors.push("avatar.png is not a PNG");
    } else texts[entry.name] = fs.readFileSync(path.join(dir, entry.name), "utf8");
  }
  const known = knownSecrets({ dotenvFiles: defaultDotenvFiles({ cwd: process.cwd() }) });
  for (const [file, text] of Object.entries(texts)) {
    for (const f of scanText(text, known)) errors.push(f.kind === "known" ? `${file} carries the value of ${f.name}, a secret of this computer` : `${file} carries a ${f.label}`);
  }

  let manifest: Record<string, unknown> = {};
  try {
    const parsed: unknown = parseYaml(texts[CHIEF_FILE] ?? "");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) manifest = parsed as Record<string, unknown>;
  } catch (e) { errors.push(`${CHIEF_FILE} is not valid YAML: ${(e as Error).message.split("\n")[0]}`); }
  const word = (key: string) => (typeof manifest[key] === "string" || typeof manifest[key] === "number" ? String(manifest[key]).replace(/\s+/g, " ").trim() : "");
  const slug = word("slug"), name = word("name"), version = word("version"), description = word("description");
  if (word("schema_version") !== CHIEF_SCHEMA) errors.push(`${CHIEF_FILE}: schema_version must be ${CHIEF_SCHEMA}`);
  if (!SLUG_RE.test(slug)) errors.push(`${CHIEF_FILE}: slug must be lowercase letters, digits and hyphens`);
  else if (slug !== path.basename(path.resolve(dir))) errors.push(`${CHIEF_FILE}: slug '${slug}' is not the name of its folder`);
  if (!VERSION_RE.test(version)) errors.push(`${CHIEF_FILE}: version must be x.y.z`);
  for (const [field, value] of [["name", name], ["description", description]] as const) {
    if (!value) errors.push(`${CHIEF_FILE}: ${field} is missing`);
    else if (value.length > LIMITS[field]) errors.push(`${CHIEF_FILE}: ${field} has ${value.length} characters, ${LIMITS[field]} at most`);
  }
  const soul = chiefText(texts["SOUL.md"] ?? "");
  const brief = texts["BRIEF.md"] === undefined ? null : chiefText(texts["BRIEF.md"]);
  if (!soul) errors.push("SOUL.md is missing or empty: it says who they are and how they talk");
  if (soul.length > LIMITS.soul) errors.push(`SOUL.md has ${soul.length} characters, ${LIMITS.soul} at most`);
  if (brief !== null && brief.length > LIMITS.brief) errors.push(`BRIEF.md has ${brief.length} characters, ${LIMITS.brief} at most`);
  if (errors.length) return { ok: false, errors };
  return { ok: true, errors, chief: { slug, name, version, description, soul, brief: brief || null, avatar: names.some((e) => e.name === "avatar.png") } };
}

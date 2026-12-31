// secret-scan.ts — does this text carry a secret out of the machine?
//
// Two families of findings. `known`: the exact value of a secret this process
// can see (an environment variable whose name says credential, a line of a
// `.env` file it was told to protect whose name says credential or whose value
// is shaped like one) appears in the text; that is a leak with no ambiguity
// and the delivery is withheld. `pattern`: the text carries
// something shaped like a credential (a private-key block, a vendor token
// prefix, a dump of KEY=value lines) without a value we recognise; that is
// redacted and delivered with a reservation, because documentation and
// `.env.example` files look like this on purpose.
//
// Values are compared as strings the caller already holds; nothing here writes
// a secret to a log, and the findings name the VARIABLE, never the value.
import * as fs from "node:fs";
import { keysFile, readJson } from "./own-settings.js";

// AUTHOR and KEYWORDS are not credentials: an editorial project's BOOK_AUTHOR
// and a site's SEO_KEYWORDS hold what it publishes.
export const SECRET_NAME_RE = /(KEY(?!WORD)|TOKEN|SECRET|PASS(WORD|WD)?|CREDENTIAL|PRIVATE|SIGNING|AUTH(?!OR))/i;
const MIN_VALUE_LEN = 8;
const PLACEHOLDER_RE = /^(x+|\*+|\.{3,}|change[-_ ]?me|your[-_].*|<[^>]*>|\$\{[^}]*\}|TODO|null|none|true|false|\d{1,4})$/i;

export type Finding =
  | { kind: "known"; name: string; severity: "block" }
  | { kind: "private-key" | "token" | "env-dump"; label: string; severity: "redact" };

/** Names a project publishes on purpose, whatever they end in: a bundler ships
 *  the first four to every browser, and USE_* / NOT_USE_* are the engine's own
 *  runtime rules, which say which runtime runs a brief. */
const PUBLIC_NAME_RE = /^(?:NEXT_PUBLIC_|VITE_|PUBLIC_|EXPO_PUBLIC_|USE_|NOT_USE_)/i;

/** A credential by its name: the name says so, it is not a published one, and
 *  the value is long enough, not a placeholder, and not a web address with
 *  nothing secret in it (NEXTAUTH_URL holds the site's own public address). */
function secretByName(name: string, value: string): boolean {
  if (value.length < MIN_VALUE_LEN || !SECRET_NAME_RE.test(name) || PUBLIC_NAME_RE.test(name)) return false;
  const v = value.trim();
  if (PLACEHOLDER_RE.test(v)) return false;
  return !(/^https?:\/\/\S+$/i.test(v) && !credentialShaped(v));
}

/** Names in `env` that look like credentials and carry a real value. */
export function secretLikeEntries(env: Record<string, string | undefined>): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(env)) if (v && secretByName(k, v)) out.push([k, v]);
  return out;
}

/** KEY=value pairs of a dotenv file, quotes stripped; missing file → []. */
export function dotenvEntries(file: string): Array<[string, string]> {
  let text = "";
  try { text = fs.readFileSync(file, "utf8"); } catch { return []; }
  const out: Array<[string, string]> = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/^\s*export\s+/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    if (v.length >= MIN_VALUE_LEN && !PLACEHOLDER_RE.test(v)) out.push([m[1], v]);
  }
  return out;
}

/** Every key of keys.json (keys.ts), whoever it belongs to. */
function keptKeys(file: string): Array<[string, string]> {
  const { global, projects, decisions } = readJson(file) as Record<string, Record<string, unknown> | undefined>;
  return [global, decisions, ...Object.values(projects ?? {})]
    .flatMap((entries) => Object.entries(entries && typeof entries === "object" ? entries : {}))
    .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length >= MIN_VALUE_LEN);
}

/**
 * The secrets a scan must recognise: credential-like variables of `env`, and
 * the lines of the dotenv files named that are secrets by their name (the rule
 * the environment follows) or by their value (credentialShaped), unless the
 * name is a published one. Every line used to count: a project's `.env.local`
 * also holds what the business publishes (its trade name, its city, its domain
 * and website), and a report that named the company was withheld as a leak
 * (2026-12-15). Names only travel in findings.
 */
export function knownSecrets(opts: { env?: Record<string, string | undefined>; dotenvFiles?: string[] } = {}): Array<[string, string]> {
  const seen = new Map<string, string>();
  for (const [k, v] of secretLikeEntries(opts.env ?? process.env)) seen.set(v, k);
  for (const f of opts.dotenvFiles ?? []) {
    for (const [k, v] of f.endsWith(".json") ? keptKeys(f) : dotenvEntries(f)) {
      if (seen.has(v) || !(secretByName(k, v) || (!PUBLIC_NAME_RE.test(k) && credentialShaped(v)))) continue;
      seen.set(v, k);
    }
  }
  return [...seen].map(([v, k]) => [k, v]);
}

const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g;
const TOKEN_RES: Array<[string, RegExp]> = [
  ["anthropic", /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g],
  ["openai", /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}\b/g],
  ["github", /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{20,}\b/g],
  ["slack", /\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g],
  ["aws", /\bAKIA[0-9A-Z]{16}\b/g],
  ["google", /\bAIza[0-9A-Za-z_-]{30,}\b/g],
  ["nirvana", /\bnrv_[A-Za-z0-9_-]{20,}\b/g],
];
const ENV_LINE_RE = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]{2,})=(["']?)([^\s"']{8,})\2\s*$/;
/** A URL that carries a password: postgres://user:pass@host, redis://:pass@host. */
const URL_PASSWORD_RE = /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@\/]*:[^\s@\/]+@/i;
/** Runs of the characters keys are written in, once `-` and `_` are taken out. */
const KEY_RUN_RE = /[A-Za-z0-9+=]{20,}/g;

/** Shannon entropy of `s`, in bits per character. */
function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const n of counts.values()) bits -= (n / s.length) * Math.log2(n / s.length);
  return bits;
}

/** How often the next character changes class (lowercase, uppercase, digit,
 *  other), a capital followed by lowercase aside: that is a word opening, and
 *  a name written in CamelCase is made of them. */
function classChanges(s: string): number {
  const cls = (ch: string) => (/[a-z]/.test(ch) ? 0 : /[A-Z]/.test(ch) ? 1 : /\d/.test(ch) ? 2 : 3);
  let n = 0;
  for (let i = 1; i < s.length; i++) {
    const a = cls(s[i - 1]), b = cls(s[i]);
    if (a !== b && !(a === 1 && b === 0)) n++;
  }
  return n / (s.length - 1);
}

/**
 * A value nobody types: it holds a run of 20 or more letters and digits, both
 * present, that is hexadecimal with at least 3 bits of entropy per character
 * (a hash, a UUID, a hex key) or that changes class at a quarter or more of its
 * characters (a key drawn from letters and digits does at about 45%). Names,
 * slugs, CamelCase titles, paths and web addresses, even with a year or a
 * number in them, stay well below. Measured on 5,000 random keys of each
 * shape: 94% of 32 lowercase letters and digits count, 99% of 32 mixed-case
 * ones, all of 32 hex characters and of UUIDs; a base32 key (uppercase and
 * 2-7 only) is the weak case, at 74%.
 */
function looksRandom(value: string): boolean {
  for (const run of value.replace(/[-_]/g, "").match(KEY_RUN_RE) ?? []) {
    if (!/[A-Za-z]/.test(run) || !/\d/.test(run)) continue;
    if (/^[0-9a-f]+$/i.test(run) ? entropy(run) >= 3 : classChanges(run) >= 0.25) return true;
  }
  return false;
}

/** A credential by its value, whatever the variable is called: a vendor token,
 *  a private-key block, a URL that carries a password, or a random run. */
function credentialShaped(value: string): boolean {
  const matches = (re: RegExp) => { re.lastIndex = 0; const hit = re.test(value); re.lastIndex = 0; return hit; };
  return matches(PRIVATE_KEY_RE) || TOKEN_RES.some(([, re]) => matches(re)) || URL_PASSWORD_RE.test(value) || looksRandom(value);
}

/** Findings for `text`; `known` are [name, value] pairs. */
export function scanText(text: string, known: Array<[string, string]>): Finding[] {
  const findings: Finding[] = [];
  for (const [name, value] of known) {
    if (text.includes(value)) findings.push({ kind: "known", name, severity: "block" });
  }
  if (PRIVATE_KEY_RE.test(text)) findings.push({ kind: "private-key", label: "private key block", severity: "redact" });
  PRIVATE_KEY_RE.lastIndex = 0;
  for (const [label, re] of TOKEN_RES) {
    if (re.test(text)) findings.push({ kind: "token", label, severity: "redact" });
    re.lastIndex = 0;
  }
  const envLines = text.split(/\r?\n/).filter((l) => { const m = ENV_LINE_RE.exec(l); return m && SECRET_NAME_RE.test(m[1]) && !PLACEHOLDER_RE.test(m[3]); });
  if (envLines.length >= 2) findings.push({ kind: "env-dump", label: `${envLines.length} credential-shaped KEY=value lines`, severity: "redact" });
  return findings;
}

/** `text` with every finding masked; known values by name, patterns by kind. */
export function redactText(text: string, known: Array<[string, string]>): { text: string; redactions: number } {
  let out = text;
  let n = 0;
  for (const [name, value] of known) {
    if (!out.includes(value)) continue;
    out = out.split(value).join(`[redacted:${name}]`);
    n++;
  }
  out = out.replace(PRIVATE_KEY_RE, () => { n++; return "[redacted:private-key]"; });
  for (const [label, re] of TOKEN_RES) out = out.replace(re, () => { n++; return `[redacted:${label}-token]`; });
  out = out.split(/\r?\n/).map((l) => {
    const m = ENV_LINE_RE.exec(l);
    if (m && SECRET_NAME_RE.test(m[1]) && !PLACEHOLDER_RE.test(m[3])) { n++; return l.replace(m[3], "[redacted]"); }
    return l;
  }).join("\n");
  return { text: out, redactions: n };
}

/** The files whose values an agent working here could echo: the dotenv files of
 *  the project and of the person, and the keys kept with `nrv keys`. */
export function defaultDotenvFiles(opts: { cwd?: string; projectRoot?: string | null; home?: string } = {}): string[] {
  const home = opts.home ?? (process.env.HOME || "");
  const files = new Set<string>();
  for (const d of [opts.projectRoot, opts.cwd]) if (d) { files.add(`${d}/.env`); files.add(`${d}/.env.local`); }
  if (home) for (const f of [`${home}/.nirvana/.env`, `${home}/.claude/.env`, `${home}/.env`]) files.add(f);
  files.add(keysFile());
  return [...files];
}

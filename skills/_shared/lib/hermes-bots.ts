// hermes-bots.ts — Hermes Agent's Bots (Nous Research, Bot Mode) as a host for
// the library's roles, and as specialists the engine can call.
//
// A Bot is a Hermes profile: a folder under <hermes home>/profiles/<id> with
// its own SOUL.md, config, memory and skills. Bot Mode shows a profile in its
// roster when the profile's `profile.yaml` carries `ui_meta["hermes-bots"]`;
// the roster title and description live there. Everything is a file or a CLI
// command, so unlike OpenBot the engine can create the profile itself, with
// `hermes profile create`. It does that only when asked to (`--create`).
//
// What the engine owns: a marked section in a profile's SOUL.md, and the
// `hermes-bots` title and description of a profile it created. Nothing else in
// the profile, and it never deletes one.
//
// Read at Hermes v0.23.4: hermes_cli/profiles.py (profile.yaml, the id rule),
// tools/bot_mode_probe.py (the roster marker; bots/roster_probe.py since
// v0.23.6), agent/prompt_builder.py (SOUL.md is loaded whole up to at least
// 20 000 characters).
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { parseDocument } from "yaml";
import { doNotTrack } from "./child-env.ts";
import { nirvanaHome } from "./deps-home.ts";
import { migrateHermesAuditMatcher, publishHermesYaml } from "./hermes-config.ts";
import { resolveExecutable, whichSync } from "./host-agent-driver.ts";

/** Hermes's own rule for a profile id (hermes_constants.PROFILE_ID_RE). */
export const HERMES_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export interface HermesBot {
  /** The profile's folder name: what `hermes -p <id>` takes. */
  id: string;
  dir: string;
  /** The name Bot Mode shows, or the display name, or the id. */
  name: string;
  description: string;
  /** In Bot Mode's roster (`ui_meta["hermes-bots"]` present). */
  inRoster: boolean;
}

export type HermesCallState = "done" | "failed" | "timed-out" | "unreachable";

export interface HermesCallResult {
  state: HermesCallState;
  bot: { id: string; name: string } | null;
  answer: string | null;
  reason: string | null;
  /** Files that appeared in the folder the bot worked in. */
  files: string[];
  seconds: number;
  /** What the turn cost, from `--usage-file`, when the installed Hermes writes one. */
  usage: HermesUsage | null;
  /** For a turn stopped at its time limit: the command that continues it, when the installed Hermes can. */
  resume: string | null;
}

export interface HermesUsage { cost_usd: number | null; cost_status: string | null; model: string | null; session_id: string | null }

/** The root Hermes home, whichever profile the caller runs under. */
export function hermesRoot(): string {
  const named = process.env.NIRVANA_HERMES_HOME || process.env.HERMES_HOME;
  if (named) {
    const home = path.resolve(named);
    // A named profile's home is <root>/profiles/<id>.
    return path.basename(path.dirname(home)) === "profiles" ? path.dirname(path.dirname(home)) : home;
  }
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "hermes");
  }
  return path.join(os.homedir(), ".hermes");
}

/** The `hermes` command, or null when it is not installed. */
export function hermesBinary(): string | null {
  const named = process.env.NIRVANA_HERMES_BIN;
  if (named) return fs.existsSync(named) ? named : null;
  return whichSync("hermes");
}

/** True when this process was started by a Hermes agent's terminal tool. */
export function insideHermes(): boolean {
  return Object.keys(process.env).some((k) => k.startsWith("HERMES_SESSION_"));
}

/** The profile this process runs under, or null outside a named profile. */
export function hermesSelf(): string | null {
  const session = process.env.HERMES_SESSION_PROFILE?.trim();
  if (session && session !== "default") return session;
  const home = process.env.HERMES_HOME ? path.resolve(process.env.HERMES_HOME) : "";
  return home && path.basename(path.dirname(home)) === "profiles" ? path.basename(home) : null;
}

export function hermesProfileDir(id: string): string {
  return path.join(hermesRoot(), "profiles", id);
}

export function hermesSoulFile(dir: string): string {
  return path.join(dir, "SOUL.md");
}

/** The agent's own notes, which Hermes injects into every turn. `USER.md`,
 *  beside it, describes the person and is left alone. */
export function hermesMemoryFile(dir: string): string {
  return path.join(dir, "memories", "MEMORY.md");
}

function readMeta(dir: string): { name: string; description: string; inRoster: boolean } {
  let doc: any = {};
  try { doc = parseDocument(fs.readFileSync(path.join(dir, "profile.yaml"), "utf8")).toJS() ?? {}; } catch { /* no metadata yet */ }
  const ui = doc && typeof doc.ui_meta === "object" && doc.ui_meta ? doc.ui_meta : {};
  const bots = ui["hermes-bots"];
  const inRoster = Boolean(bots && typeof bots === "object" && !Array.isArray(bots));
  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return {
    name: (inRoster && text(bots.title)) || text(doc?.display_name),
    description: text(doc?.description) || (inRoster ? text(bots.description) : ""),
    inRoster,
  };
}

/** Every named profile of this Hermes install. The default profile is the
 *  person's own agent and is not listed. */
export function listHermesProfiles(): HermesBot[] {
  const root = path.join(hermesRoot(), "profiles");
  let names: string[] = [];
  try { names = fs.readdirSync(root).sort(); } catch { return []; }
  const out: HermesBot[] = [];
  for (const id of names) {
    if (id === "default" || !HERMES_PROFILE_ID_RE.test(id)) continue;
    const dir = path.join(root, id);
    try { if (!fs.statSync(dir).isDirectory()) continue; } catch { continue; }
    const meta = readMeta(dir);
    out.push({ id, dir, name: meta.name || id, description: meta.description, inRoster: meta.inRoster });
  }
  return out;
}

/** The Bots a caller can hand work to: in the roster, and not the caller. */
export function hermesBots(): HermesBot[] {
  const self = hermesSelf();
  return listHermesProfiles().filter((b) => b.inRoster && b.id !== self);
}

/** Put a profile in Bot Mode's roster with a title and a description. The
 *  rest of `profile.yaml`, the person's own roster settings included, is kept. */
export function markHermesBot(dir: string, meta: { title: string; description: string }): void {
  const file = path.join(dir, "profile.yaml");
  let raw = "";
  try { raw = fs.readFileSync(file, "utf8"); } catch { /* a profile with no metadata yet */ }
  const doc = parseDocument(raw);
  if (doc.errors.length) throw new Error(`${file} is not valid YAML: ${doc.errors[0].message}`);
  const description = meta.description.replace(/\s+/g, " ").trim();
  if (!doc.contents) doc.contents = doc.createNode({}) as any;
  doc.set("description", description);
  doc.set("description_auto", false);
  const bots = doc.getIn(["ui_meta", "hermes-bots"]) as any;
  const current = bots && typeof bots.toJSON === "function" ? bots.toJSON() : {};
  doc.setIn(["ui_meta", "hermes-bots", "title"], meta.title);
  doc.setIn(["ui_meta", "hermes-bots", "description"], description);
  if (typeof current?.created !== "number") doc.setIn(["ui_meta", "hermes-bots", "created"], Date.now());
  const next = doc.toString({ lineWidth: 0 });
  if (next !== raw) fs.writeFileSync(file, next, "utf8");
}

function hermesArgv(args: string[]): { command: string; args: string[]; shell: boolean } | null {
  const bin = hermesBinary();
  if (!bin) return null;
  const exe = resolveExecutable(process.env.NIRVANA_HERMES_BIN ? bin : "hermes");
  return { command: exe.command, args: exe.args(args), shell: exe.shell };
}

/** A child's environment with no profile of the caller's: `-p` picks it. */
function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (k === "HERMES_HOME" || k.startsWith("HERMES_SESSION_")) delete env[k];
  if (process.env.NIRVANA_HERMES_HOME) env.HERMES_HOME = process.env.NIRVANA_HERMES_HOME;
  return doNotTrack(env);
}

/** Whether `hermes profile create` gives a fresh profile the person's model and
 *  keys. It does where Bot Mode's own create exists (the `--no-credentials`
 *  opt-out is its sign); an older Hermes makes a fresh profile with no provider
 *  at all (seen on 0.20.5: "No LLM provider configured"). */
function freshProfileInheritsModel(): boolean {
  const call = hermesArgv(["profile", "create", "--help"]);
  if (!call) return false;
  const r = spawnSync(call.command, call.args, { shell: call.shell, windowsHide: true, encoding: "utf8", env: childEnv(), timeout: 60_000 });
  return /--no-credentials/.test(`${r.stdout ?? ""}${r.stderr ?? ""}`);
}

/** `hermes profile create <id>`, with no shell alias: a profile that works with
 *  the person's own model and keys. On a Hermes whose fresh profile has neither,
 *  it is made with `--clone`, and the copy of the person's SOUL.md is emptied so
 *  the new Bot does not start as a second copy of their agent. */
export function createHermesProfile(id: string, description: string): { ok: boolean; message: string; cloned: boolean } {
  if (!HERMES_PROFILE_ID_RE.test(id)) return { ok: false, message: `"${id}" is not a Hermes profile id`, cloned: false };
  const cloned = !freshProfileInheritsModel();
  const call = hermesArgv(["profile", "create", id, ...(cloned ? ["--clone"] : []), "--no-alias", "--description", description.replace(/\s+/g, " ").trim()]);
  if (!call) return { ok: false, message: "the hermes command is not installed", cloned };
  const r = spawnSync(call.command, call.args, { shell: call.shell, windowsHide: true, encoding: "utf8", env: childEnv(), timeout: 180_000 });
  if (r.error) return { ok: false, message: r.error.message, cloned };
  if (r.status !== 0) return { ok: false, message: (r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(-3).join(" ") || `hermes exited ${r.status}`, cloned };
  const dir = hermesProfileDir(id);
  if (!fs.existsSync(dir)) return { ok: false, message: "hermes answered but the profile folder is not there", cloned };
  if (cloned) {
    try { fs.writeFileSync(hermesSoulFile(dir), "", "utf8"); } catch { /* the copy stays */ }
    cleanClonedProfile(id, dir, { backup: false });
  }
  recordCleanProfile(dir);
  return { ok: true, message: "", cloned };
}

// ── A cloned profile's leftovers ─────────────────────────────────────
//
// `--clone` copies the person's config, `.env`, SOUL.md, skills and the curated
// MEMORY.md and USER.md. SOUL.md was always emptied; MEMORY.md was not, so a
// cloned Bot started every turn with its owner's private notes (seen on
// 2026-11-28 in a team profile: notes about books, a WhatsApp copilot and packs).
// The copied config also kept the audit hook matcher of before 0.18.2, which
// never fires on a file write. Both are repaired once per profile; the profile
// is then recorded as clean, so the memory the Bot builds for its role stays.

/** Where the engine records the profiles it repaired; `NIRVANA_HERMES_STATE` moves it (the test preload does). */
function cleanStateFile(): string {
  return process.env.NIRVANA_HERMES_STATE || path.join(nirvanaHome(), "state", "hermes-clean-profiles.json");
}

const profileKey = (dir: string): string => {
  const r = path.resolve(dir);
  return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
};

function readCleanProfiles(): Record<string, string> {
  try {
    const doc = JSON.parse(fs.readFileSync(cleanStateFile(), "utf8"));
    return doc && typeof doc.clean === "object" && doc.clean ? doc.clean : {};
  } catch { return {}; }
}

function recordCleanProfile(dir: string): void {
  try {
    const clean = readCleanProfiles();
    clean[profileKey(dir)] = new Date().toISOString();
    const file = cleanStateFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ clean }, null, 2) + "\n", "utf8");
  } catch { /* the next sync repairs it again, which is harmless */ }
}

export interface HermesProfileRepair {
  /** MEMORY.md was emptied. */
  memory: boolean;
  /** Where its old text was kept, or null when nothing was kept. */
  backup: string | null;
  /** The audit hook matcher was brought to the current one. */
  hook: boolean;
}

/** Empty a profile's MEMORY.md. With `backup`, its old text is kept first
 *  under `~/.nirvana/backups/hermes/<profile>/MEMORY.<stamp>.md`. */
function emptyMemory(id: string, dir: string, backup: boolean): { memory: boolean; backup: string | null } {
  const memory = hermesMemoryFile(dir);
  let text = "";
  try { text = fs.readFileSync(memory, "utf8"); } catch { return { memory: false, backup: null }; }
  if (!text.trim()) return { memory: false, backup: null };
  try {
    let kept: string | null = null;
    if (backup) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      kept = path.join(nirvanaHome(), "backups", "hermes", id, `MEMORY.${stamp}.md`);
      fs.mkdirSync(path.dirname(kept), { recursive: true });
      fs.copyFileSync(memory, kept, fs.constants.COPYFILE_EXCL);
    }
    fs.writeFileSync(memory, "", "utf8");
    return { memory: true, backup: kept };
  } catch { return { memory: false, backup: null }; }
}

/** Bring a profile's Nirvana audit hook to the current matcher. */
function fixHookMatcher(dir: string): boolean {
  const config = path.join(dir, "config.yaml");
  try {
    const raw = fs.readFileSync(config, "utf8");
    const next = migrateHermesAuditMatcher(raw, config);
    if (!next) return false;
    publishHermesYaml(config, raw, next);
    return true;
  } catch { return false; /* no config, or one the engine will not rewrite */ }
}

function cleanClonedProfile(id: string, dir: string, opts: { backup: boolean }): HermesProfileRepair {
  return { ...emptyMemory(id, dir, opts.backup), hook: fixHookMatcher(dir) };
}

/** Repair a team member's profile: the leftovers of `--clone`, once (its
 *  owner's MEMORY.md, kept in a backup first), and the stale audit hook matcher,
 *  always. A profile already recorded as clean keeps its MEMORY.md: that is the
 *  memory the Bot built for its role. Call it only for a profile that carries a
 *  Nirvana team's section. */
export function repairHermesMember(id: string, dir: string): HermesProfileRepair {
  if (readCleanProfiles()[profileKey(dir)]) return { memory: false, backup: null, hook: fixHookMatcher(dir) };
  const r = cleanClonedProfile(id, dir, { backup: true });
  if (memoryEmpty(dir)) recordCleanProfile(dir);
  return r;
}

function memoryEmpty(dir: string): boolean {
  try { return !fs.readFileSync(hermesMemoryFile(dir), "utf8").trim(); } catch { return true; }
}

// ── A Bot's model ────────────────────────────────────────────────────

/** The `config.yaml` keys a tier's model settings go to. */
const MODEL_KEYS = [["model", "model.default"], ["provider", "model.provider"], ["effort", "agent.reasoning_effort"]] as const;

/** Set a profile's model, provider and reasoning effort with
 *  `hermes -p <id> config set`, only the keys given and only where the
 *  profile's config.yaml holds another value. Returns the keys it set. */
export function setHermesProfileModel(id: string, dir: string, want: { provider?: string; model?: string; effort?: string }): { set: string[]; failed: string | null } {
  let doc: any = {};
  try { doc = parseDocument(fs.readFileSync(path.join(dir, "config.yaml"), "utf8")).toJS() ?? {}; } catch { /* no config yet: every key is set */ }
  const current = (key: string): unknown => key.split(".").reduce((v: any, k) => (v && typeof v === "object" ? v[k] : undefined), doc);
  const set: string[] = [];
  for (const [field, key] of MODEL_KEYS) {
    const value = want[field];
    if (!value || String(current(key) ?? "") === value) continue;
    const call = hermesArgv(["-p", id, "config", "set", key, value]);
    if (!call) return { set, failed: "the hermes command is not installed" };
    const r = spawnSync(call.command, call.args, { shell: call.shell, windowsHide: true, encoding: "utf8", env: childEnv(), timeout: 60_000 });
    if (r.error || r.status !== 0) return { set, failed: `${key}: ${(r.stderr || r.stdout || r.error?.message || `hermes exited ${r.status}`).trim().split(/\r?\n/).slice(-2).join(" ")}` };
    set.push(`${key}=${value}`);
  }
  return { set, failed: null };
}

/** What a called Bot is told on top of the task. */
export const HERMES_TASK_NOTE =
  "This task comes from another agent, through a script. Nobody is at the keyboard: do not ask a question, decide and say what you decided. "
  + "Write every file you make inside the folder named below, by its full path, and name each one, with what it is, in your answer.";

function filesSince(dir: string, sinceMs: number): string[] {
  const out: string[] = [];
  const walk = (d: string, depth: number) => {
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) { if (depth < 4) walk(p, depth + 1); continue; }
      try { if (fs.statSync(p).mtimeMs >= sinceMs) out.push(p); } catch { /* gone */ }
    }
  };
  walk(dir, 0);
  return out.sort();
}

function findBot(reference: string): { bot: HermesBot | null; reason: string | null } {
  const bots = hermesBots();
  const want = reference.replace(/^@/, "").trim().toLowerCase();
  const exact = bots.filter((b) => b.id === want || b.name.toLowerCase() === want);
  if (exact.length === 1) return { bot: exact[0], reason: null };
  if (exact.length > 1) return { bot: null, reason: `more than one Hermes Bot is called "${reference}": name it by its id (${exact.map((b) => b.id).join(", ")})` };
  return { bot: null, reason: bots.length ? `no Hermes Bot is called "${reference}". They are: ${bots.map((b) => `"${b.name}" (${b.id})`).join(", ")}` : "this Hermes has no Bot in its roster" };
}

/** Whether the installed `hermes` takes `--usage-file` on a one-shot (0.20.5 does). */
function hermesWritesUsage(): boolean {
  const call = hermesArgv(["--help"]);
  if (!call) return false;
  const r = spawnSync(call.command, call.args, { shell: call.shell, windowsHide: true, encoding: "utf8", env: childEnv(), timeout: 60_000 });
  return /--usage-file/.test(`${r.stdout ?? ""}${r.stderr ?? ""}`);
}

/** The cost fields of a `--usage-file` report, or null when it is missing or unreadable. */
function readUsage(file: string | null): HermesUsage | null {
  if (!file) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, "utf8"));
    const text = (v: unknown) => (typeof v === "string" && v ? v : null);
    const cost = typeof doc?.estimated_cost_usd === "number" ? doc.estimated_cost_usd : null;
    return { cost_usd: cost, cost_status: text(doc?.cost_status), model: text(doc?.model), session_id: text(doc?.session_id) };
  } catch { return null; }
  finally { try { fs.rmSync(file, { force: true }); } catch { /* a temp file */ } }
}

/** The installed Hermes's version, `[major, minor, patch]`, from `hermes --version`; null when unknown. */
export function hermesVersion(): [number, number, number] | null {
  const call = hermesArgv(["--version"]);
  if (!call) return null;
  const r = spawnSync(call.command, call.args, { shell: call.shell, windowsHide: true, encoding: "utf8", env: childEnv(), timeout: 60_000 });
  const m = /v?(\d+)\.(\d+)\.(\d+)/.exec(`${r.stdout ?? ""}${r.stderr ?? ""}`);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** `hermes -z --resume <session>` continues a one-shot that was stopped, from Hermes 0.21.2 (release notes, #106313). */
export const HERMES_RESUME_ONESHOT_SINCE: [number, number, number] = [0, 21, 2];

export function hermesResumesOneShot(version: [number, number, number] | null = hermesVersion()): boolean {
  if (!version) return false;
  for (let i = 0; i < 3; i++) if (version[i] !== HERMES_RESUME_ONESHOT_SINCE[i]) return version[i] > HERMES_RESUME_ONESHOT_SINCE[i];
  return true;
}

/** Why a stopped turn can or cannot be continued, and the command that continues it. */
function stoppedTurn(bot: HermesBot, outDir: string, sessionId: string | null): { reason: string; resume: string | null } {
  const version = hermesVersion();
  if (!hermesResumesOneShot(version)) {
    return { reason: `the turn was stopped at its time limit. This Hermes (${version ? version.join(".") : "version unknown"}) cannot continue a one-shot; 0.21.2 and newer can`, resume: null };
  }
  if (!sessionId) return { reason: "the turn was stopped at its time limit, and Hermes did not report its session id, so it cannot be continued from here", resume: null };
  return {
    reason: "the turn was stopped at its time limit; its session can be continued",
    resume: `hermes -p ${bot.id} --in "${outDir}" --resume ${sessionId} -z "<what to do next>"`,
  };
}

/** Hand one task to a Hermes Bot and wait for its answer: one turn of
 *  `hermes -p <id> --in <outDir> -z`, with `--usage-file` where it exists. */
export async function askHermesBot(reference: string, task: string, opts: { outDir: string; timeoutMs: number }): Promise<HermesCallResult> {
  const started = Date.now();
  const done = (state: HermesCallState, bot: HermesBot | null, extra: Partial<HermesCallResult> = {}): HermesCallResult => ({
    state, bot: bot ? { id: bot.id, name: bot.name } : null, answer: null, reason: null, files: [],
    seconds: Math.round((Date.now() - started) / 1000), usage: null, resume: null, ...extra,
  });
  if (!hermesBinary()) return done("unreachable", null, { reason: "the hermes command is not installed on this computer" });
  const { bot, reason } = findBot(reference);
  if (!bot) return done("failed", null, { reason });
  fs.mkdirSync(opts.outDir, { recursive: true });
  // `--in` is what moves the Bot's tools to the folder: without it they run in the profile's own start folder.
  const usageFile = hermesWritesUsage() ? path.join(os.tmpdir(), `nrv-hermes-usage-${process.pid}-${started}.json`) : null;
  const call = hermesArgv(["-p", bot.id, "--in", opts.outDir, "-z", `${HERMES_TASK_NOTE}\nFolder for your files: ${opts.outDir}\n\n${task.trim()}`, ...(usageFile ? ["--usage-file", usageFile] : [])])!;
  return await new Promise<HermesCallResult>((resolve) => {
    const child = spawn(call.command, call.args, { shell: call.shell, windowsHide: true, cwd: opts.outDir, env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout!.setEncoding("utf8").on("data", (d: string) => { stdout += d; });
    child.stderr!.setEncoding("utf8").on("data", (d: string) => { stderr += d; });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, opts.timeoutMs);
    const files = () => filesSince(opts.outDir, started - 1000);
    child.on("error", (e) => { clearTimeout(timer); resolve(done("failed", bot, { reason: e.message, usage: readUsage(usageFile) })); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const usage = readUsage(usageFile);
      if (timedOut) return resolve(done("timed-out", bot, { answer: stdout.trim() || null, files: files(), usage, ...stoppedTurn(bot, opts.outDir, usage?.session_id ?? null) }));
      if (code !== 0) return resolve(done("failed", bot, { answer: stdout.trim() || null, files: files(), usage, reason: stderr.trim().split(/\r?\n/).slice(-3).join(" ") || `hermes exited ${code}` }));
      resolve(done("done", bot, { answer: stdout.trim(), files: files(), usage }));
    });
  });
}

/** A `hermes send` target as its help names them: `telegram`, `telegram:<chat>[:<thread>]`, `discord:#ops`, `signal:+1555…`. */
export const HERMES_SEND_TARGET_RE = /^[a-z][a-z0-9_-]*(:[A-Za-z0-9_#@+.-]+){0,2}$/;

/** Send a message to the person through a messaging platform Hermes already
 *  has (`hermes send --to <target> --file -`): no model, no agent loop. The text
 *  goes on stdin, so no shell ever reads it. */
export function sendHermesMessage(target: string, text: string): { ok: boolean; message: string } {
  if (!HERMES_SEND_TARGET_RE.test(target)) return { ok: false, message: `"${target}" is not a hermes send target` };
  const call = hermesArgv(["send", "--to", target, "--file", "-", "--quiet"]);
  if (!call) return { ok: false, message: "the hermes command is not installed" };
  const r = spawnSync(call.command, call.args, { shell: call.shell, windowsHide: true, encoding: "utf8", env: childEnv(), input: text, timeout: 60_000 });
  if (r.error) return { ok: false, message: r.error.message };
  if (r.status !== 0) return { ok: false, message: (r.stderr || r.stdout || "").trim().split(/\r?\n/).slice(-2).join(" ") || `hermes send exited ${r.status}` };
  return { ok: true, message: "" };
}

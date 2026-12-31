/**
 * server.ts — Bun.serve() ephemeral HTTP server for Nirvana Glance.
 *
 * Random localhost port, opens browser, auto-shutdown after idle timeout
 * or SIGINT. Read-only by default. No persistence outside ~/.nirvana/.glance.pid
 * (auto-cleanup on exit).
 */

import { isFolderName, isSafeId } from "../../../_shared/lib/run-id.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import {
  getScope,
  listSquads,
  getSquadDetail,
  listBusinesses,
  getBusinessDetail,
  listProjects,
  getProjectDag,
  tailLogs,
  tailJsonlEvents,
  listAvailableLogDates,
  listMindClones, listMindCloneCards,
  getMindClone,
  getMindCloneFile,
  getDecisions,
  getDecision,
  appendDecision,
  getGates,
  getAuditEvents,
  getMemoryStats,
  buildGraph,
  buildRuns,
  getRun,
  diagnoseMindClones,
  updateEmployeePosition,
  createEmployeeBelow,
} from "./data-loader.ts";
import { startJob, getJob, listJobs, streamJob, cancelJob, isMutatingActive } from "./action-runner.ts";
import { orcaOpenUrl } from "../../../_shared/lib/orca.ts";
import { listRuntimes, runtimeAvailable } from "../../../_shared/lib/host-agent-driver.ts";
import { deriveAgentStates, summarizeStates } from "./agent-state.ts";
import { readSubsystems } from "./subsystems.ts";
import { paths, invalidatePathsCache, overridePath } from "../../../_shared/lib/bun-helpers.ts";
import { readEnvFile, writeEnvFile, setVar, deleteVar, getVar, toMap } from "../../../_shared/lib/env-file.ts";
import { CONFIG_SCHEMA, getField, isEditableKey, maskSecret } from "./config-schema.ts";
import { manifestChoice } from "../../../_shared/lib/project-root.js";
import { followSettingChange } from "../../../_shared/lib/project-contract.ts";
import {
  SETTINGS_SCHEMA, SettingsError, engineConfigPath, globalConfigPath, projectConfigPath,
  requireSpec, resolveAllSettings, resolveSetting, setSetting, settingInfo, unsetSetting,
  type ResolveOptions, type ResolvedSetting, type SettingScope, type SettingsAudit, type SettingsErrorCode,
} from "../../../_shared/lib/settings.ts";
import { validateMindCloneFile, type ValidationResult } from "../../../_shared/lib/mindclone-validator.ts";
import { mindCloneModule, verifyAll, verifyEntity, type VerifyReport } from "../../../_shared/lib/verify/index.ts";
import { handleObservabilityRoute } from "./views/observability-handler.ts";
import { discoverKnownProjects, validateProjectPath } from "./project-discovery.ts";
import { AgentXCanaryQueue, ConversationService, MaestroTurnQueue, ProjectService, resumeCommand, type Conversation, type GlanceAgentXCanaryAdapter, type GlanceExecutionRunner, type MessageRouter, type TurnView } from "../control-plane/index.ts";
import { createRun as createKernelRun, getRun as getKernelRun, listEvents as listKernelEvents, openKernel } from "../run-kernel/index.ts";
import { getGauntlet, listCandidateRevisions, listScorecards, projectMultiTargetRun } from "../gauntlet/index.ts";
// The same Bearer-token store `nrv serve` already ships (sha256-at-rest, timing-safe compare,
// `nrv serve keygen`/`keys`) — one credential system for both HTTP surfaces of the engine,
// never a second one invented here for the cockpit.
import { authenticate as authenticateApiKey } from "../serve/auth.ts";

/**
 * A gate report in the shape the mind-clone validation routes have always
 * answered in (`ok` / `errors` / `warnings`, each issue `{code, message,
 * path?}`). Baselined findings are recorded debt, not a failure of this run.
 */
function gateIssues(r: VerifyReport): { ok: boolean; errors: ValidationResult["errors"]; warnings: ValidationResult["warnings"] } {
  const issue = (f: VerifyReport["findings"][number]) => ({ code: f.id, message: f.message, ...(f.where ? { path: f.where } : {}) });
  const live = r.findings.filter(f => !f.baselined);
  return {
    ok: r.exit_code === 0,
    errors: live.filter(f => f.severity === "error").map(issue),
    warnings: live.filter(f => f.severity === "warning").map(issue),
  };
}

const VIEWS_DIR = path.dirname(import.meta.path) + "/views";
// Runtime state lives in the engine's own home, never in a runtime's dir.
// This used to write ~/.claude/.glance.pid, which CREATED a Claude Code
// directory on machines that never had Claude Code — the same "Claude as
// substrate" assumption the installer carried. Honors NIRVANA_HOME.
//
// Under `bun test` the user's home falls to the same floor state-db.js and
// run-ledger.ts have: thirteen glance tests started a server and overwrote the
// owner's live cockpit pid file with one naming a test process gone a second
// later. Set only by skills/test-preload.ts.
const PID_HOME = process.env.NIRVANA_HOME || os.homedir();
export const PID_FILE = process.env.NIRVANA_TEST_LOGS_HOME && path.resolve(PID_HOME) === path.resolve(os.homedir())
  ? path.join(path.resolve(process.env.NIRVANA_TEST_LOGS_HOME), ".glance.pid")
  : path.join(PID_HOME, ".nirvana", ".glance.pid");
const STARTED_AT = Date.now();

// Neutral skills-tree root. Resolves to ~/.nirvana/skills when present so the
// tree survives ~/.claude removal; falls back to the legacy ~/.claude/skills.
const SKILLS_ROOT = process.env.NIRVANA_SKILLS_DIR
  || (fs.existsSync(path.join(os.homedir(), ".nirvana", "skills")) ? path.join(os.homedir(), ".nirvana", "skills") : path.join(os.homedir(), ".claude", "skills"));

export interface ServerOptions {
  port: number | "auto";
  open: boolean;
  idleMin: number;
  allowActions: boolean;  // write endpoints; `nrv glance` turns them on only with --allow-actions
  theme: "apple" | "apple-dark" | "awwwards";
  agentXCanaryAdapter?: GlanceAgentXCanaryAdapter;
  // Child-process execution of adopted-project Messages; wins over the in-process adapter.
  executionRunner?: GlanceExecutionRunner;
  // The agentic router a Message without an explicit target goes through before its Run is
  // prepared (business, then squad, then agent-x); absent, such a Message stays on agent-x.
  messageRouter?: MessageRouter;
  // Bind address. Default (or any loopback spelling) keeps today's local, unauthenticated
  // cockpit. Anything else is a served instance: every request needs a Bearer credential
  // (`nrv serve keygen --glance`) and the process becomes bound to one tenant — see
  // `isLoopback` below.
  host?: string;
}

// ─── Setup copy helper (used by /api/setup/copy-batch and /api/setup/copy-stream) ───
// kind=squads|businesses → source is a directory `<slug>/`, copy recursively.
// kind=mind-clones → slug is `<category>/<baseSlug>`, source is one or more
//   `<baseSlug>*.md` files inside the category dir. Copy every locale variant
//   (`<baseSlug>.md`, `<baseSlug>.en.md`, `<baseSlug>.pt.md`, etc) into the same
//   target category subdir.
function copyAsset(opts: {
  kind: string;
  slug: string;
  sourceRoot: string;       // e.g. ~/squads or ~/businesses or DNA_LIBRARY
  targetSub: string;        // e.g. .nirvana/squads
  targetDir: string;        // project root
  overwrite: boolean;
}): { ok: boolean; target?: string; error?: string; copied?: number } {
  const { kind, slug, sourceRoot, targetSub, targetDir, overwrite } = opts;
  if (kind === "mind-clones") {
    const [category, baseSlug] = String(slug).split("/", 2);
    if (!category || !baseSlug) return { ok: false, error: "expected slug as 'category/baseSlug'" };
    // Resolve the source directory:
    //  - synthetic _root category → source is sourceRoot/<baseSlug>
    //  - real category, canonical → source is sourceRoot/<category>/<baseSlug>
    //  - real category, flat .md  → source files live in sourceRoot/<category>/
    const catDir = category === "_root" ? sourceRoot : path.join(sourceRoot, category);
    if (!fs.existsSync(catDir)) return { ok: false, error: `category not found: ${catDir}` };

    // Path 1 — canonical: <catDir>/<baseSlug>/MANIFEST.yaml exists
    const canonicalDir = path.join(catDir, baseSlug);
    const isCanonical = fs.existsSync(canonicalDir)
      && (fs.existsSync(path.join(canonicalDir, "MANIFEST.yaml"))
       || fs.existsSync(path.join(canonicalDir, "manifest.yaml")));
    if (isCanonical) {
      const targetMcDir = path.join(targetDir, targetSub, category, baseSlug);
      try { fs.mkdirSync(path.dirname(targetMcDir), { recursive: true }); }
      catch (e: any) { return { ok: false, error: e.message }; }
      try {
        fs.cpSync(canonicalDir, targetMcDir, { recursive: true, errorOnExist: false, force: overwrite });
        return { ok: true, target: targetMcDir, copied: 1 };
      } catch (e: any) {
        return { ok: false, error: `copy failed (${baseSlug}): ${e.message}` };
      }
    }

    // Path 2 — legacy flat: <catDir>/<baseSlug>.md (+ locale variants)
    let entries: string[];
    try { entries = fs.readdirSync(catDir); }
    catch (e: any) { return { ok: false, error: `cannot read ${catDir}: ${e.message}` }; }
    const matches = entries.filter(f => {
      if (!f.endsWith(".md") || f.startsWith(".")) return false;
      if (f === `${baseSlug}.md`) return true;
      const re = new RegExp(`^${baseSlug.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\$&")}\\.[a-z]{2}(?:-[A-Z]{2})?\\.md$`);
      return re.test(f);
    });
    if (matches.length === 0) {
      return { ok: false, error: `no canonical dir or flat .md found for '${baseSlug}' in ${catDir}` };
    }

    // Validate the canonical .md before copying. Refuse to install malformed clones.
    const canonicalMd = path.join(catDir, `${baseSlug}.md`);
    if (fs.existsSync(canonicalMd)) {
      const v = validateMindCloneFile(canonicalMd);
      if (!v.ok) {
        const summary = v.errors.slice(0, 3).map(e => `${e.code}: ${e.message}`).join("; ");
        return {
          ok: false,
          error: `validation failed (${v.errors.length} error${v.errors.length === 1 ? "" : "s"}): ${summary}`,
          validation: v,
        } as any;
      }
    }

    const targetCatDir = path.join(targetDir, targetSub, category);
    try { fs.mkdirSync(targetCatDir, { recursive: true }); }
    catch (e: any) { return { ok: false, error: e.message }; }
    let copied = 0;
    for (const f of matches) {
      const src = path.join(catDir, f);
      const dst = path.join(targetCatDir, f);
      try {
        if (!overwrite && fs.existsSync(dst)) continue;
        fs.copyFileSync(src, dst);
        copied++;
      } catch (e: any) {
        return { ok: false, error: `copy failed (${f}): ${e.message}`, copied };
      }
    }
    return { ok: true, target: path.join(targetCatDir, `${baseSlug}.md`), copied };
  }
  // squads / businesses → directory copy
  const sourcePath = path.join(sourceRoot, slug);
  const targetPath = path.join(targetDir, targetSub, slug);
  if (!fs.existsSync(sourcePath)) return { ok: false, error: `source not found: ${sourcePath}` };
  try {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    fs.cpSync(sourcePath, targetPath, { recursive: true, errorOnExist: false, force: overwrite });
    return { ok: true, target: targetPath };
  } catch (e: any) {
    return { ok: false, error: e.message };
  }
}

let lastActivity = Date.now();
const bumpActivity = () => { lastActivity = Date.now(); };

function readView(name: string): string {
  const p = path.join(VIEWS_DIR, name);
  if (!fs.existsSync(p)) throw new Error(`view not found: ${p}`);
  return fs.readFileSync(p, "utf8");
}

// Cache-busting token = highest mtime among the .js/.css assets. Changes whenever
// ANY view is edited on disk (even with the server running), so
// `glance.js?v=<token>` becomes a new URL and the browser is FORCED to refetch —
// no restart required. (STARTED_AT alone wasn't enough: it was fixed per server
// session, but glance.js changes during the session.)
function assetVersion(): string {
  try {
    let mx = 0;
    for (const f of fs.readdirSync(VIEWS_DIR)) {
      if (!/\.(js|css)$/.test(f)) continue;
      const m = fs.statSync(path.join(VIEWS_DIR, f)).mtimeMs;
      if (m > mx) mx = m;
    }
    return mx ? String(Math.floor(mx)) : String(STARTED_AT);
  } catch { return String(STARTED_AT); }
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function notFound(msg = "not found"): Response {
  return json({ error: msg }, 404);
}

function methodNotAllowed(): Response {
  return json({ error: "method not allowed; glance is read-only without --allow-actions" }, 405);
}

function openBrowser(url: string) {
  // Inside Orca the cockpit opens in the app's embedded browser, scoped to the
  // enclosing workspace; anywhere else (or if that tab cannot be created) the
  // system browser is the same as always.
  try { if (orcaOpenUrl(url)) return; } catch { /* fall through to the system browser */ }
  const platform = process.platform;
  const cmd = platform === "darwin" ? "open"
            : platform === "win32" ? "start ''"
            : "xdg-open";
  try {
    Bun.spawn([cmd.split(" ")[0], ...(cmd.split(" ").slice(1)), url], { windowsHide: true, stdout: "ignore", stderr: "ignore" });
  } catch (e) {
    console.error(`[glance] couldn't auto-open browser; visit ${url} manually`);
  }
}

function findFreePort(start = 3737, attempts = 50): number {
  // Best-effort: try a deterministic-ish range, fallback to random
  for (let i = 0; i < attempts; i++) {
    const port = start + i;
    try {
      const probe = Bun.serve({ port, fetch: () => new Response("") });
      probe.stop(true);
      return port;
    } catch {}
  }
  return Math.floor(Math.random() * (65535 - 49152)) + 49152;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);

/** Why a loopback request is refused before routing, or null when it may go on. */
export function browserBoundary(req: Request, port: number): Response | null {
  const refuse = (status: number, title: string, detail: string) =>
    new Response(JSON.stringify({ type: "about:blank", title, status, detail }), { status, headers: { "content-type": "application/problem+json" } });
  const names = [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`];
  const hostHeader = (req.headers.get("host") ?? "").toLowerCase();
  if (!names.includes(hostHeader)) return refuse(421, "Misdirected Request", `Glance answers only to ${names[0]}; this request named ${hostHeader || "no host"}`);
  if (req.method === "GET" || req.method === "HEAD") return null;
  const origin = req.headers.get("origin");
  if (origin !== null && !names.some((name) => origin.toLowerCase() === `http://${name}`)) {
    return refuse(403, "Forbidden", "A write must come from this Glance page or from a program, never from another site");
  }
  if (req.headers.get("sec-fetch-site") === "cross-site") return refuse(403, "Forbidden", "A cross-site request cannot write to Glance");
  const length = Number(req.headers.get("content-length") ?? "0");
  const hasBody = length > 0 || req.headers.has("transfer-encoding");
  const type = (req.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (hasBody && type !== "application/json") return refuse(415, "Unsupported Media Type", "A write carries a JSON body (Content-Type: application/json)");
  return null;
}

export async function startServer(opts: ServerOptions) {
  const port = opts.port === "auto" || opts.port === 0 ? findFreePort() : opts.port;
  const host = opts.host || "127.0.0.1";
  // Loopback (the default) is the local, unauthenticated cockpit — unchanged from before this
  // flag existed. Any other bind address is a *served* instance: the machine's local case must
  // never become hostile, so the boundary that turns on authentication and tenant-scoped logs
  // is exactly the boundary that already turns on network exposure, never a second flag to
  // remember to set.
  const isLoopback = LOOPBACK_HOSTS.has(host);
  const url = `http://${isLoopback ? "localhost" : host}:${port}`;
  const projectRoot = path.resolve(process.env.NIRVANA_PROJECT_ROOT || process.cwd());
  // Live project root: reflects `POST /api/actions/switch-project` without a restart.
  // `resolveScope()` (via `getScope()`) already re-reads `process.env.NIRVANA_PROJECT_ROOT`
  // fresh on every call (scope.ts's own doc comment) — switching writes that env var, so this
  // getter sees the new root on the very next call. The `projectRoot` const above stays frozen
  // by closure at boot on purpose (it seeds controlPlaneDb/kernelDb/maestroTurns, which are NOT
  // part of this cut — see the brief's explicit out-of-scope note); every request-handler call
  // site that must reflect a live switch reads `currentProjectRoot()` instead. Falls back to the
  // boot-time root on the same terms every other `scope.projectRoot || ...` site in this file
  // already uses (global scope with no marker up the cwd tree).
  const currentProjectRoot = (): string => getScope().projectRoot || projectRoot;
  const controlPlaneDb = path.join(projectRoot, ".nirvana", "control-plane.sqlite");
  const kernelDb = path.join(projectRoot, ".nirvana", "run-kernel.sqlite");
  const projectService = new ProjectService();
  let conversations: ConversationService | null = null;
  let kernel: ReturnType<typeof openKernel> | null = null;
  const conversationService = () => conversations ||= new ConversationService(controlPlaneDb);
  const kernelService = () => kernel ||= openKernel(kernelDb);
  let canaryQueue: AgentXCanaryQueue | null = null;
  const agentXQueue = () => canaryQueue ||= new AgentXCanaryQueue(kernelService(), conversationService(), opts.agentXCanaryAdapter, opts.executionRunner, { router: opts.messageRouter });
  const projectInspection = () => projectService.inspect(projectRoot);
  // The maestro turns of the canonical chat (control-plane/maestro-turn.ts): a Message with
  // `mode: "turn"` (the default) is one turn of the project's runtime session, not a Run.
  let turnQueue: MaestroTurnQueue | null = null;
  const maestroTurns = () => turnQueue ||= new MaestroTurnQueue(conversationService(), { projectRoot });
  const turnPayload = (turn: TurnView) => ({ ...turn, events_url: `/api/v1/conversations/${encodeURIComponent(turn.conversation_id)}/turns/${encodeURIComponent(turn.turn_id)}/events` });
  const sessionPayload = (conversation: Pick<Conversation, "session_id" | "session_runtime">) => ({
    session_id: conversation.session_id ?? null, session_runtime: conversation.session_runtime ?? null,
    resume_command: conversation.session_id && conversation.session_runtime ? resumeCommand(conversation.session_runtime as any, conversation.session_id) : null,
  });
  // The turn's events as SSE (`id: <sequence>`, `data: {t: tok|tool|run|done}`): a reconnection with
  // Last-Event-ID replays from there; the stream closes after `done`.
  const streamTurnEvents = (req: Request, turnId: string): Response => {
    const after = Math.max(0, Number(req.headers.get("last-event-id") || "0"));
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | null = null;
    const stream = new ReadableStream({
      start(controller) {
        const encoder = new TextEncoder();
        const close = () => { if (heartbeat) clearInterval(heartbeat); heartbeat = null; unsubscribe?.(); try { controller.close(); } catch {} };
        heartbeat = setInterval(() => { try { controller.enqueue(encoder.encode(": heartbeat\n\n")); } catch { close(); } }, 5_000);
        unsubscribe = maestroTurns().subscribe(turnId, after, (sequence, event) => {
          try { controller.enqueue(encoder.encode(`id: ${sequence}\ndata: ${JSON.stringify(event)}\n\n`)); } catch {}
          if (event.t === "done") close();
        });
      },
      cancel() { if (heartbeat) clearInterval(heartbeat); unsubscribe?.(); },
    });
    return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
  };

  const problem = (status: number, title: string, detail: string) => new Response(JSON.stringify({
    type: "about:blank", title, status, detail, correlation_id: `cor_${crypto.randomUUID()}`,
  }), { status, headers: { "content-type": "application/problem+json", "cache-control": "no-store" } });
  /**
   * `GET /api/v1/verify/<kind>/<slug>` — one entity's admission report.
   *
   * Read-only by construction: no `--fix`, no `--record`, and the self-
   * retrieval axis is off (it needs the BM25 index and is the one axis that
   * can take a second). Repair is a separate, mutating, confirmed action
   * (`POST /api/actions/verify-fix`).
   */
  const verifyRead = async (kind: string, slug: string): Promise<Response> => {
    const timeoutMs = Number(process.env.NIRVANA_GLANCE_VERIFY_TIMEOUT_MS || 20_000);
    const script = path.join(SKILLS_ROOT, "_shared", "scripts", "verify.ts");
    if (!fs.existsSync(script)) return problem(501, "Gate unavailable", `the admission gate is not installed at ${script}`);
    let child: ReturnType<typeof Bun.spawn> | null = null;
    try {
      child = Bun.spawn([process.env.NIRVANA_BUN || "bun", script, kind, slug, "--json", "--no-retrieval"], {
        windowsHide: true,
        env: { ...process.env, NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe",
      });
      const proc = child;
      const finished = (async () => ({ code: await proc.exited, out: await new Response(proc.stdout).text(), err: await new Response(proc.stderr).text() }))();
      const timedOut = Symbol("timeout");
      const timer = new Promise<typeof timedOut>((r) => setTimeout(() => r(timedOut), timeoutMs));
      const outcome = await Promise.race([finished, timer]);
      if (outcome === timedOut) {
        try { proc.kill(); } catch { /* already gone */ }
        return problem(504, "Verify timed out", `the admission gate did not finish in ${timeoutMs}ms for ${kind} ${slug}`);
      }
      const { code, out, err } = outcome as { code: number; out: string; err: string };
      // 64 is the gate's EX_USAGE: an unknown entity, not a server fault.
      if (code === 64) return problem(404, "Unknown entity", (err || out).trim().slice(0, 400) || `no ${kind} named ${slug}`);
      try {
        return json(JSON.parse(out));
      } catch {
        return problem(502, "Verify failed", (err || out).trim().slice(0, 400) || `the admission gate exited ${code} with no report`);
      }
    } catch (e) {
      try { child?.kill(); } catch { /* already gone */ }
      return problem(502, "Verify failed", (e as Error).message);
    }
  };

  const validId = (value: string, prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9-]+$`).test(value);
  const writeAuthorized = (req: Request): Response | null => {
    if (!opts.allowActions) return problem(403, "Forbidden", "Glance actions are disabled");
    const origin = req.headers.get("origin");
    if (origin && origin !== url && origin !== `http://127.0.0.1:${port}`) return problem(403, "Forbidden", "Origin is not allowed");
    if (!req.headers.get("idempotency-key")) return problem(400, "Missing idempotency key", "Idempotency-Key is required for writes");
    return null;
  };

  // ─── Settings (the settings core, _shared/lib/settings.ts) ───
  // The project layer is this server's projectRoot: the root the execution runner spawns
  // children with, so what the panel shows is what the next child receives. The runner
  // resolves at every spawn and the core invalidates its file cache on every write, so a
  // change here holds for the next dispatch without a restart. Writes audit
  // `x_settings_changed` with `actor: "glance"` through the same lib/audit.js the CLI uses,
  // anchored on the project's harness log.
  const settingsAudit: SettingsAudit = (event, payload) => {
    try { createRequire(import.meta.url)("../audit.js").emit(event, { ...payload, actor: "glance" }, { cwd: projectRoot }); }
    catch (error) { console.error(`[glance] audit not written (${(error as Error).message})`); }
  };
  const settingsResolveOptions = (): ResolveOptions => ({ env: process.env, projectRoot });
  const settingValueView = (resolved: ResolvedSetting) => ({
    value: resolved.value, source: resolved.source, path: resolved.path ?? null,
    variable: resolved.variable ?? null, raw: resolved.raw ?? null, locked: resolved.source === "env",
  });
  const settingsPayload = () => {
    const values: Record<string, ReturnType<typeof settingValueView>> = {};
    for (const resolved of resolveAllSettings(settingsResolveOptions())) values[resolved.key] = settingValueView(resolved);
    const fileInfo = (file: string | null) => ({ path: file, exists: !!file && fs.existsSync(file) });
    return {
      schema: SETTINGS_SCHEMA.map(settingInfo), values,
      files: { project: fileInfo(projectConfigPath(projectRoot)), global: fileInfo(globalConfigPath(process.env)), engine: fileInfo(engineConfigPath(process.env)) },
      allow_actions: opts.allowActions,
    };
  };
  const SETTINGS_ERROR_STATUS: Record<SettingsErrorCode, [number, string]> = {
    unknown_key: [404, "Unknown setting"], invalid_value: [400, "Invalid value"], scope: [400, "Scope not accepted"],
    no_project: [400, "No project"], pinned_by_env: [409, "Setting pinned by the environment"],
    invalid_file: [409, "Config file unreadable"], invalid_env: [409, "Environment variable invalid"],
  };
  const settingsProblem = (error: unknown): Response => {
    if (!(error instanceof SettingsError)) throw error;
    const [status, title] = SETTINGS_ERROR_STATUS[error.code];
    return problem(status, title, error.message);
  };
  // Idempotency for settings writes: the same Idempotency-Key with the same request replays
  // the stored response without a second write (or a second audit event); the same key with
  // another request is refused. Only successful writes are stored: a refusal wrote nothing,
  // so repeating it after fixing the cause must run again. In-memory, like the server.
  const settingsReplays = new Map<string, { fingerprint: string; response: Response }>();
  const settingsWrite = async (req: Request, fingerprint: string, run: () => Response): Promise<Response> => {
    const key = req.headers.get("idempotency-key")!;
    const stored = settingsReplays.get(key);
    if (stored) {
      if (stored.fingerprint === fingerprint) return stored.response.clone();
      return problem(409, "Idempotency key reused", "Idempotency-Key was already used for a different settings request");
    }
    const response = run();
    if (response.ok) {
      if (settingsReplays.size >= 500) settingsReplays.delete(settingsReplays.keys().next().value!);
      settingsReplays.set(key, { fingerprint, response: response.clone() });
    }
    return response;
  };
  const settingScope = (value: unknown): SettingScope | null => (value === "project" || value === "global" ? value : null);

  // ─── Tenancy + retention (served instances only) ───────────────────────
  // Tenant = the projectRoot this process is bound to (resolved once, above — already true
  // structurally for controlPlaneDb/kernelDb). paths.js already project-scopes
  // HARNESS_LOGS_DIR/MAESTRO_LOGS_DIR on its own WHEN a project root is present at the moment
  // it first resolves (module load, before startServer runs) — but that resolution is a plain
  // object computed ONCE at require time (paths.js's own comment says so) and never
  // re-evaluated; a later process.env write plus invalidatePathsCache() does not reach it,
  // because require() hands back the same frozen object out of the module cache (the trap
  // skills/harness/tests/helpers/engine-log-dirs.ts documents and works around for tests).
  // `overridePath()` is that same in-place-mutation technique, for a production caller: it pins
  // this tenant's own project directory as the log root regardless of what was resolved before
  // (covers the case where startServer's own projectRoot — process.env.NIRVANA_PROJECT_ROOT
  // verbatim, no marker walk — disagrees with paths.js's cwd-walked one, e.g. launched from a
  // project subdirectory). The env var is pinned too, for log-paths.ts/audit.js's readers,
  // which DO re-check process.env on every call. Both restored on `close()` so a host starting
  // several servers in one process never leaks one tenant's pin into the next.
  const previousHarnessLogsDir = process.env.HARNESS_LOGS_DIR;
  const previousMaestroLogsDir = process.env.MAESTRO_LOGS_DIR;
  const previousPathsHarnessLogsDir = paths.HARNESS_LOGS_DIR;
  const previousPathsMaestroLogsDir = paths.MAESTRO_LOGS_DIR;
  if (!isLoopback) {
    const tenantHarnessLogsDir = path.join(projectRoot, ".nirvana", "logs", "harness");
    const tenantMaestroLogsDir = path.join(projectRoot, ".nirvana", "logs", "maestro");
    process.env.HARNESS_LOGS_DIR = tenantHarnessLogsDir;
    process.env.MAESTRO_LOGS_DIR = tenantMaestroLogsDir;
    overridePath("HARNESS_LOGS_DIR", tenantHarnessLogsDir);
    overridePath("MAESTRO_LOGS_DIR", tenantMaestroLogsDir);
    // Retention: configurable (`audit.project_retention_days`, settings-schema.ts), default 365
    // carried over from the declared-but-never-wired HarnessConfigSchema.audit default — not a
    // new policy. Only the served case is auto-rotated here: deleting a laptop owner's own
    // history as a side effect of an unrelated cut is exactly what "do not break the local
    // case" warns against, and the brief's LGPD/filing-deadline scenario is about the served
    // deployment. The owner sets the real value for their obligation via
    // `nrv config set audit.project_retention_days <n> --scope project`; this default is a
    // personal-use number, not a compliance recommendation.
    try {
      const days = resolveSetting("audit.project_retention_days", settingsResolveOptions()).value as number;
      const { rotate } = createRequire(import.meta.url)("../audit.js");
      const { deleted } = rotate(days);
      if (deleted.length) settingsAudit("x_retention_rotated", { retention_days: days, deleted_count: deleted.length });
    } catch (error) { console.error(`[glance] retention rotation skipped (${(error as Error).message})`); }
  }

  // Write PID file (auto-cleanup on exit)
  try {
    fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
    fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port, url, started_at: STARTED_AT }, null, 2));
  } catch {}

  const server = Bun.serve({
    port,
    // Loopback by default: the cockpit (with actions) stays restricted to this machine, never
    // exposed to the LAN unless `--host` says so explicitly (see `isLoopback` above).
    hostname: host,
    async fetch(req) {
      bumpActivity();
      // Authentication boundary = the bind host, not a separate flag: a served instance (any
      // non-loopback host) refuses every request — API, static assets, SSE, everything — until
      // it carries a valid credential. `authenticate()` is the exact function `nrv serve`'s job
      // API already gates on; a key only clears this check when minted with `--glance`
      // (`ApiKeyRecord.glance`, additive field in serve/auth.ts) — a job-API key does not
      // silently become a cockpit key. Read vs. write inside Glance stays governed by the
      // existing per-process `allowActions` (`--read-only`) flag, not per-key: Glance is one
      // operator's own cockpit, not a multi-caller API, so a single access bit plus the
      // existing process-level flag is enough; per-key read/write scoping is cut 7's problem,
      // where many distinct external callers actually need different grants.
      // Browser boundary: on loopback the only credential is being on this machine, and every
      // page open in the person's browser is on this machine too. A request that names another
      // host is DNS rebinding (a foreign domain resolving to 127.0.0.1), refused before any
      // route, reads included. A write must come from this cockpit's own origin, or from no
      // browser at all (no Origin header), and a body must be JSON: a cross-site form or a
      // no-cors fetch cannot send that without a CORS preflight, which Glance never grants.
      if (isLoopback) {
        const refused = browserBoundary(req, port);
        if (refused) return refused;
      }
      if (!isLoopback) {
        const key = authenticateApiKey(req);
        if (!key || !key.glance) {
          return problem(401, "Unauthorized", "this Glance instance is bound beyond localhost; Authorization: Bearer <token from `nrv serve keygen --glance`> is required");
        }
      }
      const u = new URL(req.url);
      const p = u.pathname;

      // Canonical project control plane. Legacy routes below remain available
      // as read fallbacks while callers migrate projection by projection.
      if (p.startsWith("/api/v1/")) {
        if (req.method !== "GET") {
          const denied = writeAuthorized(req);
          if (denied) return denied;
        }
        if (p === "/api/v1/projects" && req.method === "GET") {
          const inspection = projectInspection();
          // `missing` means the root this Glance serves is not on disk: nothing was
          // inspected, so neither list was measured and both answer `null`. A
          // `directory` or a `legacy` root WAS inspected and holds no canonical
          // project, which is a real zero and stays `[]`.
          if (inspection.kind === "missing") return json({ projects: null, legacy: null });
          return json({ projects: inspection.kind === "project" ? [inspection.project] : [], legacy: inspection.kind === "legacy" ? [inspection.plan] : [] });
        }
        if (p === "/api/v1/capabilities" && req.method === "GET") {
          return json({ permissions: {
            "project.read": true, "conversation.read": true, "run.read": true,
            "project.create": opts.allowActions, "project.adopt": opts.allowActions,
            "conversation.write": opts.allowActions, "run.prepare": opts.allowActions,
            "tool.execute.shell": false,
          } });
        }
        if (p === "/api/v1/projects/plan" && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          if (body.relative_root && (path.isAbsolute(body.relative_root) || body.relative_root.includes(".."))) return problem(400, "Invalid path", "relative_root must be confined to the Glance workspace");
          const root = currentProjectRoot();
          const target = path.resolve(root, body.relative_root || ".");
          if (target !== root && !target.startsWith(root + path.sep)) return problem(400, "Invalid path", "project path escapes the workspace");
          return json(projectService.planCreate({ projectRoot: target, displayName: body.display_name, scope: body.scope, orchestrationMode: body.orchestration_mode }));
        }
        if (p === "/api/v1/projects" && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          const relative = body.relative_root || ".";
          if (path.isAbsolute(relative) || relative.includes("..")) return problem(400, "Invalid path", "relative_root must be confined to the Glance workspace");
          const project = projectService.create({ projectRoot: path.resolve(currentProjectRoot(), relative), displayName: body.display_name, scope: body.scope, orchestrationMode: body.orchestration_mode }, body.plan_hash);
          return json(project, 201);
        }
        if (p === "/api/v1/projects:adopt" && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          if (!body.plan_hash) return problem(400, "Missing plan hash", "Adoption requires a preview plan_hash");
          const project = projectService.adopt({ projectRoot: currentProjectRoot(), displayName: body.display_name, scope: body.scope, orchestrationMode: body.orchestration_mode }, body.plan_hash);
          return json(project, 201);
        }
        const projectMatch = p.match(/^\/api\/v1\/projects\/(prj_[A-Za-z0-9-]+)$/);
        if (projectMatch && req.method === "GET") {
          const inspection = projectInspection();
          return inspection.kind === "project" && inspection.project?.project_id === projectMatch[1] ? json(inspection.project) : notFound("project not found");
        }
        const conversationsMatch = p.match(/^\/api\/v1\/projects\/(prj_[A-Za-z0-9-]+)\/conversations$/);
        if (conversationsMatch && req.method === "GET") return json({ conversations: conversationService().list(conversationsMatch[1]) });
        if (conversationsMatch && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          return json(conversationService().create(conversationsMatch[1], body.title), 201);
        }
        const conversationMatch = p.match(/^\/api\/v1\/conversations\/(cnv_[A-Za-z0-9-]+)$/);
        if (conversationMatch && req.method === "GET") {
          const conversation = conversationService().get(conversationMatch[1]);
          if (!conversation) return notFound("conversation not found");
          const active = maestroTurns().activeFor(conversationMatch[1]);
          return json({ ...conversation, session: sessionPayload(conversation), active_turn: active ? turnPayload(active) : null, messages: conversationService().messages(conversationMatch[1]) });
        }
        const turnMatch = p.match(/^\/api\/v1\/conversations\/(cnv_[A-Za-z0-9-]+)\/turns\/(trn_[A-Za-z0-9-]+)(\/events|:cancel)?$/);
        if (turnMatch) {
          const turn = maestroTurns().get(turnMatch[2]);
          if (!turn || turn.conversation_id !== turnMatch[1]) return notFound("turn not found");
          if (turnMatch[3] === ":cancel" && req.method === "POST") {
            const body = await req.json().catch(() => ({})) as any;
            if (body.project_id !== turn.project_id) return problem(400, "Invalid project", "project_id must name the turn's project");
            const result = maestroTurns().cancel(turn.project_id, turn.turn_id);
            return result.accepted ? json(result, 202) : problem(409, "Cancellation not accepted", `Turn state is ${result.state}`);
          }
          if (turnMatch[3] === "/events" && req.method === "GET") return streamTurnEvents(req, turn.turn_id);
          if (!turnMatch[3] && req.method === "GET") return json(turnPayload(turn));
        }
        const messagesMatch = p.match(/^\/api\/v1\/conversations\/(cnv_[A-Za-z0-9-]+)\/messages$/);
        if (messagesMatch && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          if (!validId(body.project_id || "", "prj")) return problem(400, "Invalid project", "project_id is required");
          try {
            const idempotencyKey = req.headers.get("idempotency-key")!;
            const messageId = `msg_${createHash("sha256").update(`${messagesMatch[1]}:${idempotencyKey}`).digest("hex").slice(0, 24)}`;
            const message = conversationService().append({ conversationId: messagesMatch[1], projectId: body.project_id, role: body.role || "user", content: body.content || "", runId: body.run_id, messageId });
            if ((body.role || "user") === "user" && body.prepare_run !== false) {
              const inspection = projectInspection();
              if (inspection.kind !== "project" || inspection.project?.project_id !== body.project_id) return problem(409, "Project not adopted", "Canonical dispatch requires an adopted project");
              // `mode: "run"` keeps the Run path (API clients); `"turn"`, the default and what the UI
              // sends, makes the Message one turn of the project's runtime session.
              if (body.mode === "run") {
                const receipt = await agentXQueue().submit({ projectId: body.project_id, conversationId: messagesMatch[1], messageId: message.message_id,
                  brief: message.content, projectRoot: currentProjectRoot(), idempotencyKey });
                return json({ message: receipt.message, run: receipt.run, queued: receipt.queued, capability: receipt.capability }, receipt.queued ? 202 : 200);
              }
              const receipt = maestroTurns().submit({ projectId: body.project_id, conversationId: messagesMatch[1], messageId: message.message_id, prompt: message.content });
              const queued = receipt.turn.state !== "unavailable";
              return json({ message, turn: turnPayload(receipt.turn), session: { ...receipt.session, resume_command: sessionPayload(receipt.session).resume_command },
                queued, events_url: queued ? turnPayload(receipt.turn).events_url : null }, queued ? 202 : 200);
            }
            return json({ message }, 201);
          }
          catch (error) { return problem(409, "Message rejected", (error as Error).message); }
        }
        if (p === "/api/v1/runs" && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          if (!validId(body.project_id || "", "prj")) return problem(400, "Invalid project", "project_id is required");
          const runId = body.run_id || `run_${crypto.randomUUID()}`;
          const target = body.target;
          if (!target || !["business", "squad", "agent-x"].includes(target.kind)) return problem(400, "Invalid target", "A typed target is required");
          const run = createKernelRun(kernelService(), { projectId: body.project_id, runId, traceId: body.trace_id || runId, conversationId: body.conversation_id, planId: body.plan_id || `plan_${crypto.randomUUID()}`, target, policySnapshotRef: body.policy_snapshot_ref || "active", actor: { kind: "control-plane", id: "glance" }, correlationId: `cor_${crypto.randomUUID()}`, idempotencyKey: req.headers.get("idempotency-key")! });
          return json(run, 201);
        }
        const runMatch = p.match(/^\/api\/v1\/runs\/(run_[A-Za-z0-9-]+)$/);
        if (runMatch && req.method === "GET") {
          const projectId = u.searchParams.get("project_id") || "";
          const run = validId(projectId, "prj") ? getKernelRun(kernelService(), projectId, runMatch[1]) : null;
          return run ? json(run) : notFound("run not found");
        }
        const cancelMatch = p.match(/^\/api\/v1\/runs\/(run_[A-Za-z0-9-]+):cancel$/);
        if (cancelMatch && req.method === "POST") {
          const body = await req.json().catch(() => ({})) as any;
          if (!validId(body.project_id || "", "prj")) return problem(400, "Invalid project", "project_id is required");
          const result = agentXQueue().cancel(body.project_id, cancelMatch[1]);
          return result.accepted ? json(result, 202) : problem(result.state === "not_found" ? 404 : 409, "Cancellation not accepted", `Run state is ${result.state}`);
        }
        const gauntletMatch = p.match(/^\/api\/v1\/runs\/(run_[A-Za-z0-9-]+)\/gauntlet$/);
        if (gauntletMatch && req.method === "GET") {
          const projectId = u.searchParams.get("project_id") || "";
          if (!validId(projectId, "prj") && !isSafeId(projectId)) return problem(400, "Invalid project", "project_id is required");
          const projection = getGauntlet(kernelService(), projectId, gauntletMatch[1]);
          return projection ? json({ projection,
            candidates: listCandidateRevisions(kernelService(), projectId, gauntletMatch[1]),
            scorecards: listScorecards(kernelService(), projectId, gauntletMatch[1]) }) : notFound("gauntlet run not found");
        }
        const multiTargetMatch = p.match(/^\/api\/v1\/runs\/(run_[A-Za-z0-9-]+)\/multi-target$/);
        if (multiTargetMatch && req.method === "GET") {
          const projectId = u.searchParams.get("project_id") || "";
          if (!validId(projectId, "prj") && !isSafeId(projectId)) return problem(400, "Invalid project", "project_id is required");
          if (!getKernelRun(kernelService(), projectId, multiTargetMatch[1])) return notFound("run not found");
          return json({ projection: projectMultiTargetRun(kernelService(), projectId, multiTargetMatch[1]) });
        }
        const eventsMatch = p.match(/^\/api\/v1\/projects\/(prj_[A-Za-z0-9-]+)\/events$/);
        if (eventsMatch && req.method === "GET") {
          const after = Math.max(0, Number(u.searchParams.get("after") || "0"));
          const limit = Math.min(500, Math.max(1, Number(u.searchParams.get("limit") || "100")));
          const events = listKernelEvents(kernelService(), eventsMatch[1], after).slice(0, limit);
          return json({ events, next_cursor: events.at(-1)?.sequence || after });
        }
        const streamMatch = p.match(/^\/api\/v1\/projects\/(prj_[A-Za-z0-9-]+)\/stream$/);
        if (streamMatch && req.method === "GET") {
          let cursor = Math.max(0, Number(req.headers.get("last-event-id") || u.searchParams.get("after") || "0"));
          let timer: ReturnType<typeof setInterval>;
          const stream = new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              const pump = () => {
                for (const event of listKernelEvents(kernelService(), streamMatch[1], cursor)) {
                  controller.enqueue(encoder.encode(`id: ${event.sequence}\nevent: timeline\ndata: ${JSON.stringify(event)}\n\n`));
                  cursor = event.sequence;
                }
                controller.enqueue(encoder.encode(": heartbeat\n\n"));
              };
              pump(); timer = setInterval(pump, 1000);
            },
            cancel() { clearInterval(timer); },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive" } });
        }
        // Settings: GET the schema with the effective value, origin and lock of every key;
        // PUT { value, scope } sets one key in the file of `scope`; DELETE ?scope= unsets it.
        if (p === "/api/v1/settings" && req.method === "GET") {
          const projectId = u.searchParams.get("project_id");
          if (projectId !== null) {
            const inspection = projectInspection();
            if (inspection.kind !== "project" || inspection.project?.project_id !== projectId) return problem(404, "Project not found", "project_id does not name the project this Glance serves");
          }
          try { return json(settingsPayload()); } catch (error) { return settingsProblem(error); }
        }
        const settingMatch = p.match(/^\/api\/v1\/settings\/([A-Za-z0-9_.-]+)$/);
        if (settingMatch && (req.method === "PUT" || req.method === "DELETE")) {
          const key = settingMatch[1];
          try { requireSpec(key); } catch (error) { return settingsProblem(error); }
          const body = req.method === "PUT" ? await req.json().catch(() => null) as any : null;
          if (req.method === "PUT" && (!body || typeof body !== "object" || body.value === undefined)) return problem(400, "Missing value", "PUT /api/v1/settings/<key> requires a JSON body { value, scope }");
          const scope = settingScope(req.method === "PUT" ? body.scope : u.searchParams.get("scope"));
          if (!scope) return problem(400, "Invalid scope", "scope must be project or global");
          const fingerprint = req.method === "PUT" ? `PUT ${key} ${JSON.stringify({ value: body.value, scope })}` : `DELETE ${key} ${scope}`;
          return settingsWrite(req, fingerprint, () => {
            try {
              const options = { ...settingsResolveOptions(), scope, audit: settingsAudit };
              const change = req.method === "PUT" ? setSetting(key, body.value, options) : unsetSetting(key, options);
              followSettingChange(change);
              return json({ ...change, effective: settingValueView(resolveSetting(key, settingsResolveOptions())) });
            } catch (error) { return settingsProblem(error); }
          });
        }
        // The admission gate, read-only. It runs in a CHILD PROCESS with a
        // wall-clock timeout, never in this event loop: a verify over a squad
        // with 600 workflow steps is tens of milliseconds of synchronous fs
        // work, and the cockpit is single-threaded — one slow entity would
        // freeze every other panel while it ran. The child also means a crash
        // in a kind module is a 502, not a dead server.
        const verifyMatch = p.match(/^\/api\/v1\/verify\/(squad|business|mind-clone)\/([A-Za-z0-9][A-Za-z0-9._-]*)$/);
        if (verifyMatch && req.method === "GET") return await verifyRead(verifyMatch[1], verifyMatch[2]);
        if (verifyMatch) return methodNotAllowed();

        return notFound("control-plane route not found");
      }

      // ─── Project-scope filter (?project=<absolute_path>) ────────────────
      // Frontend sends this on Agents/Runs/Cost/Memory/Activity when the user
      // toggles the "Project" pill. Squads/Businesses/Mind-clones IGNORE it
      // (those are always global capability libraries).
      // The filter normalises "/" and "-" because Claude Code transcripts
      // encode paths as dir names with "-" as separator, which our importer
      // turns back into "/", losing the original dashes.
      const projectParam = (u.searchParams.get("project") || "").trim();
      const normalizePath = (s: string) =>
        s.toLowerCase().replace(/[\\/_\-]+/g, "/").replace(/^\/+|\/+$/g, "");
      const projectRootN = projectParam ? normalizePath(projectParam) : "";

      const eventMatchesProject = (ev: any): boolean => {
        if (!projectRootN) return true;
        if (ev.cwd) {
          const cwd = String(ev.cwd).replace(/\/+$/, "");
          if (cwd === projectParam || cwd.startsWith(projectParam + "/")) return true;
        }
        if (ev.project_id) {
          const pidN = normalizePath(String(ev.project_id));
          if (pidN === projectRootN || pidN.startsWith(projectRootN + "/")) return true;
        }
        // Business/squad/agent-x dispatches (brief-business.ts / brief-squad.ts /
        // dispatch.ts) have no "cwd" and their project_id IS the trace_id, not a
        // filesystem path — so neither check above ever matches them, and every
        // dispatch this project ever ran disappeared from its own Runs tab.
        // outputs_dir/outputs_root would be the ideal filesystem signal, but in
        // practice the emitters don't stamp it on every event. business_slug /
        // squad_name / target are the fields ONLY a dispatch sets (a plain
        // interactive-session event never has them) — trusting those is narrow
        // enough to still exclude a genuinely different project's session (e.g.
        // one the importer misfiled into this project's own log by running from
        // the wrong cwd), which carries none of these fields either.
        if (ev.outputs_dir || ev.outputs_root) {
          const outN = normalizePath(String(ev.outputs_dir || ev.outputs_root));
          if (outN === projectRootN || outN.startsWith(projectRootN + "/")) return true;
        }
        if (ev.business_slug || ev.squad_name || ev.target) return true;
        return false;
      };
      const filterEventsByProject = (events: any[]): any[] => {
        if (!projectRootN) return events;
        return (events || []).filter(eventMatchesProject);
      };

      // ─── Observability (Fase 2 — nirvana-evolution) ───
      // /observability             — HTML page
      // /api/observability/traces  — JSON
      // /api/observability/traces/:id, /anomalies, /dashboards/*
      try {
        const obs = await handleObservabilityRoute(req, u);
        if (obs) return obs;
      } catch (e) {
        return new Response(JSON.stringify({ error: "observability_handler_failed", message: (e as Error).message }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      }

      // ─── ACTION endpoints (POST) — gated by --allow-actions ───
      if (req.method === "POST" && p.startsWith("/api/actions/")) {
        if (p === "/api/actions/chat-shell") {
          return problem(404, "Unsupported command", "The browser control plane does not expose arbitrary shell execution");
        }
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable", action: p }, 403);
        }
        if (p === "/api/actions/switch-project") return await handleSwitchProject(req, isLoopback);
        return handleAction(req, p, opts);
      }

      // ─── Setup endpoints — gated by --allow-actions ───
      if (p === "/api/setup/status") {
        const scope = getScope();
        const cwd = process.env.NIRVANA_PROJECT_ROOT || process.cwd();
        const projectDir = scope.projectRoot || cwd;
        const hasNirvana = fs.existsSync(path.join(projectDir, ".nirvana"));
        const hasEnv = fs.existsSync(path.join(projectDir, ".env"));
        const localSquads = fs.existsSync(path.join(projectDir, ".nirvana", "squads"))
          ? fs.readdirSync(path.join(projectDir, ".nirvana", "squads")).filter(x => !x.startsWith("."))
          : [];
        const localBusinesses = fs.existsSync(path.join(projectDir, ".nirvana", "businesses"))
          ? fs.readdirSync(path.join(projectDir, ".nirvana", "businesses")).filter(x => !x.startsWith("."))
          : [];
        const localMindClones = fs.existsSync(path.join(projectDir, ".nirvana", "mind-clones"))
          ? fs.readdirSync(path.join(projectDir, ".nirvana", "mind-clones")).filter(x => !x.startsWith("."))
          : [];
        return json({
          project_root: projectDir,
          scope_mode: scope.mode,
          has_nirvana: hasNirvana,
          has_env: hasEnv,
          local: {
            squads: localSquads,
            businesses: localBusinesses,
            "mind-clones": localMindClones,
          },
          mind_clones_diagnostic: diagnoseMindClones(),
        });
      }

      if (req.method === "POST" && p === "/api/setup/init") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        try {
          const body = await req.json().catch(() => ({})) as any;
          const targetDir = body.target_dir || process.env.NIRVANA_PROJECT_ROOT || process.cwd();
          const scope = body.scope || "global";
          const initScript = path.join(SKILLS_ROOT, "_shared", "scripts", "init-project.ts");
          const args = ["run", initScript, targetDir];
          if (scope === "project" || scope === "merge") args.push(`--scope=${scope}`);
          const result = await new Promise<any>((resolve) => {
            const child = require("child_process").spawn("bun", args, {
              windowsHide: true,
              env: { ...process.env },
              stdio: ["ignore", "pipe", "pipe"],
            });
            let stdout = "", stderr = "";
            child.stdout?.on("data", (d: Buffer) => { stdout += d.toString(); });
            child.stderr?.on("data", (d: Buffer) => { stderr += d.toString(); });
            child.on("close", (code: number) => resolve({ code, stdout, stderr }));
          });
          return json({
            ok: result.code === 0,
            target_dir: targetDir,
            scope,
            stdout: result.stdout?.slice(-2000),
            stderr: result.stderr?.slice(-1000),
          }, result.code === 0 ? 200 : 500);
        } catch (e: any) {
          return json({ error: e.message }, 500);
        }
      }

      // Validate one or all mind-clones through the admission gate
      // (skills/_shared/lib/verify — the same criteria `nrv validate
      // mind-clone` applies). The response keeps `ok`, `errors` and
      // `warnings` and gains `findings`; a clone the gate cannot resolve as a
      // directory falls back to the legacy flat persona file.
      //
      // GET /api/mind-clones/validate?slug=alex-hormozi[&cat=01-marketing-copy-vendas]
      //   → one clone
      // GET /api/mind-clones/validate-all
      //   → batch audit; {total, ok, failed, results: [{cat, slug, ok, errors, warnings, findings}]}
      if (p === "/api/mind-clones/validate" && req.method === "GET") {
        const cat = u.searchParams.get("cat") || "";
        const slug = u.searchParams.get("slug") || "";
        if (!slug) return json({ error: "the slug query param is required" }, 400);
        if (!isFolderName(slug) || (cat && !isFolderName(cat))) return json({ error: "slug and cat are folder names of the library, never a path" }, 400);
        const dir = mindCloneModule.resolveDir(cat ? path.join(paths.DNA_LIBRARY, cat, slug) : slug)
          ?? mindCloneModule.resolveDir(path.join(paths.DNA_LIBRARY, slug));
        if (!dir) {
          // legacy flat persona file, the only shape the old route knew
          const filePath = path.join(paths.DNA_LIBRARY, cat, `${slug}.md`);
          if (!fs.existsSync(filePath)) return json({ error: `unknown mind-clone: ${slug}` }, 404);
          const v = validateMindCloneFile(filePath);
          return json({ cat, slug, path: filePath, ...v, findings: [] });
        }
        try {
          const r = await verifyEntity("mind-clone", dir, { retrieval: false, stateDir: null });
          return json({ cat: cat || path.basename(path.dirname(dir)), slug, path: dir, ...gateIssues(r), findings: r.findings, verdict: r.verdict, debt: r.summary.debt });
        } catch (e: any) {
          return json({ error: e?.message ?? String(e) }, 500);
        }
      }
      if (p === "/api/mind-clones/validate-all" && req.method === "GET") {
        const root = paths.DNA_LIBRARY;
        if (!fs.existsSync(root)) return json({ total: 0, ok: 0, failed: 0, results: [] });
        // Self-retrieval is off: it would build a BM25 index over the whole
        // library inside one request. `nrv validate mind-clone --all` covers it.
        const batch = await verifyAll("mind-clone", { roots: [root], retrieval: false, stateDir: null, emit: null });
        const results = batch.reports.map((r) => {
          const g = gateIssues(r);
          return {
            cat: path.dirname(r.dir) === root ? "" : path.basename(path.dirname(r.dir)),
            slug: r.slug,
            ok: g.ok,
            error_count: g.errors.length,
            warning_count: g.warnings.length,
            errors: g.errors.slice(0, 3),  // truncate for response size
            findings: r.findings.filter(f => !f.baselined && f.severity !== "info").slice(0, 8),
          };
        });
        return json({
          total: results.length,
          ok: batch.summary.admitted,
          failed: batch.summary.rejected,
          debt: batch.summary.debt,
          results,
        });
      }

      // List assets from the GLOBAL roots (~/squads, ~/businesses, ~/businesses/_library/dna),
      // regardless of the active NIRVANA_SCOPE. Used by Setup mode to show what can
      // be copied into the project. Marks each item with `local: true` when it
      // already exists in the target project's .nirvana/.
      if (p === "/api/setup/source" && req.method === "GET") {
        const kind = u.searchParams.get("kind") || "";
        const scope = getScope();
        const projectDir = scope.projectRoot || process.cwd();
        const localOf = (sub: string) => {
          const dir = path.join(projectDir, ".nirvana", sub);
          if (!fs.existsSync(dir)) return new Set<string>();
          try { return new Set(fs.readdirSync(dir).filter(x => !x.startsWith("."))); }
          catch { return new Set<string>(); }
        };
        // For mind-clones we need per-file presence, not per-category. Build a Set of
        // "<category>/<baseSlug>" keys that exist in .nirvana/mind-clones/<cat>/<base>.md
        // Build "<category>/<slug>" keys for clones that already exist in
        // .nirvana/mind-clones/. Recognises BOTH legacy flat files and the
        // canonical directory format (matches listMindClones() shape).
        const localMindCloneSet = (() => {
          const root = path.join(projectDir, ".nirvana", "mind-clones");
          const out = new Set<string>();
          if (!fs.existsSync(root)) return out;
          const isCanonicalDir = (p: string): boolean =>
            fs.existsSync(path.join(p, "MANIFEST.yaml"))
            || fs.existsSync(path.join(p, "manifest.yaml"));
          try {
            for (const top of fs.readdirSync(root).filter(x => !x.startsWith("."))) {
              const topPath = path.join(root, top);
              try {
                if (!fs.statSync(topPath).isDirectory()) continue;
              } catch { continue; }
              // Top-level persona (canonical) → key "_root/<persona>"
              if (isCanonicalDir(topPath)) {
                out.add(`_root/${top}`);
                continue;
              }
              // Otherwise top is a category — walk one deeper
              try {
                for (const entry of fs.readdirSync(topPath).filter(x => !x.startsWith("."))) {
                  const entryPath = path.join(topPath, entry);
                  let isDir = false;
                  try { isDir = fs.statSync(entryPath).isDirectory(); } catch { continue; }
                  if (isDir) {
                    if (isCanonicalDir(entryPath)) out.add(`${top}/${entry}`);
                  } else if (entry.endsWith(".md")) {
                    // strip locale variants (foo.en.md → foo.md key)
                    const base = entry.replace(/\.[a-z]{2}(?:-[A-Z]{2})?\.md$/, ".md").replace(/\.md$/, "");
                    out.add(`${top}/${base}`);
                  }
                }
              } catch {}
            }
          } catch {}
          return out;
        })();
        if (kind === "squads") {
          const root = paths.SQUADS_DIR;
          const localSet = localOf("squads");
          if (!fs.existsSync(root)) return json({ items: [] });
          const reg = (() => { try { return JSON.parse(fs.readFileSync(paths.SQUADS_REGISTRY_PATH, "utf8")); } catch { return { squads: {} }; } })();
          const items = fs.readdirSync(root).filter(x => !x.startsWith(".") && fs.statSync(path.join(root, x)).isDirectory()).map(slug => {
            const m = reg.squads?.[slug] || {};
            return { slug, source: "global", local: localSet.has(slug), capabilities: m.capabilities ?? [], domains: m.domains ?? [] };
          }).sort((a, b) => a.slug.localeCompare(b.slug));
          return json({ items });
        }
        if (kind === "businesses") {
          const root = paths.BUSINESSES_DIR;
          const localSet = localOf("businesses");
          if (!fs.existsSync(root)) return json({ items: [] });
          const reg = (() => { try { return JSON.parse(fs.readFileSync(paths.BUSINESSES_REGISTRY_PATH, "utf8")); } catch { return { businesses: {} }; } })();
          const items = fs.readdirSync(root).filter(x => !x.startsWith(".") && !x.startsWith("_") && fs.statSync(path.join(root, x)).isDirectory()).map(slug => {
            const m = reg.businesses?.[slug] || {};
            return { slug, source: "global", local: localSet.has(slug), team_size: m.team_size, domain: m.domain };
          }).sort((a, b) => a.slug.localeCompare(b.slug));
          return json({ items });
        }
        if (kind === "mind-clones") {
          const root = paths.DNA_LIBRARY;
          if (!fs.existsSync(root)) return json({ items: [] });
          // Canonical-aware walker: handles both
          //   <root>/<category>/<persona>/MANIFEST.yaml  (canonical, categorized)
          //   <root>/<persona>/MANIFEST.yaml             (canonical, top-level persona → _root)
          //   <root>/<category>/<slug>.md                (legacy flat)
          // Mirrors listMindClones() from data-loader.ts so setup mode sees
          // the same library the rest of Glance does (391 entries, not 1).
          const isCanonicalDir = (p: string): boolean =>
            fs.existsSync(path.join(p, "MANIFEST.yaml"))
            || fs.existsSync(path.join(p, "manifest.yaml"));
          const items: any[] = [];
          const seen = new Set<string>();
          const LOCALE_RE = /\.[a-z]{2}(?:-[A-Z]{2})?\.md$/;
          for (const top of fs.readdirSync(root).filter(x => !x.startsWith("."))) {
            const topPath = path.join(root, top);
            let topIsDir = false;
            try { topIsDir = fs.statSync(topPath).isDirectory(); } catch { continue; }
            if (!topIsDir) continue;
            // Case A — top-level persona (canonical): <root>/<persona>/...
            if (isCanonicalDir(topPath)) {
              const key = `_root/${top}`;
              if (!seen.has(key)) {
                seen.add(key);
                items.push({
                  slug: top, category: "_root", source: "global",
                  format: "canonical",
                  local: localMindCloneSet.has(key),
                });
              }
              continue;
            }
            // Case B — top is a category, walk one deeper
            for (const entry of fs.readdirSync(topPath).filter(x => !x.startsWith("."))) {
              const entryPath = path.join(topPath, entry);
              let entryIsDir = false;
              try { entryIsDir = fs.statSync(entryPath).isDirectory(); } catch { continue; }
              if (entryIsDir) {
                if (!isCanonicalDir(entryPath)) continue;
                const key = `${top}/${entry}`;
                if (seen.has(key)) continue;
                seen.add(key);
                items.push({
                  slug: entry, category: top, source: "global",
                  format: "canonical",
                  local: localMindCloneSet.has(key),
                });
              } else if (entry.endsWith(".md") && !LOCALE_RE.test(entry)) {
                const slug = entry.replace(/\.md$/, "");
                const key = `${top}/${slug}`;
                if (seen.has(key)) continue;
                seen.add(key);
                items.push({
                  slug, category: top, source: "global",
                  format: "flat",
                  local: localMindCloneSet.has(key),
                });
              }
            }
          }
          items.sort((a, b) => (a.category + a.slug).localeCompare(b.category + b.slug));
          return json({ items });
        }
        return json({ error: "kind must be squads | businesses | mind-clones" }, 400);
      }

      if (req.method === "POST" && p === "/api/setup/estimate") {
        try {
          const body = await req.json() as any;
          const items = Array.isArray(body.items) ? body.items : [];
          const SOURCES: Record<string, string> = {
            squads: paths.SQUADS_DIR,
            businesses: paths.BUSINESSES_DIR,
            "mind-clones": paths.DNA_LIBRARY,
          };
          const byKind: Record<string, { bytes: number; files: number }> = {
            squads: { bytes: 0, files: 0 },
            businesses: { bytes: 0, files: 0 },
            "mind-clones": { bytes: 0, files: 0 },
          };
          const measure = (full: string): { bytes: number; files: number } => {
            try {
              const st = fs.statSync(full);
              if (st.isFile()) return { bytes: st.size, files: 1 };
              if (st.isDirectory()) {
                let bytes = 0, files = 0;
                for (const e of fs.readdirSync(full)) {
                  const sub = measure(path.join(full, e));
                  bytes += sub.bytes; files += sub.files;
                }
                return { bytes, files };
              }
            } catch {}
            return { bytes: 0, files: 0 };
          };
          for (const it of items) {
            const src = SOURCES[it.kind];
            if (!src || !it.slug) continue;
            const m = measure(path.join(src, it.slug));
            if (!byKind[it.kind]) byKind[it.kind] = { bytes: 0, files: 0 };
            byKind[it.kind].bytes += m.bytes;
            byKind[it.kind].files += m.files;
          }
          const totalBytes = Object.values(byKind).reduce((s, k) => s + k.bytes, 0);
          const totalFiles = Object.values(byKind).reduce((s, k) => s + k.files, 0);
          return json({ ok: true, totalBytes, totalFiles, byKind });
        } catch (e: any) {
          return json({ error: e.message }, 500);
        }
      }

      if (req.method === "POST" && p === "/api/setup/copy-stream") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        const body = await req.json().catch(() => ({})) as any;
        const targetDir = body.target_dir || process.env.NIRVANA_PROJECT_ROOT || process.cwd();
        const items = Array.isArray(body.items) ? body.items : [];
        const overwrite = !!body.overwrite;
        if (!fs.existsSync(targetDir) || items.length === 0) {
          return json({ error: !fs.existsSync(targetDir) ? `target_dir does not exist: ${targetDir}` : "items[] required" }, 400);
        }
        const SOURCES: Record<string, string> = {
          squads: paths.SQUADS_DIR,
          businesses: paths.BUSINESSES_DIR,
          "mind-clones": paths.DNA_LIBRARY,
        };
        const TARGET_SUB: Record<string, string> = {
          squads: ".nirvana/squads",
          businesses: ".nirvana/businesses",
          "mind-clones": ".nirvana/mind-clones",
        };
        const stream = new ReadableStream({
          async start(controller) {
            const enc = new TextEncoder();
            const send = (obj: unknown) => controller.enqueue(enc.encode(`data: ${JSON.stringify(obj)}\n\n`));
            let ok = 0, failed = 0;
            for (const it of items) {
              const { kind, slug } = it;
              if (!SOURCES[kind] || !slug) {
                send({ type: "item", kind, slug, ok: false, error: "invalid kind or slug" });
                failed++; continue;
              }
              const r = copyAsset({
                kind, slug,
                sourceRoot: SOURCES[kind],
                targetSub: TARGET_SUB[kind],
                targetDir,
                overwrite,
              });
              send({ type: "item", kind, slug, ...r });
              if (r.ok) ok++; else failed++;
            }
            // Re-index (best-effort, silent)
            const reindex = (script: string) => new Promise<void>((resolve) => {
              require("child_process").spawn("bun", ["run", path.join(SKILLS_ROOT, script)], {
                windowsHide: true,
                env: { ...process.env, NIRVANA_PROJECT_ROOT: targetDir, NIRVANA_SCOPE: "project" },
                stdio: "ignore",
              }).on("close", () => resolve()).on("error", () => resolve());
            });
            await Promise.all([reindex("squads/scripts/index-squads.ts"), reindex("businesses/scripts/index-businesses.ts")]);
            send({ type: "done", summary: { ok, failed, total: items.length } });
            controller.close();
          },
        });
        return new Response(stream, {
          headers: {
            "Content-Type": "text/event-stream",
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
          },
        });
      }

      if (req.method === "POST" && p === "/api/setup/copy-batch") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        try {
          const body = await req.json() as any;
          const targetDir = body.target_dir || process.env.NIRVANA_PROJECT_ROOT || process.cwd();
          if (!fs.existsSync(targetDir)) {
            return json({ error: `target_dir does not exist: ${targetDir}` }, 400);
          }
          const items = Array.isArray(body.items) ? body.items : [];
          if (items.length === 0) {
            return json({ error: "items[] required: [{kind, slug}, ...]" }, 400);
          }
          const SOURCES: Record<string, string> = {
            squads: paths.SQUADS_DIR,
            businesses: paths.BUSINESSES_DIR,
            "mind-clones": paths.DNA_LIBRARY,
          };
          const TARGET_SUB: Record<string, string> = {
            squads: ".nirvana/squads",
            businesses: ".nirvana/businesses",
            "mind-clones": ".nirvana/mind-clones",
          };
          const results: any[] = [];
          for (const it of items) {
            const kind = it.kind;
            const slug = it.slug;
            if (!SOURCES[kind] || !slug) {
              results.push({ kind, slug, ok: false, error: "invalid kind or slug" });
              continue;
            }
            const r = copyAsset({
              kind, slug,
              sourceRoot: SOURCES[kind],
              targetSub: TARGET_SUB[kind],
              targetDir,
              overwrite: !!body.overwrite,
            });
            results.push({ kind, slug, ...r });
          }
          // Re-index local registries (best-effort) — silent fail
          const reindex = (script: string) => new Promise<void>((resolve) => {
            require("child_process").spawn("bun", ["run", path.join(SKILLS_ROOT, script)], {
              windowsHide: true,
              env: { ...process.env, NIRVANA_PROJECT_ROOT: targetDir, NIRVANA_SCOPE: "project" },
              stdio: "ignore",
            }).on("close", () => resolve()).on("error", () => resolve());
          });
          await Promise.all([
            reindex("squads/scripts/index-squads.ts"),
            reindex("businesses/scripts/index-businesses.ts"),
          ]);
          return json({
            ok: results.every(r => r.ok),
            target_dir: targetDir,
            applied: results.filter(r => r.ok).length,
            failed: results.filter(r => !r.ok).length,
            results,
          });
        } catch (e: any) {
          return json({ error: e.message }, 500);
        }
      }

      // ─── Config (.env) endpoints — read whitelisted keys, write gated by --allow-actions ───
      if (p === "/api/config" && req.method === "GET") {
        const scope = getScope();
        const projectDir = scope.projectRoot || process.cwd();
        const projectEnvPath = path.join(projectDir, ".env");
        const globalEnvPath = path.join(os.homedir(), ".env");
        const projectEntries = readEnvFile(projectEnvPath);
        const globalEntries = readEnvFile(globalEnvPath);
        const projectMap = toMap(projectEntries);
        const globalMap = toMap(globalEntries);
        // The scope lives in no .env: the project's own is in its manifest, and
        // the one for every project is the setting library.scope.
        const ownScope = manifestChoice(projectDir, "scope");
        const everyScope = resolveSetting("library.scope", { projectRoot: null, env: { ...process.env, NIRVANA_SCOPE: "" } });

        const groups = CONFIG_SCHEMA.map(g => ({
          ...g,
          fields: g.fields.map(f => {
            const isScope = f.key === "NIRVANA_SCOPE";
            const projectVal = isScope ? (ownScope ?? projectMap[f.key]) : projectMap[f.key];
            const globalVal = isScope ? (everyScope.source === "global" ? String(everyScope.value) : undefined) : globalMap[f.key];
            const effective = projectVal !== undefined ? projectVal : (globalVal !== undefined ? globalVal : f.default || "");
            const source: "project" | "global" | "default" =
              projectVal !== undefined ? "project" :
              globalVal !== undefined ? "global" : "default";
            return {
              ...f,
              project_value: f.sensitive ? (projectVal ? maskSecret(projectVal) : "") : (projectVal ?? ""),
              global_value: f.sensitive ? (globalVal ? maskSecret(globalVal) : "") : (globalVal ?? ""),
              effective_value: f.sensitive ? (effective ? maskSecret(effective) : "") : effective,
              source,
              has_project: projectVal !== undefined,
              has_global: globalVal !== undefined,
            };
          }),
        }));
        return json({
          project_env_path: projectEnvPath,
          global_env_path: globalEnvPath,
          project_env_exists: fs.existsSync(projectEnvPath),
          global_env_exists: fs.existsSync(globalEnvPath),
          allow_actions: opts.allowActions,
          groups,
        });
      }

      if (p === "/api/config" && req.method === "PUT") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        try {
          const body = await req.json() as any;
          const targetScope: "project" | "global" = body.scope === "global" ? "global" : "project";
          const updates: Record<string, string> = { ...(body.updates || {}) };
          const deletes: string[] = Array.isArray(body.deletes) ? [...body.deletes] : [];

          const scope = getScope();
          const projectDir = scope.projectRoot || process.cwd();
          const filePath = targetScope === "global"
            ? path.join(os.homedir(), ".env")
            : path.join(projectDir, ".env");

          // Validate keys against whitelist
          const invalid: string[] = [];
          for (const k of Object.keys(updates)) if (!isEditableKey(k)) invalid.push(k);
          for (const k of deletes) if (!isEditableKey(k)) invalid.push(k);
          if (invalid.length) {
            return json({ error: `keys not in editable schema: ${invalid.join(", ")}` }, 400);
          }

          // Validate enum values
          for (const [k, v] of Object.entries(updates)) {
            const f = getField(k);
            if (f?.type === "enum" && f.options && !f.options.includes(v)) {
              return json({ error: `${k}: value '${v}' not in allowed [${f.options.join(", ")}]` }, 400);
            }
          }

          const applied: Array<{ key: string; from: string; to: string; action: string }> = [];

          // The scope is the setting library.scope: the project's own goes to
          // its .nirvana/project.yaml and every project's to the global
          // config.yaml, never to a .env and never to process.env (an
          // environment value would outrank both for the rest of this process).
          const scopeUpdate = "NIRVANA_SCOPE" in updates ? updates.NIRVANA_SCOPE : deletes.includes("NIRVANA_SCOPE") ? "" : null;
          delete updates.NIRVANA_SCOPE;
          const scopeDeleteAt = deletes.indexOf("NIRVANA_SCOPE");
          if (scopeDeleteAt >= 0) deletes.splice(scopeDeleteAt, 1);
          if (scopeUpdate !== null) {
            if (targetScope === "project" && projectInspection().kind !== "project") return json({ error: "not a Nirvana project: run `nrv init` first" }, 400);
            const where = { scope: targetScope, projectRoot: projectDir, ignoreEnv: true } as const;
            const done = scopeUpdate ? setSetting("library.scope", scopeUpdate, where) : unsetSetting("library.scope", where);
            applied.push({ key: "NIRVANA_SCOPE", from: String(done.from ?? ""), to: scopeUpdate, action: scopeUpdate ? "set" : "delete" });
          }

          let entries = readEnvFile(filePath);
          const before = toMap(entries);

          for (const [k, v] of Object.entries(updates)) {
            // For sensitive fields, empty string means "leave unchanged"
            const f = getField(k);
            if (f?.sensitive && v === "") continue;
            const from = before[k] ?? "";
            entries = setVar(entries, k, String(v));
            applied.push({ key: k, from: f?.sensitive ? maskSecret(from) : from, to: f?.sensitive ? maskSecret(v) : v, action: "set" });
          }
          for (const k of deletes) {
            const from = before[k] ?? "";
            if (from === "") continue;
            entries = deleteVar(entries, k);
            const f = getField(k);
            applied.push({ key: k, from: f?.sensitive ? maskSecret(from) : from, to: "", action: "delete" });
          }

          if (Object.keys(updates).length || deletes.length) writeEnvFile(filePath, entries, { backup: true });

          // Live-reload: update process.env so resolveScope() and other readers
          // see new values immediately. Without this the running Glance process
          // keeps the values it had when Bun loaded the .env at boot.
          for (const [k, v] of Object.entries(updates)) {
            const f = getField(k);
            if (f?.sensitive && v === "") continue;
            process.env[k] = String(v);
          }
          for (const k of deletes) delete process.env[k];
          // Invalidate paths cache so SQUADS_DIR / NIRVANA_HOME etc are re-derived
          invalidatePathsCache();

          return json({
            ok: true,
            file: filePath,
            scope: targetScope,
            applied,
            applied_count: applied.length,
            restart_required: false,  // values reloaded in-process
            live_reloaded: true,
            backup: filePath + ".bak",
          });
        } catch (e: any) {
          return json({ error: e.message }, 500);
        }
      }

      // ─── Runtime routing rules (USE_* / NOT_USE_*) — dynamic keys, outside the
      //     static whitelist. Each rule is natural language: "USE_CODEX=when generating images".
      //     GET reads them all; PUT writes/deletes (gated by allow-actions).
      const RULE_KEY_RE = /^(NOT_USE|USE)_[A-Z0-9_]+$/;
      if (p === "/api/config/rules" && req.method === "GET") {
        const scope = getScope();
        const projectDir = scope.projectRoot || process.cwd();
        const readRules = (fp: string) => {
          const out: Array<{ key: string; value: string }> = [];
          if (!fs.existsSync(fp)) return out;
          const m = toMap(readEnvFile(fp));
          for (const [k, v] of Object.entries(m)) if (RULE_KEY_RE.test(k) && String(v).trim()) out.push({ key: k, value: String(v) });
          return out;
        };
        return json({
          project: readRules(path.join(projectDir, ".env")),
          global: readRules(path.join(os.homedir(), ".env")),
          // Derived: this list drives the rules editor's runtime picker and the
          // chat runtime override. Hand-written, it had four of the nine the
          // driver ships, so a user on pi/kimi/grok/qwen/opencode could neither
          // write a USE_ rule for their own CLI nor pick it in the UI.
          runtimes: [...listRuntimes().map((r) => r.name), "hermes"],
          // Which of those are actually on this machine. A rule may name a CLI
          // the user plans to install; an OVERRIDE may not — naming a runtime
          // that is not here is refused rather than served by another vendor,
          // so the picker that sets one offers only what is green.
          runtimes_installed: listRuntimes().map((r) => r.name).filter((n) => runtimeAvailable(n)),
          allow_actions: opts.allowActions,
        });
      }
      if (p === "/api/config/rules" && req.method === "PUT") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        try {
          const body = await req.json() as any;
          const targetScope: "project" | "global" = body.scope === "global" ? "global" : "project";
          const updates: Record<string, string> = body.updates || {};
          const deletes: string[] = Array.isArray(body.deletes) ? body.deletes : [];
          // Only valid USE_*/NOT_USE_* keys — never writes outside the pattern.
          const invalid = [...Object.keys(updates), ...deletes].filter(k => !RULE_KEY_RE.test(k));
          if (invalid.length) return json({ error: `invalid rule keys: ${invalid.join(", ")}` }, 400);

          const scope = getScope();
          const projectDir = scope.projectRoot || process.cwd();
          const filePath = targetScope === "global" ? path.join(os.homedir(), ".env") : path.join(projectDir, ".env");
          let entries = readEnvFile(filePath);
          const applied: Array<{ key: string; action: string }> = [];
          for (const [k, v] of Object.entries(updates)) { entries = setVar(entries, k, String(v)); process.env[k] = String(v); applied.push({ key: k, action: "set" }); }
          for (const k of deletes) { entries = deleteVar(entries, k); delete process.env[k]; applied.push({ key: k, action: "delete" }); }
          writeEnvFile(filePath, entries, { backup: true });
          return json({ ok: true, file: filePath, scope: targetScope, applied, applied_count: applied.length, live_reloaded: true, backup: filePath + ".bak" });
        } catch (e: any) {
          return json({ error: e.message }, 500);
        }
      }

      if (p === "/api/config/validate-path" && req.method === "GET") {
        const raw = u.searchParams.get("p") || "";
        const expanded = raw.replace(/^~/, os.homedir()).replace(/\$HOME/g, os.homedir());
        if (!expanded || !path.isAbsolute(expanded)) {
          return json({ ok: true, exists: false, reason: !expanded ? "empty" : "not absolute" });
        }
        try {
          const st = fs.statSync(expanded);
          let entryCount: number | undefined;
          let readable = false;
          if (st.isDirectory()) {
            try { entryCount = fs.readdirSync(expanded).filter(x => !x.startsWith(".")).length; readable = true; } catch {}
          } else if (st.isFile()) {
            try { fs.accessSync(expanded, fs.constants.R_OK); readable = true; } catch {}
          }
          return json({
            ok: true,
            exists: true,
            isDir: st.isDirectory(),
            isFile: st.isFile(),
            readable,
            entryCount,
            resolved: expanded,
          });
        } catch (e: any) {
          return json({ ok: true, exists: false, reason: e.code || "stat_failed" });
        }
      }

      if (p === "/api/config/secret" && req.method === "GET") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        const key = u.searchParams.get("key") || "";
        const scopeQ = (u.searchParams.get("scope") || "project") === "global" ? "global" : "project";
        const f = getField(key);
        if (!f || !f.sensitive) {
          return json({ error: "key is not a sensitive field" }, 400);
        }
        const scope = getScope();
        const projectDir = scope.projectRoot || process.cwd();
        const filePath = scopeQ === "global"
          ? path.join(os.homedir(), ".env")
          : path.join(projectDir, ".env");
        const entries = readEnvFile(filePath);
        const v = getVar(entries, key) ?? "";
        return json({ ok: true, key, scope: scopeQ, value: v });
      }

      if (p === "/api/config/restart" && req.method === "POST") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        // Schedule async exit so the response flushes first; supervisor (or user) restarts.
        setTimeout(() => {
          console.error("[glance] restart requested via /api/config/restart");
          process.exit(0);
        }, 200);
        return json({
          ok: true,
          message: "Glance is shutting down. Restart with: bun ~/.nirvana/skills/harness/scripts/glance.ts --allow-actions",
        });
      }

      // POST decisions (memory append-only) — gated by --allow-actions
      if (req.method === "POST" && p === "/api/decisions") {
        if (!opts.allowActions) {
          return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
        }
        try {
          const body = await req.json() as any;
          if (!body || typeof body !== "object" || !body.decision_id || !body.text) {
            return json({ error: "POST /api/decisions requires {decision_id, text, project_id?, source?, rationale?}" }, 400);
          }
          const r = appendDecision({
            project_id: body.project_id || "_global",
            decision_id: String(body.decision_id),
            text: String(body.text),
            source: body.source || "glance",
            rationale: body.rationale || null,
          });
          return json(r, r.ok ? 201 : 500);
        } catch (e: any) {
          return json({ error: e.message }, 400);
        }
      }

      // POST /api/businesses/:slug/employees — add a new position below reportsTo (gated).
      // Must live above the blanket "non-GET/HEAD -> 405" gate a few lines down, same as
      // every other mutating route on this page.
      if (req.method === "POST") {
        const m = /^\/api\/businesses\/([^/]+)\/employees$/.exec(p);
        if (m) {
          if (!opts.allowActions) return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
          try {
            const body = await req.json() as any;
            if (!body || typeof body !== "object" || !body.role || !body.reportsTo) {
              return json({ error: "POST .../employees requires {role, reportsTo, description?}" }, 400);
            }
            const r = createEmployeeBelow(decodeURIComponent(m[1]), {
              role: String(body.role),
              description: body.description != null ? String(body.description) : undefined,
              reportsTo: String(body.reportsTo),
            });
            return json(r, 201);
          } catch (e: any) { return json({ error: e.message }, 400); }
        }
      }
      // PUT /api/businesses/:slug/employees/:employeeSlug — edit an existing position's
      // title/description/DNA/squads, and reparent (reportsTo) when it names a new manager.
      if (req.method === "PUT") {
        const m = /^\/api\/businesses\/([^/]+)\/employees\/([^/]+)$/.exec(p);
        if (m) {
          if (!opts.allowActions) return json({ error: "actions disabled; restart Glance with --allow-actions to enable" }, 403);
          try {
            const body = await req.json() as any;
            if (!body || typeof body !== "object") return json({ error: "PUT .../employees/:slug requires a JSON body" }, 400);
            const patch: any = {};
            if (body.role !== undefined) patch.role = String(body.role);
            if (body.description !== undefined) patch.description = String(body.description);
            if (body.reportsTo !== undefined) patch.reportsTo = String(body.reportsTo);
            if (body.assignedMindClones !== undefined) patch.assignedMindClones = (Array.isArray(body.assignedMindClones) ? body.assignedMindClones : []).map(String);
            if (body.squadsAuthorized !== undefined) patch.squadsAuthorized = (Array.isArray(body.squadsAuthorized) ? body.squadsAuthorized : []).map(String);
            const r = updateEmployeePosition(decodeURIComponent(m[1]), decodeURIComponent(m[2]), patch);
            return json(r);
          } catch (e: any) { return json({ error: e.message }, 400); }
        }
      }

      // GET on action endpoints (SSE stream + listing)
      if (req.method === "GET" && p.startsWith("/api/actions/")) {
        if (p === "/api/actions/jobs") return json({ jobs: listJobs(), allow_actions: opts.allowActions, mutating_active: isMutatingActive() });
        const m = p.match(/^\/api\/actions\/jobs\/([^/]+)\/stream$/);
        if (m) return streamJobSSE(req, m[1]);
        const m2 = p.match(/^\/api\/actions\/jobs\/([^/]+)$/);
        if (m2) {
          const j = getJob(m2[1]);
          return j ? json(j) : notFound("job not found");
        }
      }

      if (req.method !== "GET" && req.method !== "HEAD") return methodNotAllowed();

      // ─── Static frontend ───
      // no-store on ALL assets: without it the browser serves glance.js/css from
      // cache after an engine update — the classic "I updated but it is still broken"
      // cause. Assets are small and local; always revalidate.
      if (p === "/" || p === "/index.html") {
        // __ASSET_VER__ becomes the boot timestamp: each Glance restart changes
        // the asset URLs (glance.js?v=…), forcing the browser to fetch the new
        // version even with an old cached copy. Shields against the
        // "I restarted Glance but the browser still runs the old JS" case.
        const html = readView("index.html")
          .replace("__GLANCE_THEME__", opts.theme)
          .replaceAll("__ASSET_VER__", assetVersion());
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      const STATIC_ASSETS: Record<string, string> = {
        "/tokens.css": "text/css",
        "/components.css": "text/css",
        "/glance.css": "text/css",
        "/glance.js": "application/javascript",
        "/run-event-labels.js": "application/javascript",
        "/trajectory-card.js": "application/javascript",
        "/settings-panel.js": "application/javascript",
        "/absence.js": "application/javascript",
        "/subsystem-row.js": "application/javascript",
        "/panel-layout.js": "application/javascript",
        "/dag-renderer.js": "application/javascript",
        "/org-chart-renderer.js": "application/javascript",
        "/graph-renderer.js": "application/javascript",
        "/chart-renderer.js": "application/javascript",
        "/awwwards-hero.js": "application/javascript",
        "/agent-swimlane-renderer.js": "application/javascript",
        "/agent-workspace-renderer.js": "application/javascript",
      };
      if (STATIC_ASSETS[p]) {
        return new Response(readView(p.slice(1)), { headers: { "content-type": STATIC_ASSETS[p], "cache-control": "no-store" } });
      }

      // ─── Prototype sandbox (owner request, 2026-09-01) ───
      // Preact + Signals + htm, via an import map, no build step — testing
      // whether that stack organizes better than the monolithic glance.js
      // while staying zero-build. Purely additive: never linked from the
      // real index.html, not part of any shipped release. Same-origin, so
      // its fetch()/EventSource calls hit the real /api/* routes below with
      // no CORS setup — this doubles as the answer to "would Bun work fine
      // as a pure API for a different frontend": yes, unchanged.
      if (p === "/prototype" || p === "/prototype/" || p === "/prototype/index.html") {
        const html = readView("prototype/index.html").replaceAll("__ASSET_VER__", assetVersion());
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      }
      const PROTOTYPE_ASSETS: Record<string, string> = {
        "/prototype/app.js": "application/javascript",
        "/prototype/panel.js": "application/javascript",
        "/prototype/businesses-panel.js": "application/javascript",
        "/prototype/agents-panel.js": "application/javascript",
        "/prototype/debug-hud.js": "application/javascript",
      };
      if (PROTOTYPE_ASSETS[p]) {
        return new Response(readView(p.slice(1)), { headers: { "content-type": PROTOTYPE_ASSETS[p], "cache-control": "no-store" } });
      }

      // ─── API ───
      if (p === "/api/health") {
        return json({
          ok: true,
          version: "1.0.0",
          uptime_ms: Date.now() - STARTED_AT,
          idle_ms: Date.now() - lastActivity,
          idle_timeout_ms: opts.idleMin > 0 ? opts.idleMin * 60_000 : null,
          allow_actions: opts.allowActions,
          scope: getScope(),
        });
      }
      if (p === "/api/scope") return json(getScope());

      // Other Nirvana projects on this machine — for the topnav project switcher.
      // Read-only (no allowActions gate; discovery has no side effects), same
      // `.nirvana/`-marker bar `POST /api/actions/switch-project` validates against.
      if (p === "/api/known-projects" && req.method === "GET") return json({ projects: discoverKnownProjects() });

      // Which engine subsystems are standing. Read-only, no spawn, no network;
      // a subsystem whose health cannot be determined answers `status: null` and
      // the view renders `—` rather than a green light nobody measured.
      if (p === "/api/subsystems") return json({ subsystems: readSubsystems(currentProjectRoot()) });

      if (p === "/api/audit/report") {
        const sc = getScope();
        const stateDir = sc.projectRoot
          ? path.join(sc.projectRoot, ".nirvana", ".audit-state")
          : path.join(SKILLS_ROOT, "squads", ".audit-state");
        const f = path.join(stateDir, "scores.json");
        if (!fs.existsSync(f)) return json({ error: "audit not run yet; run audit-squads-score.ts first", state_dir: stateDir }, 404);
        return new Response(fs.readFileSync(f, "utf8"), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      if (p === "/api/businesses/audit/report") {
        const sc = getScope();
        const stateDir = sc.projectRoot
          ? path.join(sc.projectRoot, ".nirvana", ".audit-state")
          : path.join(SKILLS_ROOT, "businesses", ".audit-state");
        const f = path.join(stateDir, sc.projectRoot ? "businesses-scores.json" : "scores.json");
        if (!fs.existsSync(f)) return json({ error: "audit not run yet; run audit-businesses-score.ts first", state_dir: stateDir }, 404);
        return new Response(fs.readFileSync(f, "utf8"), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      if (p === "/api/mind-clones/audit/report") {
        const sc = getScope();
        const stateDir = sc.projectRoot
          ? path.join(sc.projectRoot, ".nirvana", ".audit-state")
          : path.join(SKILLS_ROOT, "businesses", ".audit-state");
        const f = path.join(stateDir, "mindclones-scores.json");
        if (!fs.existsSync(f)) return json({ error: "audit not run yet; run audit-mindclones-score.ts first", state_dir: stateDir }, 404);
        return new Response(fs.readFileSync(f, "utf8"), { headers: { "content-type": "application/json", "cache-control": "no-store" } });
      }
      if (p.startsWith("/api/audit/squad/")) {
        const slug = decodeURIComponent(p.slice("/api/audit/squad/".length));
        const sc = getScope();
        const stateDir = sc.projectRoot
          ? path.join(sc.projectRoot, ".nirvana", ".audit-state", slug)
          : path.join(SKILLS_ROOT, "squads", ".audit-state", slug);
        if (!fs.existsSync(stateDir)) return notFound(`no audit history for ${slug}`);
        const result: any = {};
        for (const f of ["score-before.json", "score-after.json", "consensus.json", "validation.json", "result.json"]) {
          const p2 = path.join(stateDir, f);
          if (fs.existsSync(p2)) {
            try { result[f.replace(".json", "")] = JSON.parse(fs.readFileSync(p2, "utf8")); } catch {}
          }
        }
        return json({ slug, audit_state_dir: stateDir, ...result });
      }

      if (p === "/api/squads") return json({ squads: listSquads(), scope: getScope() });
      if (p.startsWith("/api/squads/")) {
        const slug = decodeURIComponent(p.slice("/api/squads/".length));
        const detail = getSquadDetail(slug);
        return detail ? json(detail) : notFound(`squad '${slug}' not in current scope`);
      }

      if (p === "/api/businesses") return json({ businesses: listBusinesses(), scope: getScope() });
      if (p.startsWith("/api/businesses/")) {
        const slug = decodeURIComponent(p.slice("/api/businesses/".length));
        const detail = getBusinessDetail(slug);
        return detail ? json(detail) : notFound(`business '${slug}' not in current scope`);
      }

      if (p === "/api/projects") {
        let projects = listProjects();
        // `null` travels: a list that could not be determined cannot be filtered
        // into an empty one. Filtering it would recreate the very "Projects 0"
        // this route used to report while runs were executing.
        if (projects && projectRootN) {
          const lastSeg = (s: string) => (s || "").split("/").filter(Boolean).slice(-1)[0] || s;
          const projectBasename = lastSeg(projectParam).toLowerCase();
          projects = (projects || []).filter((p: any) => {
            const idLast  = lastSeg(p.id || "").toLowerCase();
            const slugLow = (p.slug || "").toLowerCase();
            const lblLow  = (p.label || "").toLowerCase();
            return idLast === projectBasename
                || slugLow === projectBasename
                || lblLow === projectBasename
                || normalizePath(p.id || "") === projectRootN;
          });
        }
        return json({ projects });
      }
      if (p.startsWith("/api/projects/") && p.endsWith("/dag")) {
        const id = decodeURIComponent(p.slice("/api/projects/".length, -"/dag".length));
        const dag = getProjectDag(id);
        return dag ? json(dag) : notFound(`project '${id}' not found`);
      }

      // Runs — audit-derived run summaries grouped by trace_id (any agent that emits)
      if (p === "/api/runs") {
        const days = Number(u.searchParams.get("days") || "7");
        const limit = Number(u.searchParams.get("limit") || "100");
        const result = buildRuns({ days, limit });
        if (result.runs && projectRootN) {
          const runs = result.runs.filter((r: any) => eventMatchesProject(r));
          return json({ runs, total: runs.length });
        }
        return json(result);
      }
      // /api/runs/:id/stream BEFORE the generic /api/runs/:id (otherwise "id/stream"
      // would be read as a whole trace_id).
      {
        const rsm = p.match(/^\/api\/runs\/([^/]+)\/stream$/);
        if (rsm) {
          const traceId = decodeURIComponent(rsm[1]);
          const stream = new ReadableStream({
            start(controller) {
              const encoder = new TextEncoder();
              const readTrace = (limit: number) => {
                let events: any[] = [];
                try { const r = getAuditEvents({ trace_id: traceId, limit }); if (r?.events?.length) events = r.events; } catch {}
                if (!events.length) events = tailJsonlEvents(500).filter((e: any) => e.trace_id === traceId || e.project_id === traceId);
                return events;
              };
              try {
                const snap = readTrace(200);
                controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ trace_id: traceId, events: snap })}\n\n`));
              } catch {}
              let lastId = 0;
              try { const init = readTrace(1); if (init?.length) lastId = Math.max(...init.map((e: any) => e.id || 0)); } catch {}
              const tick = setInterval(() => {
                try {
                  const events = readTrace(50);
                  const fresh = events.filter((e: any) => (e.id || 0) > lastId).sort((a: any, b: any) => (a.id || 0) - (b.id || 0));
                  for (const ev of fresh) {
                    controller.enqueue(encoder.encode(`event: timeline\ndata: ${JSON.stringify(ev)}\n\n`));
                    if ((ev.id || 0) > lastId) lastId = ev.id;
                    if (ev.event === "delivered" || ev.event === "cascade_exhausted") {
                      controller.enqueue(encoder.encode(`event: done\ndata: ${JSON.stringify({ final: ev.event })}\n\n`));
                    }
                  }
                  controller.enqueue(encoder.encode(`: ping\n\n`));
                } catch { /* swallow */ }
              }, 2000);
              (controller as any)._tick = tick;
            },
            cancel() { const tick = (this as any)._tick; if (tick) clearInterval(tick); },
          });
          return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "connection": "keep-alive" } });
        }
      }
      if (p.startsWith("/api/runs/")) {
        const tid = decodeURIComponent(p.slice("/api/runs/".length));
        const run = getRun(tid);
        return run ? json(run) : notFound(`run '${tid}' not found`);
      }

      if (p === "/api/logs") {
        const type = (u.searchParams.get("type") as "harness" | "maestro") || "harness";
        const date = u.searchParams.get("date") || undefined;
        const limit = u.searchParams.get("limit") ? Number(u.searchParams.get("limit")) : 200;
        return json(tailLogs({ type, date, limit }));
      }
      if (p === "/api/logs/dates") {
        const type = (u.searchParams.get("type") as "harness" | "maestro") || "harness";
        return json({ type, dates: listAvailableLogDates(type) });
      }

      // ─── SSE log tail ───
      if (p === "/api/logs/stream") {
        const type = (u.searchParams.get("type") as "harness" | "maestro") || "harness";
        const date = u.searchParams.get("date") || undefined;
        const stream = new ReadableStream({
          start(controller) {
            const send = (data: any) => {
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(data)}\n\n`));
              bumpActivity();
            };
            // Initial dump
            send({ kind: "snapshot", ...tailLogs({ type, date, limit: 50 }) });
            // Poll every 3s for new events
            const iv = setInterval(() => {
              send({ kind: "tick", ...tailLogs({ type, date, limit: 200 }) });
            }, 3000);
            // Heartbeat
            const hb = setInterval(() => {
              try { controller.enqueue(new TextEncoder().encode(": heartbeat\n\n")); } catch {}
            }, 15_000);
            req.signal.addEventListener("abort", () => {
              clearInterval(iv); clearInterval(hb);
              try { controller.close(); } catch {}
            });
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "connection": "keep-alive",
          },
        });
      }

      // ───────────────────── Activity feed (SSE) ─────────────────────
      if (p === "/api/activity/stream") {
        const stream = new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();

            // Helper: read events from state-db first, fallback to JSONL.
            // Fixes "activity sidebar empty" bug when state.db is missing
            // or hasn't been written yet. Honors ?project= filter.
            const readEvents = (limit: number) => {
              let events: any[] = [];
              try {
                const r = getAuditEvents({ limit });
                if (r?.events?.length) events = r.events;
              } catch {}
              if (!events.length) events = tailJsonlEvents(limit);
              return filterEventsByProject(events);
            };

            // Initial snapshot
            try {
              const initEvents = readEvents(30);
              controller.enqueue(encoder.encode(`event: snapshot\ndata: ${JSON.stringify({ events: initEvents })}\n\n`));
            } catch {}
            let lastId = 0;
            try {
              const init = readEvents(1);
              if (init?.[0]?.id) lastId = init[0].id;
            } catch {}
            const tick = setInterval(() => {
              try {
                const events = readEvents(50);
                const fresh = events.filter((e: any) => e.id > lastId).reverse();
                for (const ev of fresh) {
                  controller.enqueue(encoder.encode(`event: timeline\ndata: ${JSON.stringify(ev)}\n\n`));
                  if (ev.id > lastId) lastId = ev.id;
                }
                // heartbeat to keep connection alive
                controller.enqueue(encoder.encode(`: ping\n\n`));
              } catch { /* swallow */ }
            }, 2000);
            // @ts-ignore — store interval for cleanup
            (controller as any)._tick = tick;
          },
          cancel(reason) {
            // @ts-ignore
            const tick = (this as any)._tick;
            if (tick) clearInterval(tick);
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "connection": "keep-alive",
          },
        });
      }

      // ───────────────────── Live Agents (snapshot) ─────────────────────
      if (p === "/api/agents") {
        const rawEvents = tailJsonlEvents(500);
        const events = filterEventsByProject(rawEvents);
        const states = deriveAgentStates(events);
        const summary = summarizeStates(states);
        return json({ agents: states, summary, total: states.length });
      }

      // ───────────────────── Live Agents (SSE) ─────────────────────
      if (p === "/api/agents/live") {
        const stream = new ReadableStream({
          start(controller) {
            const encoder = new TextEncoder();
            // Initial snapshot
            try {
              const events = filterEventsByProject(tailJsonlEvents(500));
              const states = deriveAgentStates(events);
              const summary = summarizeStates(states);
              controller.enqueue(encoder.encode(
                `event: snapshot\ndata: ${JSON.stringify({ agents: states, summary })}\n\n`
              ));
            } catch {}

            // Track previous status by trace_id for delta detection
            let prevStatus = new Map<string, string>();
            const tick = setInterval(() => {
              try {
                const events = filterEventsByProject(tailJsonlEvents(500));
                const states = deriveAgentStates(events);
                const summary = summarizeStates(states);
                // The periodic aggregate, not the opening state: `pulse` says which
                // one this is, so a client can take the first picture without
                // subscribing to the beat. The UI re-syncs from every pulse.
                controller.enqueue(encoder.encode(
                  `event: pulse\ndata: ${JSON.stringify({ agents: states, summary })}\n\n`
                ));
                // emit delta events for status flips
                for (const s of states) {
                  const prev = prevStatus.get(s.trace_id);
                  if (prev && prev !== s.status) {
                    controller.enqueue(encoder.encode(
                      `event: status_change\ndata: ${JSON.stringify({
                        trace_id: s.trace_id,
                        from: prev,
                        to: s.status,
                        agent: { label: s.label, current_tool: s.current_tool, cost_session_usd: s.cost_session_usd }
                      })}\n\n`
                    ));
                  }
                  prevStatus.set(s.trace_id, s.status);
                }
                // heartbeat
                controller.enqueue(encoder.encode(`: ping\n\n`));
              } catch { /* swallow */ }
            }, 2000);
            (controller as any)._tick = tick;
          },
          cancel(reason) {
            const tick = (this as any)._tick;
            if (tick) clearInterval(tick);
          },
        });
        return new Response(stream, {
          headers: {
            "content-type": "text/event-stream",
            "cache-control": "no-cache",
            "connection": "keep-alive",
          },
        });
      }

      // ───────────────────── Knowledge Graph ─────────────────────
      if (p === "/api/graph") {
        const includeDecisions = u.searchParams.get("include_decisions") === "true";
        const full = buildGraph({ include_decisions: includeDecisions });
        // Project filter: when ?project=<path> is present, narrow the graph
        // to nodes anchored on the matching project — its meta node, its
        // artifacts/decisions/audit nodes, plus any capability/squad/business/
        // mind-clone reachable in 2 hops (so the user still sees what their
        // project consumes/depends on).
        if (!projectRootN) return json(full);

        const lastSeg = (s: string) => (s || "").split("/").filter(Boolean).slice(-1)[0] || s;
        const projectBasename = lastSeg(projectParam).toLowerCase();
        // The project_id stored on artifact nodes is usually just the basename
        // (e.g. "marca-exemplo") — sometimes a path. Compare on the
        // last segment, lowercased, hyphens preserved.

        const keep = new Set<string>();
        const matchProject = (n: any): boolean => {
          if (n.type === "project") {
            const id = (n.id || "").replace(/^project:/, "").toLowerCase();
            const lbl = (n.label || "").toLowerCase();
            return id === projectBasename || lbl === projectBasename;
          }
          if (n.project_id) {
            const pidLast = lastSeg(String(n.project_id)).toLowerCase();
            return pidLast === projectBasename
                || normalizePath(String(n.project_id)) === projectRootN;
          }
          return false;
        };
        for (const n of (full.nodes || [])) if (matchProject(n)) keep.add(n.id);

        // Stage 2: expand via edges to reach capability nodes (2 hops)
        const adj = new Map<string, Set<string>>();
        for (const e of (full.edges || [])) {
          const s = (e.source && e.source.id) || e.source;
          const t = (e.target && e.target.id) || e.target;
          if (!adj.has(s)) adj.set(s, new Set());
          if (!adj.has(t)) adj.set(t, new Set());
          adj.get(s)!.add(t); adj.get(t)!.add(s);
        }
        const expand = (depth: number) => {
          let frontier = [...keep];
          for (let d = 0; d < depth; d++) {
            const next: string[] = [];
            for (const id of frontier) {
              for (const n of adj.get(id) || []) {
                if (!keep.has(n)) { keep.add(n); next.push(n); }
              }
            }
            frontier = next;
          }
        };
        expand(2);

        const nodes = (full.nodes || []).filter((n: any) => keep.has(n.id));
        const edges = (full.edges || []).filter((e: any) => {
          const s = (e.source && e.source.id) || e.source;
          const t = (e.target && e.target.id) || e.target;
          return keep.has(s) && keep.has(t);
        });
        // Recompute totals.by_type for the filtered subset
        const by_type: Record<string, number> = {};
        for (const n of nodes) by_type[n.type] = (by_type[n.type] || 0) + 1;
        return json({ nodes, edges, totals: { by_type, total_nodes: nodes.length, total_edges: edges.length } });
      }

      // ───────────────────── Cost & Tokens ─────────────────────
      if (p === "/api/cost/summary") {
        const period = u.searchParams.get("period") || "7d";
        const days = period === "30d" ? 30 : period === "all" ? 365 : 7;
        const sinceMs = Date.now() - days * 86400_000;
        const since = new Date(sinceMs).toISOString();
        let events: any[] = getAuditEvents({ event: "cost_emission", since, limit: 50_000 }).events || [];
        // Fallback: state.db may be empty/disabled — pull from JSONL.
        if (events.length === 0) {
          const tail = tailJsonlEvents(50_000);
          events = tail.filter(e => e.event === "cost_emission" && new Date(e.ts).getTime() >= sinceMs);
        }
        // Project filter: ALWAYS applied here — Cost is a per-project view when scoped.
        events = filterEventsByProject(events);
        const aggregator = require(path.join(VIEWS_DIR, "..", "cost-aggregator.js"));
        const agg = aggregator.aggregate(events);
        // Enrich each session (trace_id) with the run's brief — so the table
        // shows WHAT the task was, not just the UUID.
        try {
          const runs = buildRuns({ days: 365, limit: 5000 }).runs || [];
          const briefByTrace = new Map(runs.map((r: any) => [r.trace_id, r.brief]));
          agg.sessions = (agg.sessions || []).map((s: any) => ({ ...s, brief: briefByTrace.get(s.trace_id) || null }));
        } catch { /* sessions stay without a brief */ }
        return json({ period, scoped_to: projectParam || null, ...agg });
      }

      // ───────────────────── Memory layer (state.db) ─────────────────────
      if (p === "/api/memory/stats") return json(getMemoryStats());
      if (p === "/api/decisions") {
        const filters = {
          project_id: u.searchParams.get("project_id") || undefined,
          limit: u.searchParams.get("limit") ? parseInt(u.searchParams.get("limit")!, 10) : undefined,
        };
        const result = getDecisions(filters);
        if (projectRootN) {
          const decisions = ((result as any).decisions || []).filter(eventMatchesProject);
          return json({ ...(result as any), decisions });
        }
        return json(result);
      }
      if (p.startsWith("/api/decisions/")) {
        const id = decodeURIComponent(p.slice("/api/decisions/".length));
        const r = getDecision(id);
        return r ? json({ decision_id: id, history: r }) : notFound(`decision ${id} not found`);
      }
      if (p === "/api/gates") {
        const filters = {
          project_id: u.searchParams.get("project_id") || undefined,
          phase: u.searchParams.get("phase") || undefined,
          verdict: u.searchParams.get("verdict") || undefined,
          limit: u.searchParams.get("limit") ? parseInt(u.searchParams.get("limit")!, 10) : undefined,
        };
        const result = getGates(filters);
        if (projectRootN) {
          const gates = ((result as any).gates || []).filter(eventMatchesProject);
          return json({ ...(result as any), gates });
        }
        return json(result);
      }
      if (p === "/api/audit/events") {
        const filters = {
          event: u.searchParams.get("event") || undefined,
          trace_id: u.searchParams.get("trace_id") || undefined,
          project_id: u.searchParams.get("project_id") || undefined,
          since: u.searchParams.get("since") || undefined,
          limit: u.searchParams.get("limit") ? parseInt(u.searchParams.get("limit")!, 10) : undefined,
        };
        const result = getAuditEvents(filters);
        if (projectRootN) {
          const events = ((result as any).events || []).filter(eventMatchesProject);
          return json({ ...(result as any), events });
        }
        return json(result);
      }

      if (p === "/api/mind-clones") return json({ mind_clones: listMindCloneCards() });
      // GET /api/mind-clones/<category>/<slug>[?files=list]   the clone; files=list leaves each file's content out
      // GET /api/mind-clones/<category>/<slug>/files/<path>    one document of it
      if (p.startsWith("/api/mind-clones/")) {
        const rest = p.slice("/api/mind-clones/".length).split("/").map(decodeURIComponent);
        if (rest.length >= 4 && rest[2] === "files") {
          const doc = getMindCloneFile(rest[0], rest[1], rest.slice(3).join("/"));
          return doc ? json(doc) : notFound(`no document ${rest.slice(3).join("/")} in mind-clone ${rest[0]}/${rest[1]}`);
        }
        if (rest.length !== 2) return notFound("expected /api/mind-clones/<category>/<slug>[/files/<path>]");
        const mc = getMindClone(rest[0], rest[1], undefined, { contents: u.searchParams.get("files") !== "list" });
        return mc ? json(mc) : notFound(`mind-clone ${rest[0]}/${rest[1]} not found`);
      }

      if (p === "/api/search") {
        const q = (u.searchParams.get("q") || "").toLowerCase().trim();
        if (!q) return json({ q, results: [] });
        const out: Array<{ kind: string; slug: string; meta?: any; source: string }> = [];
        for (const s of listSquads()) {
          if (s.slug.toLowerCase().includes(q) || s.domains.some((d: string) => d.toLowerCase().includes(q))) {
            out.push({ kind: "squad", slug: s.slug, source: s.source, meta: { caps: s.capabilities.length, domains: s.domains } });
          }
        }
        for (const b of listBusinesses()) {
          if (b.slug.toLowerCase().includes(q) || b.domains.some((d: string) => d.toLowerCase().includes(q))) {
            out.push({ kind: "business", slug: b.slug, source: b.source, meta: { domains: b.domains, employees: b.employee_count } });
          }
        }
        for (const m of listMindClones()) {
          if (m.slug.toLowerCase().includes(q) || m.category.toLowerCase().includes(q)) {
            out.push({ kind: "mind-clone", slug: `${m.category}/${m.slug}`, source: m.source });
          }
        }
        return json({ q, results: out.slice(0, 50) });
      }

      return notFound();
    },
    error(err) {
      console.error("[glance] error:", err);
      return new Response(`error: ${err.message}`, { status: 500 });
    },
  });

  console.error(`[glance] up on ${url}  (scope=${getScope().mode}, allow_actions=${opts.allowActions}, theme=${opts.theme})`);
  console.error(opts.idleMin > 0 ? `[glance] auto-shutdown after ${opts.idleMin}min idle  ·  Ctrl+C to exit` : `[glance] no idle shutdown (--idle-min 0)  ·  Ctrl+C to exit`);
  if (!isLoopback) console.error(`[glance] served on ${host} — authentication required (Authorization: Bearer <token from \`nrv serve keygen --glance\`>); tenant = ${currentProjectRoot()}`);
  // A served instance is a VPS process with no display attached to it, most of the time; even
  // when one exists, opening a browser aimed at a bare non-TLS network address is not this
  // cut's call to make. Loopback keeps today's behavior unchanged.
  if (opts.open && isLoopback) openBrowser(url);

  // Detaches the queue from its children (tests stop servers without exiting the process;
  // shutdown() runs it before the server stops, so a child still running is left to the next
  // server's recovery instead of being settled by a dying one).
  // The maestro turns have no recovery: a dying server signals them (Ctrl+C in a terminal session).
  const detach = () => { canaryQueue?.shutdown(); turnQueue?.shutdown(); };

  // Idle watchdog (a running maestro turn keeps the server up; the tab may be closed meanwhile).
  // Not armed at all when idleMin is 0: a cockpit meant to stay up all day.
  const watchdog: ReturnType<typeof setInterval> | null = opts.idleMin > 0 ? setInterval(() => {
    if (Date.now() - lastActivity > opts.idleMin * 60_000 && !turnQueue?.hasActive()) {
      console.error(`[glance] idle ${opts.idleMin}min — shutting down`);
      shutdown(server, watchdog, detach);
    }
  }, 30_000) : null;

  // SIGINT cleanup
  const onSignal = () => { console.error("\n[glance] SIGINT — shutting down"); shutdown(server, watchdog, detach); };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const inspection = projectInspection();
  const recovery = inspection.kind === "project" && inspection.project
    ? agentXQueue().recover(inspection.project.project_id, currentProjectRoot())
    : { enqueued: [], reattached: [], redispatched: [], skipped: [] };

  // Releases what an embedding host or a test holds through this instance: the queue detaches,
  // the listener stops, then the kernel and conversation handles close. `server.stop()` alone
  // leaves both SQLite files open, and an open file cannot be deleted on Windows.
  const close = () => {
    try { detach(); } catch {}
    try { server.stop(true); } catch {}
    try { kernel?.close(); } catch {}
    try { conversations?.close(); } catch {}
    kernel = null; conversations = null;
    if (!isLoopback) {
      if (previousHarnessLogsDir === undefined) delete process.env.HARNESS_LOGS_DIR; else process.env.HARNESS_LOGS_DIR = previousHarnessLogsDir;
      if (previousMaestroLogsDir === undefined) delete process.env.MAESTRO_LOGS_DIR; else process.env.MAESTRO_LOGS_DIR = previousMaestroLogsDir;
      overridePath("HARNESS_LOGS_DIR", previousPathsHarnessLogsDir);
      overridePath("MAESTRO_LOGS_DIR", previousPathsMaestroLogsDir);
    }
  };

  return { server, url, port, recovery, detach, close };
}

// ─────────────────────────────────────────────────────────────────────
// Action handling — spawn whitelisted commands and return the job id.
// ─────────────────────────────────────────────────────────────────────

interface ActionDef {
  command: string;
  argsBuilder: (body: any) => string[];
  mutating: boolean;
  cwd?: () => string | undefined;
  lane?: "maintenance" | "chat";
  // Derives the trace_id/chatId to return (so the client can subscribe to the run's stream).
  traceId?: (body: any) => string | null;
}

const SKILLS = process.env.NIRVANA_SKILLS_DIR || process.env.CLAUDE_SKILLS_DIR || (fs.existsSync(`${os.homedir()}/.nirvana/skills`) ? `${os.homedir()}/.nirvana/skills` : `${process.env.HOME}/.claude/skills`);

const ACTIONS: Record<string, ActionDef> = {
  "audit-score": {
    command: "bun",
    argsBuilder: () => [`${SKILLS}/squads/scripts/audit-squads-score.ts`],
    mutating: false,
  },
  "audit-improve": {
    command: "bun",
    argsBuilder: (b) => {
      const slug = (b?.slug || "").toString();
      if (!slug || !/^[a-z0-9-]+$/.test(slug)) throw new Error("invalid or missing slug");
      const apply = b?.dry_run === false;
      return [`${SKILLS}/squads/scripts/improve-squad.ts`, slug, apply ? "--apply" : "--dry-run", "--verbose"];
    },
    mutating: true,
  },
  "audit-batch": {
    command: "bun",
    argsBuilder: (b) => {
      const apply = b?.dry_run === false;
      const args = [`${SKILLS}/squads/scripts/audit-batch-orchestrator.ts`];
      args.push(apply ? "--apply" : "--dry-run");
      if (b?.tier && ["red", "yellow"].includes(b.tier)) args.push("--tier", b.tier);
      if (b?.limit) args.push("--limit", String(parseInt(b.limit, 10) || 0));
      return args;
    },
    mutating: true,
  },
  "activate-dry-run": {
    command: "bun",
    argsBuilder: (b) => {
      const slug = (b?.slug || "").toString();
      if (!slug || !/^[a-z0-9-]+$/.test(slug)) throw new Error("invalid or missing slug");
      return [`${SKILLS}/squads/scripts/activate-squad.ts`, "activate", slug, "--dry-run", "--verbose"];
    },
    mutating: false,
  },
  // The repair half of the gate. Mutating (it writes into the entity, with a
  // backup and an automatic rollback when a fixer makes things worse), so the
  // panel asks for confirmation before it is ever sent.
  "verify-fix": {
    command: "bun",
    mutating: true,
    argsBuilder: (b) => {
      const kind = (b?.kind || "").toString();
      const slug = (b?.slug || "").toString();
      if (!["squad", "business", "mind-clone"].includes(kind)) throw new Error("kind must be squad, business or mind-clone");
      if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) throw new Error("invalid or missing slug");
      return [`${SKILLS}/_shared/scripts/verify.ts`, kind, slug, "--fix", "--no-retrieval"];
    },
  },
  "index-squads": {
    command: "bun",
    argsBuilder: () => [`${SKILLS}/squads/scripts/index-squads.ts`],
    mutating: true,
  },
  "index-businesses": {
    command: "bun",
    argsBuilder: () => [`${SKILLS}/businesses/scripts/index-businesses.ts`],
    mutating: true,
  },
  "run-smoke": {
    command: "bun",
    argsBuilder: () => [`${SKILLS}/_shared/tests/scope-isolation-smoke.ts`],
    mutating: false,
  },
  "run-test": {
    command: "bun",
    argsBuilder: () => [`${SKILLS}/_shared/tests/scope.test.ts`],
    mutating: false,
  },

  // ── Chat / session actions. Lane "chat". User text is an ARGV element
  //    (Bun.spawn = argv-exec, not shell) → no command injection. ──
  //
  // chat-agent: the DEFAULT conversational turn. A concierge that ANSWERS
  // questions and only dispatches when the user asks for concrete work. It is
  // what makes "oi" get an answer instead of a pipeline.
  "chat-agent": {
    command: "bun",
    lane: "chat",
    mutating: true,
    traceId: (b) => (b?.chat_id || "").toString() || null,
    argsBuilder: (b) => {
      const msg = (b?.message || "").toString();
      const chatId = (b?.chat_id || "").toString();
      const resume = (b?.resume_session || "").toString();
      const runtime = (b?.runtime || "").toString();
      if (!msg.trim()) throw new Error("empty message");
      if (!/^[a-z0-9-]+$/.test(chatId)) throw new Error("invalid chat_id");
      const args = [`${SKILLS}/harness/scripts/chat-concierge.ts`, msg];
      if (resume && /^[A-Za-z0-9_-]+$/.test(resume)) args.push("--resume", resume);
      if (runtime && /^[a-z-]+$/.test(runtime)) args.push("--runtime", runtime);
      if (b?.fast === true) args.push("--fast");  // fast/cheap mode (opt-in)
      return args;
    },
  },
  // chat-shell: arbitrary shell command execution from the chat (the composer's
  // `!`). FREE by the owner's choice — runs `sh -c "<cmd>"`. Contained to:
  // localhost + the --allow-actions gate. The cmd is ONE argv of sh -c (it is
  // real shell execution, not injection into the action-runner's argv).
  "chat-shell": {
    command: "sh",
    lane: "chat",
    mutating: true,
    traceId: (b) => (b?.chat_id || "").toString() || null,
    argsBuilder: (b) => {
      const cmd = (b?.command || "").toString();
      const chatId = (b?.chat_id || "").toString();
      if (!cmd.trim()) throw new Error("empty command");
      if (!/^[a-z0-9-]+$/.test(chatId)) throw new Error("invalid chat_id");
      return ["-c", cmd];
    },
  },
  "chat-run": {
    command: "bun",
    lane: "chat",
    mutating: true,
    traceId: (b) => (b?.chat_id || "").toString() || null,
    argsBuilder: (b) => {
      const slug = (b?.slug || "").toString();
      const msg = (b?.message || "").toString();
      const chatId = (b?.chat_id || "").toString();
      const budget = (b?.max_budget || "0.50").toString();
      if (!msg.trim()) throw new Error("empty message");
      if (!/^[a-z0-9-]+$/.test(chatId)) throw new Error("invalid chat_id");
      // empty slug → --auto (the agentic router picks the business)
      const args = [`${SKILLS}/harness/scripts/dispatch.ts`];
      if (slug) { if (!/^[a-z0-9-]+$/.test(slug)) throw new Error("invalid slug"); args.push(slug, msg); }
      else args.push("--auto", msg);
      args.push("--exec", `--project=${chatId}`, "--safe", `--max-budget=${budget}`);
      return args;
    },
  },
  "chat-revise": {
    command: "bun",
    lane: "chat",
    mutating: true,
    traceId: (b) => (b?.chat_id || "").toString() || null,
    argsBuilder: (b) => {
      const chatId = (b?.chat_id || "").toString();
      const msg = (b?.message || "").toString();
      if (!/^[a-z0-9-]+$/.test(chatId)) throw new Error("invalid chat_id");
      if (!msg.trim()) throw new Error("empty message");
      return [`${SKILLS}/harness/scripts/revise.ts`, chatId, msg, "--safe"];
    },
  },
  "chat-resume": {
    command: "bun",
    lane: "chat",
    mutating: true,
    traceId: (b) => (b?.chat_id || "").toString() || null,
    argsBuilder: (b) => {
      const chatId = (b?.chat_id || "").toString();
      if (!/^[a-z0-9-]+$/.test(chatId)) throw new Error("invalid chat_id");
      return [`${SKILLS}/_shared/scripts/resume-project.ts`, chatId, "--dispatch"];
    },
  },
};

/**
 * POST /api/actions/switch-project — live-rebinds this LOOPBACK Glance
 * instance to a different Nirvana project, no restart required. Local case
 * only: a served instance (`--host`, `isLoopback === false`) is pinned to
 * one tenant for its whole life by the tenancy block near the top of
 * `startServer` — that pin is the isolation guarantee a served,
 * authenticated, potentially multi-caller instance relies on, so this
 * action refuses outright when it isn't loopback.
 *
 * Mutates `NIRVANA_PROJECT_ROOT` and overrides every `paths.js` key that
 * resolves under `<project>/.nirvana/` via the exact same `overridePath()`
 * technique the served-tenancy block already uses
 * (skills/_shared/lib/bun-helpers.ts:73), just triggered by this user
 * action instead of at boot. `getScope()`/`resolveScope()` re-read
 * `process.env.NIRVANA_PROJECT_ROOT` fresh on every call, so `scope.
 * projectRoot`/`squadDirs`/`businessDirs` (the GLOBAL capability
 * libraries, e.g. `~/squads`) are live immediately with no extra work —
 * but `paths.js` resolves its OWN properties once at require time (its own
 * comment says so) and hands back that frozen object forever after, so
 * every key `paths.js` derives from `projectPath(sub)` — the registries/
 * state/logs that live INSIDE a project's own `.nirvana/`, a different
 * thing from the global capability directories — needs its own
 * `overridePath()` call or it silently keeps pointing at the OLD project.
 * This list must stay in sync with every `projectPath(...)` call in
 * `skills/_shared/lib/paths.js` — verified against it directly while
 * writing this (2026-08-30): HARNESS_LOGS_DIR, MAESTRO_LOGS_DIR,
 * BUSINESSES_REGISTRY_PATH, SQUADS_REGISTRY_PATH, ROUTING_DIGEST_PATH,
 * KEYWORD_ALIASES_PATH, SQUADS_STATE_DIR, STATE_DB, PROJECTS_OUTPUT_DIR.
 * An earlier version of this fix only overrode the first two — found live,
 * by switching for real and reading `/api/scope`'s `registries`/`state`
 * fields back, not by re-reading the diff.
 */
async function handleSwitchProject(req: Request, isLoopback: boolean): Promise<Response> {
  if (!isLoopback) {
    return json({ error: "switch-project is a local (loopback) action; a served instance is pinned to its tenant for its whole life" }, 403);
  }
  let body: any = {};
  try { body = await req.json(); } catch { /* empty/invalid body — validateProjectPath rejects it below */ }

  const validated = validateProjectPath(body?.project_root);
  if (!validated.ok) return json({ error: validated.error }, 400);

  const from = getScope().projectRoot;
  const to = validated.path;
  const dotNirvana = path.join(to, ".nirvana");
  // sub-path per key, mirroring paths.js's own `projectPath(sub)` calls exactly.
  const PROJECT_SCOPED_PATHS: Record<string, string> = {
    HARNESS_LOGS_DIR: "logs/harness",
    MAESTRO_LOGS_DIR: "logs/maestro",
    BUSINESSES_REGISTRY_PATH: ".businesses-registry.json",
    SQUADS_REGISTRY_PATH: ".squads-registry.json",
    ROUTING_DIGEST_PATH: ".routing-digest.md",
    KEYWORD_ALIASES_PATH: ".keyword-aliases.json",
    SQUADS_STATE_DIR: "state/squads",
    STATE_DB: "state.db",
    PROJECTS_OUTPUT_DIR: "outputs",
  };
  process.env.NIRVANA_PROJECT_ROOT = to;
  // The library's indexes stay global unless the new project owns a library of
  // its own (paths.js projectOwnsLibraryIndex): the same rule paths.js applies.
  const pathsLib = createRequire(import.meta.url)("../../../_shared/lib/paths.js");
  const ownsIndex = pathsLib.projectOwnsLibraryIndex(to, getScope().mode);
  const globalPaths = pathsLib.resolvePaths({ mode: "global", skipScopeFile: true });
  const LIBRARY_INDEX_KEYS = new Set(["BUSINESSES_REGISTRY_PATH", "SQUADS_REGISTRY_PATH", "ROUTING_DIGEST_PATH", "KEYWORD_ALIASES_PATH"]);
  for (const [key, sub] of Object.entries(PROJECT_SCOPED_PATHS)) {
    const value = LIBRARY_INDEX_KEYS.has(key) && !ownsIndex ? globalPaths[key] : path.join(dotNirvana, sub);
    // audit.js/log-paths.ts re-check these two specific env vars on every call; everything
    // else (including these same two, for OTHER readers) reads the frozen `paths.js` object
    // overridePath() mutates in place — set both so no reader is left on the old project.
    if (key === "HARNESS_LOGS_DIR" || key === "MAESTRO_LOGS_DIR") process.env[key] = value;
    overridePath(key, value);
  }

  try {
    createRequire(import.meta.url)("../audit.js").emit("x_glance_project_switched", { from, to, actor: "glance" }, { cwd: to });
  } catch (error) {
    console.error(`[glance] audit not written (${(error as Error).message})`);
  }

  return json({ ok: true, from, to, scope: getScope() });
}

async function handleAction(req: Request, p: string, opts: any): Promise<Response> {
  const name = p.replace(/^\/api\/actions\//, "");
  if (name === "jobs") return methodNotAllowed();
  // Cancel job
  const cancelMatch = name.match(/^jobs\/([^/]+)\/cancel$/);
  if (cancelMatch) {
    return json({ cancelled: cancelJob(cancelMatch[1]) });
  }
  const def = ACTIONS[name];
  if (!def) return notFound(`unknown action: ${name}`);

  let body: any = {};
  try { body = await req.json(); } catch { /* empty body ok */ }

  let args: string[];
  try { args = def.argsBuilder(body); }
  catch (e: any) { return json({ error: e.message }, 400); }

  const scope = getScope();
  const result = startJob({
    action: name,
    command: def.command,
    args,
    cwd: scope.projectRoot || undefined,
    mutating: def.mutating,
    lane: def.lane,
    scope_mode: scope.mode,
    project_root: scope.projectRoot,
  });
  if ("error" in result) return json({ error: result.error }, 409);
  const traceId = def.traceId ? def.traceId(body) : null;
  return json({ job: result.job, stream_url: `/api/actions/jobs/${result.job.id}/stream`, trace_id: traceId, run_stream_url: traceId ? `/api/runs/${encodeURIComponent(traceId)}/stream` : null }, 202);
}

function streamJobSSE(req: Request, id: string): Response {
  if (!getJob(id)) return notFound("job not found");
  const stream = new ReadableStream({
    async start(controller) {
      const enc = new TextEncoder();
      const send = (data: any) => {
        try { controller.enqueue(enc.encode(`data: ${JSON.stringify(data)}\n\n`)); } catch {}
      };
      // Fast heartbeat: headless jobs (claude -p --output-format json) go
      // ~10-20s without stdout. With no bytes flowing, the SSE connection drops
      // for idleness before the 1st pulse. 5s stays below any idle-timeout.
      const hb = setInterval(() => {
        try { controller.enqueue(enc.encode(`: heartbeat\n\n`)); } catch {}
      }, 5_000);
      try {
        for await (const ev of streamJob(id)) {
          send(ev);
          if (ev.kind === "done") break;
        }
      } catch (e: any) {
        send({ kind: "error", message: e.message });
      } finally {
        clearInterval(hb);
        try { controller.close(); } catch {}
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      "connection": "keep-alive",
    },
  });
}

/** Orderly stop: the execution queue detaches first, then the server, the pid file and the process.
 * `exit` and `pidFile` are seams for the unit test; production passes only the first three. */
export function shutdown(server: { stop(closeActiveConnections?: boolean): void }, watchdog: ReturnType<typeof setInterval> | null,
  detach: () => void = () => {}, exit: (code: number) => void = code => process.exit(code), pidFile: string = PID_FILE): void {
  if (watchdog) clearInterval(watchdog);
  try { detach(); } catch {}
  try { server.stop(true); } catch {}
  try { fs.unlinkSync(pidFile); } catch {}
  exit(0);
}

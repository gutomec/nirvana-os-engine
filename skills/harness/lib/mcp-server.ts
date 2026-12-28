// mcp-server.ts — the engine as a Model Context Protocol server over stdio.
//
// One integration every agent host can load: Claude Code, Codex and Hermes
// start `nrv mcp` themselves, and OpenBot and Orca reach it through the agent
// CLIs they run. Hand-written on purpose: JSON-RPC 2.0 over newline-delimited
// stdio is small, and the engine adds no dependency for it.
//
// Two protocol eras, served by the same process:
//   modern  2026-07-28: no handshake; each request carries its version in
//           `_meta["io.modelcontextprotocol/protocolVersion"]`, `server/discover`
//           says what the server supports, a version it does not know gets
//           UnsupportedProtocolVersionError (-32022) listing the supported ones.
//   legacy  2025-11-25: `initialize` / `notifications/initialized`, `ping`.
//
// No daemon, and no work in this process. `dispatch` and `revise` start the
// work as a detached job of the job store (job-launch.ts, the code path of
// `nrv dispatch --detach`), so it survives the host killing or recycling this
// server. No tool blocks longer than TOOL_MAX_WAIT_S: Codex stops a tool call
// at 60 s, and `job_wait` returns "still running" for the agent to call again.
//
// stdout carries the protocol and nothing else: every console method writes to
// stderr while the server runs.
import * as fs from "node:fs";
import * as path from "node:path";
import { getJob, JOB_ID_RE, jobOutcome, listJobs, newJobId, openJobStore, refreshJob, type Job, type JobStatus } from "../../_shared/lib/job-store.ts";
import { dispatchCallerRefusal } from "../../_shared/lib/dispatch-caller.ts";
import { isLook } from "./harness-config.ts";
import { WORK_NAME_RE } from "./work-record.ts";

/** The ways the engine picks skills; `fill` and `top:N`, from before 0.19.42, still mean auto. */
const SKILLS_MODE_RE = /^(auto|declared|off|fill|top:[1-5])$/;
import { isSafeId } from "../../_shared/lib/run-id.ts";
import { loadTeam, scopeLibrary, teamFileOf, teamHomeDir, TEAM_SLUG_RE } from "../../_shared/lib/team.ts";
import { teamProjectFolder, writeTeamCost } from "../../_shared/lib/team-cost.ts";
import { endJob, jobLogFile, jobLogTail, startDetachedJob } from "./job-launch.ts";
import { APPROVAL_TIMEOUT_MIN, approvalsSkipped, approvalState, askApproval, askToolUse, botCaller, claimStart, grantedForCall, grantForCall, toolUseState, withoutBotEnv, type BotCaller } from "./bot-approval.ts";
import { appendRunEvent } from "../../_shared/lib/run-events.ts";
import { SEAT_SLUG } from "../../_shared/lib/run-seat.ts";
import { cleanModelId, EFFORT_LEVELS, isEffortLevel } from "../../_shared/lib/system-model.ts";
import { RunMessageRefusal, sendRunMessage } from "../../_shared/lib/run-messages.ts";
import { messageDelivery, runtimeOfJob } from "../../_shared/lib/run-message-delivery.ts";
import { connectorLabel, connectorOfTool, connectorToolPrefix } from "../../_shared/lib/bot-connectors.ts";
import { readBot } from "../../_shared/lib/nirvana-bots.ts";
import { pidAlive } from "./run-ledger.ts";
import { messageFolderOfJob } from "./run-session.ts";
import { findSkill, isSourceSpec, listCatalog, materializeCatalogSkill, materializeSourceSkill, searchRegistry } from "../../_shared/lib/skill-catalog.ts";
import * as os from "node:os";
import { acceptLesson, entitiesOf, isLesson, isLessonId, LESSON_LEVELS, listLessons, rejectLesson, seatLessonsFile, type LessonLevel, type LessonStatus } from "./seat-lessons.ts";
import { correctionsState } from "./lesson-digest.ts";

export const PROTOCOL_MODERN = "2026-07-28";
export const PROTOCOL_LEGACY = "2025-11-25";
export const SUPPORTED_VERSIONS = [PROTOCOL_MODERN, PROTOCOL_LEGACY];
/** The longest any tool call blocks, under Codex's 60 s tool timeout. */
export const TOOL_MAX_WAIT_S = 45;
/** `job_wait` without a timeout. */
export const JOB_WAIT_DEFAULT_S = 40;
/** How long `dispatch` and `revise` watch a new job for a refusal before answering. */
const EARLY_EXIT_MS = 3_000;
const PROGRESS_EVERY_MS = 5_000;

const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_SERVER_INFO = "io.modelcontextprotocol/serverInfo";
const UNSUPPORTED_VERSION = -32022;

const SCRIPTS = path.join(import.meta.dir, "..", "scripts");
const SKILLS = path.join(import.meta.dir, "..", "..");

function engineVersion(): string {
  try { return fs.readFileSync(path.join(SKILLS, "VERSION"), "utf8").trim() || "unknown"; } catch { return "unknown"; }
}

export const SERVER_INSTRUCTIONS = [
  "Nirvana-OS runs the person's own businesses and squads (agents with a gate and an audit) on this computer.",
  "Route first: `find` lists the businesses and squads that fit a request; read them and choose.",
  "Then `dispatch` starts the work as a background job and returns its job_id at once. The work goes on if this server stops.",
  `Wait with \`job_wait\` (it returns within ${TOOL_MAX_WAIT_S} s); while it says running, call it again with the same job_id. \`job_status\` shows where a job is, \`job_cancel\` ends it, \`job_list\` lists the newest.`,
  "`skill_search` and `skill_get` find and open Agent Skills from the person's catalog, without installing them; `dispatch` takes skills for a run.",
  "A request that takes more than one dispatch is one work: give each the same `part_of`, then call `work_judge` once, when the last has ended. It judges every part together and sends each problem to the session that made it; a part alone is never reported as finished work.",
  "Work still running is changed with `job_tell`: the worker reads the message at its next step, in the session it works in, and a brief rewritten with it is what the delivery is judged by. Do not wait for the end to ask for the change.",
  "A delivered project is changed with `revise` (project id and the change), never by editing its files yourself. `team_cost` totals what a team's project cost.",
  "The person's corrections hold lessons for later works: `lessons_list` shows the ones proposed, and only the person decides with `lessons_accept` or `lessons_reject`.",
].join(" ");

// ── tools ────────────────────────────────────────────────────────────

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: Record<string, boolean | string>;
}

const lookProp = { type: "string", enum: ["text", "visual", "full"], description: "Only when the person said how the work is to be checked: text reads it, visual looks at it (pages are pictured on a computer and on a phone), full does both. Without it, their settings decide. For a work of several parts it goes on `work_judge`." };
const jobIdProp = { type: "string", description: "The job id that `dispatch` or `revise` returned, like job-20261128-190000-a1b2c3.", pattern: JOB_ID_RE.source };

export const TOOLS: ToolDef[] = [
  {
    name: "find",
    title: "Find who fits a request",
    description: "Shortlist the businesses and squads (with capability ids) in the person's library that fit a request, ranked by words, no model call. It is a list to choose from, not a decision: read the candidates, then call `dispatch` with the one you chose. Same as `nrv find`.",
    inputSchema: { type: "object", properties: { request: { type: "string", description: "The request, in the person's words.", minLength: 1 } }, required: ["request"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "dispatch",
    title: "Start a dispatch",
    description: "Start a squad, a business or the automatic route on a request, as a background job, and return its job_id at once (the work takes minutes). The engine runs it, checks it with its gate and delivers files on this computer. Then call `job_wait` with the job_id until it ends. target squad: slug is `<squad>:<capability id>` (or `<squad>`) from `find`. target business: slug is the business. target auto: no slug, the engine routes. The request is passed verbatim. A team member may dispatch only squads.",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["squad", "business", "auto"], description: "What runs the request." },
        slug: { type: "string", description: "squad: `<squad>:<capability id>` or `<squad>`; business: the business slug; auto: omit." },
        request: { type: "string", minLength: 1, description: "The request, verbatim, in the person's words." },
        outputs_root: { type: "string", description: "Optional folder where the deliverables go (relative to the server's folder or absolute). Without it the engine picks the project's outputs folder." },
        part_of: { type: "string", pattern: WORK_NAME_RE.source, description: "The name of the larger work this dispatch is one part of, the same on each of its dispatches, like 20261001-acme-brand. Nothing judges the part alone: call `work_judge` with this name when the last part has ended." },
        look: lookProp,
        skills: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional Agent Skills for this run: catalog ids (`skill_search` lists them), owner/repo[/path], owner/repo#name or a folder. The worker reads them by path; nothing is installed in its runtime." },
        skills_mode: { type: "string", pattern: SKILLS_MODE_RE.source, description: "Optional: the engine's own skill pick for this run: auto (every skill the work needs), declared (only the listed ones) or off. Without it, the skills.select setting." },
      },
      required: ["target", "request"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "skill_search",
    title: "Find Agent Skills",
    description: "Agent Skills in the person's catalog that match some keywords, with what each delivers and its triage; with registry true, also skills.sh (the keywords leave the machine, so pass a few generic words, never the request). Nothing is installed. Use a skill in a dispatch with its `skills` argument, or read one now with `skill_get`. Same as `nrv skill search`.",
    inputSchema: { type: "object", properties: {
      keywords: { type: "string", minLength: 1, maxLength: 60, description: "A few generic keywords, like \"pdf forms\"." },
      registry: { type: "boolean", description: "Also search skills.sh. Default false." },
    }, required: ["keywords"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "skill_get",
    title: "Use an Agent Skill now",
    description: "Copies one Agent Skill, checked against its digest, to a folder outside every runtime's configuration and returns its path and its SKILL.md, so this session can follow it without installing anything. id: a catalog id, owner/repo[/path], owner/repo#name or a folder. A skill its triage quarantined is refused.",
    inputSchema: { type: "object", properties: { id: { type: "string", minLength: 1, description: "The skill: a catalog id or a source." } }, required: ["id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "job_status",
    title: "Where a job is",
    description: "The state of a job right now, without waiting: running, finished (with its delivery state: delivered, withheld, failed, ...), cancelled or lost; its project id, outputs folder and cost.",
    inputSchema: { type: "object", properties: { job_id: jobIdProp }, required: ["job_id"], additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "job_wait",
    title: "Wait for a job",
    description: `Wait for a job to end, at most timeout_s seconds (default ${JOB_WAIT_DEFAULT_S}, at most ${TOOL_MAX_WAIT_S}). It reports progress while it waits. When it answers that the job is still running, call it again with the same job_id; that is the normal way to wait for a long dispatch. When the job ended it says how, and where the files are.`,
    inputSchema: {
      type: "object",
      properties: { job_id: jobIdProp, timeout_s: { type: "number", minimum: 0, maximum: TOOL_MAX_WAIT_S, description: `Seconds to wait, 0 to ${TOOL_MAX_WAIT_S}.` } },
      required: ["job_id"], additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "job_cancel",
    title: "Cancel a job",
    description: "End a running job and every process it started, and close its run. Files it already wrote stay. Use it only when the person asks to stop the work.",
    inputSchema: { type: "object", properties: { job_id: jobIdProp }, required: ["job_id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "job_tell",
    title: "Tell a running job something",
    description: "Tell work that is still running something the person wants changed or added, so it changes course now instead of after it ends. The worker reads it at its next step, in the session it is working in (Claude Code, Codex and Antigravity; other runtimes not before the end, and the answer says so). When the change alters what is delivered or what it must prove, also pass the whole brief rewritten in `brief`: the delivery is judged by it. Same as `nrv job tell`.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: jobIdProp,
        message: { type: "string", minLength: 1, description: "What should change, in the person's words, with what they settled about it." },
        brief: { type: "string", description: "The whole brief rewritten, when what is delivered or its Done when changes. Left out, the brief stays as it was." },
      },
      required: ["job_id", "message"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "job_list",
    title: "List jobs",
    description: "The newest jobs of this computer, with their state and project id.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many, default 20." },
        status: { type: "string", enum: ["running", "finished", "cancelled", "lost"], description: "Only jobs in this state." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "revise",
    title: "Revise a delivery",
    description: "Apply a change to a project the engine delivered, continuing the worker that made it, then check it again with the gate. Starts a background job and returns its job_id; wait with `job_wait`. Same as `nrv revise <project> \"<change>\"`.",
    inputSchema: {
      type: "object",
      properties: {
        project: { type: "string", minLength: 1, description: "The project id of the delivery (job_status shows it)." },
        change: { type: "string", minLength: 1, description: "The change, in the person's words." },
        seat: { type: "string", minLength: 1, description: "Only when the change is about what one member of the run did: its id in the run's `_TEAM.json`. The change starts as that member, and the run says so." },
        model: { type: "string", minLength: 1, description: "Optional model for this change, an id of the runtime that made the delivery. Without it the change is made on the model the delivery was made with." },
        effort: { type: "string", enum: [...EFFORT_LEVELS], description: "Optional effort for this change." },
        skills: { type: "array", items: { type: "string", minLength: 1 }, description: "Optional Agent Skills this change needs besides the ones the delivery was made with, which come back on their own: as in `dispatch`." },
      },
      required: ["project", "change"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "work_judge",
    title: "Judge a finished work",
    description: "Judge, once and together, every part of a work done in several dispatches (`dispatch` with part_of), when the last one has ended. Each problem goes back to the session that made it, and only what changed is judged again. Refuses while a part is missing, and says which. Starts a background job and returns its job_id; wait with `job_wait`. After a later `revise` of a part, call it again: it judges what changed. Same as `nrv work judge <work>`.",
    inputSchema: {
      type: "object",
      properties: {
        work: { type: "string", pattern: WORK_NAME_RE.source, description: "The name given as part_of." },
        request: { type: "string", description: "What the person asked for, verbatim and whole: the work is judged against it." },
        look: lookProp,
        drop: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 20, description: "Optional parts to leave out of the work, by project id." },
      },
      required: ["work"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "team_cost",
    title: "What a team's project cost",
    description: "Total what one project of a team cost: the members' sessions on Hermes and OpenBot, and the engine's own dispatches; writes _COST.json in the project folder. Same as `nrv team cost`. Name the team by slug, or by the folder holding .nirvana/team.yaml; without either, the server's folder is used. Without project, the team's newest project.",
    inputSchema: {
      type: "object",
      properties: {
        team: { type: "string", description: "The team slug (a team under ~/.nirvana/teams)." },
        dir: { type: "string", description: "The folder that holds .nirvana/team.yaml." },
        project: { type: "string", description: "The project folder, or its name under the team's output root." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "lessons_list",
    title: "Lessons found in the person's corrections",
    description: "The rules found in the person's corrections to earlier works (rule, level, why, date, when it stops holding), pending by default. A pending lesson does nothing; an accepted one goes with the next runs of its business or squad. Also says how many corrections nobody has read yet: `nrv lessons digest` finds the rules in them, with one model call, when the person asks. Same as `nrv lessons list --json`.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["pending", "accepted", "rejected", "all"], description: "Which lessons; pending by default." },
        entity: { type: "string", description: "Only the lessons of this business or squad slug." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "lessons_accept",
    title: "Accept a lesson",
    description: "Accept a proposed lesson on the person's word: from the next run it is in its seat's prompt. Optional fields rewrite it as the person says. Kept only on this computer, never in the library. Same as `nrv lessons accept <id>`.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", pattern: "^L-[0-9a-f]{10}$", description: "The lesson id lessons_list gave." },
        rule: { type: "string", description: "The rule, reworded." },
        level: { type: "string", enum: ["case", "class", "all"], description: "This case, the class of work, or all work." },
        why: { type: "string" },
        invalidated_when: { type: "string", description: "When the lesson stops holding." },
      },
      required: ["id"], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "lessons_reject",
    title: "Reject a lesson",
    description: "Reject a proposed lesson on the person's word: it never reaches a prompt and the same draft is not proposed again. Same as `nrv lessons reject <id>`.",
    inputSchema: { type: "object", properties: { id: { type: "string", pattern: "^L-[0-9a-f]{10}$", description: "The lesson id lessons_list gave." } }, required: ["id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: "approval_wait",
    title: "Wait for the person's approval",
    description: "For a bot only: when a bot calls dispatch or revise, the person approves the work first, and the answer is an approval id. This waits for the person, starts the work once they approve, and returns its job_id; it returns within 45 s, and while it says waiting, call it again with the same id. Only the person approves: asking again does not.",
    inputSchema: { type: "object", properties: { id: { type: "string", description: "The approval id dispatch or revise gave." } }, required: ["id"], additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

/** The tool a bot's Claude Code asks when the bot wants a tool it may not use on its own
 *  (bot-turn.ts passes it as `--permission-prompt-tool`). Listed only for a bot. */
export const PERMISSION_TOOL: ToolDef = {
  name: "permission_prompt",
  title: "Ask the person to approve a tool",
  description: "Called by a bot's runtime, never by the bot: it asks the person before the bot uses one of their connectors.",
  inputSchema: {
    type: "object",
    properties: {
      tool_name: { type: "string", description: "The tool the bot wants to use." },
      input: { type: "object", description: "What the bot would give it." },
      tool_use_id: { type: "string" },
    },
    required: ["tool_name", "input"],
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

/** The tools this server offers: a bot's runtime also gets the permission tool. */
export const listedTools = (): ToolDef[] => (botCaller() ? [...TOOLS, PERMISSION_TOOL] : TOOLS);

export interface ToolResult { content: Array<{ type: "text"; text: string }>; structuredContent?: Record<string, unknown>; isError?: boolean }

const ok = (text: string, structured?: Record<string, unknown>): ToolResult => ({ content: [{ type: "text", text }], ...(structured ? { structuredContent: structured } : {}) });
const toolError = (text: string, structured?: Record<string, unknown>): ToolResult => ({ ...ok(text, structured), isError: true });

class CallCancelled extends Error {}

export interface CallContext {
  cwd: string;
  signal: AbortSignal;
  /** Sends `notifications/progress` when the call carried a progressToken; a no-op otherwise. */
  progress: (progress: number, message: string, total?: number) => void;
}

const elapsedOf = (job: Job): number => Math.max(0, Math.round(((job.ended_at ? Date.parse(job.ended_at) : Date.now()) - Date.parse(job.started_at)) / 1000));
const human = (s: number) => (s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`);

function jobSummary(job: Job): Record<string, unknown> {
  const { code, line } = jobOutcome(job);
  return {
    job_id: job.id, status: job.status, state: job.state, exit_code: job.status === "running" ? null : code, outcome: line,
    project: job.project, outputs_dir: job.outputs_dir, status_file: job.outputs_dir ? path.join(job.outputs_dir, "_STATUS.json") : null,
    cost_usd: job.cost_usd, started_at: job.started_at, ended_at: job.ended_at, elapsed_s: elapsedOf(job), log_file: job.log_file,
    command: ["nrv", ...job.command],
  };
}

/** What a job is, in words an agent can act on. */
function describeJob(job: Job): string {
  const lines: string[] = [];
  const s = elapsedOf(job);
  if (job.status === "running") {
    lines.push(`Job ${job.id} is running (${human(s)} so far). Call job_wait with job_id "${job.id}" to wait for it.`);
  } else if (job.status === "cancelled") {
    lines.push(`Job ${job.id} was cancelled after ${human(s)}; nothing more runs. Files it already wrote stay.`);
  } else if (job.status === "lost") {
    lines.push(`Job ${job.id} is lost: its process ended after ${human(s)} without recording how.${job.outputs_dir ? ` Read ${path.join(job.outputs_dir, "_STATUS.json")}.` : ""}`);
  } else {
    const state = job.state ?? "finished";
    lines.push(`Job ${job.id} ended after ${human(s)}: ${state} (exit ${job.exit_code ?? "?"}).`);
    if (state === "delivered") lines.push("The delivery passed the gate; tell the person where the files are.");
    else if (state === "withheld") lines.push("The gate withheld the delivery after its corrections; the findings are in the outputs folder. Tell the person, or ask for a change with revise.");
    else if (state === "quota_wait") lines.push("A runtime's quota ran out; the run resumes after the reset named in _STATUS.json.");
    else if (state === "no_changes_applied") lines.push("The revision changed no file, so the change it asked for was NOT applied and nothing was judged or delivered: the files are the earlier delivery's. Tell the person so, never that it was done; a revise again is the way to try it once more.");
  }
  if (job.project) lines.push(`Project id: ${job.project}`);
  if (job.outputs_dir) lines.push(`Outputs: ${job.outputs_dir}`);
  if (job.status !== "running" && typeof job.cost_usd === "number") lines.push(`Engine cost: US$ ${job.cost_usd.toFixed(4)}`);
  if (job.status === "finished" && job.project && ["delivered", "withheld"].includes(job.state ?? "")) lines.push(`To change it: revise with project "${job.project}".`);
  const failed = job.status === "lost" || (job.status === "finished" && !["delivered", "withheld", "quota_wait"].includes(job.state ?? ""));
  if (failed) {
    const tail = jobLogTail(job, 15);
    if (tail) lines.push("", "Last lines of its output:", tail);
    if (job.log_file) lines.push(`Full output: ${job.log_file}`);
  }
  return lines.join("\n");
}

function store() { return openJobStore(); }

function needJob(args: Record<string, unknown>): Job | ToolResult {
  const id = typeof args.job_id === "string" ? args.job_id.trim() : "";
  if (!JOB_ID_RE.test(id)) return toolError(`job_id must be a job id like job-20261128-190000-a1b2c3 (got "${id}"). job_list shows the jobs of this computer.`);
  const db = store();
  const job = getJob(db, id);
  if (!job) return toolError(`There is no job "${id}" on this computer. job_list shows the jobs that exist.`);
  return refreshJob(db, job, pidAlive);
}

const isResult = (x: Job | ToolResult): x is ToolResult => (x as ToolResult).content !== undefined;

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) throw new CallCancelled();
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(new CallCancelled()); };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Watch a new job for a moment: a refusal or a bad input ends it at once, and
 *  the caller gets that instead of a job id that only fails later. */
async function earlyEnd(id: string, signal: AbortSignal): Promise<Job | null> {
  const deadline = Date.now() + EARLY_EXIT_MS;
  const db = store();
  while (Date.now() < deadline) {
    const raw = getJob(db, id);
    if (!raw) return null;
    const job = refreshJob(db, raw, pidAlive);
    if (job.status !== "running") return job;
    await sleep(200, signal);
  }
  return null;
}

/** Starts the job; for a bot, asks the person first (bot-approval.ts), unless the person turned approvals off. */
async function startJob(kind: "dispatch" | "revise" | "work", script: string, args: string[], ctx: CallContext, label: string, request: string, id?: string): Promise<ToolResult> {
  const caller = botCaller();
  if (!caller) return launchJob(kind, script, args, ctx, label, id);
  if (approvalsSkipped()) {
    const job = id ?? newJobId();
    appendRunEvent(caller.run, { type: "note", job: caller.job, actor: { kind: "bot", id: caller.id, name: caller.name }, data: { started: job, label, how: "approvals-skipped" } });
    return launchJob(kind, script, args, ctx, `${label}, started without asking (approvals.mode skip)`, job, caller.cwd ?? ctx.cwd, withoutBotEnv());
  }
  const question = askApproval(caller, { kind, script, args, label, id: id ?? newJobId(), cwd: caller.cwd ?? ctx.cwd, request });
  if (!question) return toolError("This call already asked the person as often as one call may. Do not start the work another way: say what you would start, and the person can start it.");
  return awaitApproval(caller, question, ctx);
}

const APPROVAL_ID_RE = /^q-[0-9a-z]{6,12}-[0-9a-f]{4}$/;

/** Waits up to TOOL_MAX_WAIT_S for the person, and starts the approved job once. */
async function awaitApproval(caller: BotCaller, question: string, ctx: CallContext): Promise<ToolResult> {
  const deadline = Date.now() + TOOL_MAX_WAIT_S * 1000;
  for (;;) {
    const now = approvalState(caller, question);
    if (now.state === "unknown") return toolError(`There is no approval "${question}" in this call. dispatch or revise gives one.`);
    if (now.state === "refused") {
      if (now.by === "default") return toolError(`Nobody answered in ${APPROVAL_TIMEOUT_MIN} minutes, so the work was not started. Do not start it another way: say what you would have started.`, { approval: question, state: "refused" });
      const said = now.answer && !/^refuse$/i.test(now.answer.trim()) ? ` They said: "${now.answer}".` : "";
      return toolError(`The person did not approve it.${said} Do not start it another way.`, { approval: question, state: "refused", answer: now.answer });
    }
    if (now.state === "approved") {
      const id = now.start.id ?? newJobId();
      const earlier = now.started ?? claimStart(caller, question, id);
      if (earlier) {
        const job = getJob(store(), earlier);
        return job ? ok(`The person approved it, and it already started.\n${describeJob(refreshJob(store(), job, pidAlive))}`, jobSummary(job)) : toolError(`The approved work was claimed as job ${earlier}, which is not in the job store.`);
      }
      return launchJob(now.start.kind, now.start.script, now.start.args, ctx, `${now.start.label}, approved by the person`, id, now.start.cwd, withoutBotEnv());
    }
    if (Date.now() >= deadline) {
      return ok(`Waiting for the person to approve it (until ${now.deadline}). Call approval_wait with id "${question}" to keep waiting; do not ask again.`, { approval: question, state: "waiting", deadline: now.deadline });
    }
    await sleep(1000, ctx.signal);
  }
}

async function toolApprovalWait(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const caller = botCaller();
  if (!caller) return toolError("approval_wait is for bots: anyone else's dispatch starts at once.");
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!APPROVAL_ID_RE.test(id)) return toolError(`id must be the approval id dispatch or revise gave, like q-mx1abc-1f2e (got "${id}").`);
  return awaitApproval(caller, id, ctx);
}

/**
 * Claude Code's question about a tool the bot may not use on its own. Only a
 * connector of the bot's is ever allowed: an "allowed" one at once, an "ask"
 * one when the person approves it. This is the one tool that waits for the
 * person longer than TOOL_MAX_WAIT_S, up to APPROVAL_TIMEOUT_MIN: only Claude
 * Code calls it, and it waits for the answer (measured on 2.1.336: 5 min 10 s).
 */
async function toolPermissionPrompt(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const decide = (decision: Record<string, unknown>) => ok(JSON.stringify(decision));
  const caller = botCaller();
  if (!caller) return decide({ behavior: "deny", message: "Only a bot's runtime asks this." });
  const tool = typeof args.tool_name === "string" ? args.tool_name : "";
  const input = args.input && typeof args.input === "object" && !Array.isArray(args.input) ? args.input : {};
  const connector = connectorOfTool(tool, readBot(caller.id)?.connectors ?? []);
  const note = (allowed: boolean, how: string) =>
    appendRunEvent(caller.run, { type: "note", job: caller.job, actor: { kind: "bot", id: caller.id, name: caller.name }, data: { tool, connector: connector?.name ?? null, allowed, how } });
  const deny = (how: string, message: string) => { note(false, how); return decide({ behavior: "deny", message }); };
  const allow = (how: string) => { note(true, how); return decide({ behavior: "allow", updatedInput: input }); };
  if (!connector) return deny("not-a-connector", `${tool || "That tool"} is not one this bot may use.`);
  const label = connectorLabel(connector.name);
  if (connector.access === "allowed") return allow("allowed");
  if (approvalsSkipped()) return allow("approvals-skipped");
  if (grantedForCall(caller, connector.name)) return allow("approved-for-call");
  const question = askToolUse(caller, { tool, connector: connector.name, prefix: connectorToolPrefix(connector.name), label, input });
  if (!question) return deny("too-many-questions", `This call already asked the person as often as one call may, so ${label} was not used. Do not try it another way: say what you would have done with it.`);
  for (;;) {
    const state = toolUseState(caller, question, label);
    if (state === "approved") return allow("approved");
    if (state === "approved-for-call") {
      grantForCall(caller, connector.name);
      return allow("approved-for-call");
    }
    if (state === "unanswered") return deny(state, `Nobody answered in ${APPROVAL_TIMEOUT_MIN} minutes, so ${label} was not used. Do not try it another way: say what you would have done with it.`);
    if (state !== "waiting") return deny(state, `The person did not approve this use of ${label}. Do not try it another way: say what you would have done with it.`);
    await sleep(1000, ctx.signal);
  }
}

async function launchJob(kind: "dispatch" | "revise" | "work", script: string, args: string[], ctx: CallContext, label: string, id?: string, cwd: string = ctx.cwd, env?: NodeJS.ProcessEnv): Promise<ToolResult> {
  let db;
  try { db = store(); } catch (e) { return toolError(`The job store cannot be opened: ${(e as Error).message}. Run \`nrv doctor\` in a terminal.`); }
  const started = startDetachedJob(db, { id, script, args, command: [kind, ...args], cwd, ...(env ? { env } : {}) });
  if (!started.ok) return toolError(`The ${kind} could not be started in the background: ${started.error}`, jobSummary(started.job));
  const ended = await earlyEnd(started.job.id, ctx.signal);
  // A revision that ended at once without changing a file did its work and applied nothing: that is what it says,
  // not that it never started.
  if (ended && ended.state === "no_changes_applied") {
    return toolError([`The ${kind} ended without changing any file (${jobOutcome(ended).line}).`, describeJob(ended)].join("\n"), jobSummary(ended));
  }
  // Held by the gate is work done and held, not work that never started.
  if (ended && !(ended.status === "finished" && (ended.exit_code === 0 || ended.state === "withheld"))) {
    return toolError([`The ${kind} stopped before it got to work (${jobOutcome(ended).line}).`, describeJob(ended), "Fix what the output says and call it again."].join("\n"), jobSummary(ended));
  }
  const job = ended ?? getJob(db, started.job.id)!;
  if (job.status !== "running") return ok(describeJob(job), jobSummary(job));
  return ok([
    `Started job ${job.id}: ${label}. It runs in the background and goes on if this server stops.`,
    `Next: call job_wait with job_id "${job.id}". It returns within ${TOOL_MAX_WAIT_S} s; while it says running, call it again.`,
    `job_status shows where it is; job_cancel stops it. Its output: ${job.log_file}`,
  ].join("\n"), jobSummary(job));
}

const SLUG_RE = /^[a-z0-9][a-z0-9._-]*$/;
const SQUAD_TARGET_RE = /^[a-z0-9][a-z0-9._-]*(:[A-Za-z0-9][A-Za-z0-9._-]*)?$/;

async function toolDispatch(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const target = args.target;
  const request = typeof args.request === "string" ? args.request : "";
  const slug = typeof args.slug === "string" ? args.slug.trim() : "";
  if (target !== "squad" && target !== "business" && target !== "auto") return toolError('target must be "squad", "business" or "auto".');
  if (!request.trim()) return toolError("request is empty: pass the person's request verbatim.");
  if (target === "squad" && !SQUAD_TARGET_RE.test(slug)) return toolError('target squad needs slug "<squad>:<capability id>" (or "<squad>"), as `find` lists it.');
  if (target === "business" && !SLUG_RE.test(slug)) return toolError("target business needs slug: the business's slug, as `find` lists it.");
  if (target === "auto" && slug) return toolError('target auto routes by itself: omit slug, or use target "squad" or "business" with it.');
  // The same rules as `nrv dispatch`, before anything is created.
  const refusal = dispatchCallerRefusal({ kind: target === "squad" ? "squad" : null, auto: target === "auto", slug: target === "business" ? slug : null }, ctx.cwd);
  if (refusal) return toolError(refusal);
  const id = newJobId();
  const head = target === "squad" ? [`--squad=${slug}`] : target === "business" ? [slug] : ["--auto"];
  // A request that starts like a flag would be read as one: it goes in a brief file, unchanged.
  let brief: string[] = [request];
  if (/^-/.test(request)) {
    const file = jobLogFile(id).replace(/\.log$/, ".brief.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, request, "utf8");
    brief = [`--brief-file=${file}`];
  }
  const outputs = typeof args.outputs_root === "string" && args.outputs_root.trim() ? [`--outputs-root=${path.resolve(ctx.cwd, args.outputs_root.trim())}`] : [];
  const label = target === "auto" ? "the automatic route" : `${target} ${slug}`;
  const specs = Array.isArray(args.skills) ? args.skills.map(v => String(v).trim()).filter(Boolean) : [];
  if (specs.some(v => v.startsWith("-") || v.includes(","))) return toolError("a skill is a catalog id or a source; it must not start with \"-\" or hold a comma.");
  const mode = typeof args.skills_mode === "string" && args.skills_mode.trim() ? args.skills_mode.trim() : "";
  if (mode && !SKILLS_MODE_RE.test(mode)) return toolError("skills_mode is auto, declared or off.");
  const skillFlags = [...specs.map(v => `--skill=${v}`), ...(mode ? [`--skills=${mode}`] : [])];
  const partOf = typeof args.part_of === "string" ? args.part_of.trim() : "";
  if (partOf && !WORK_NAME_RE.test(partOf)) return toolError("part_of is the name of the work: letters, digits, '.', '_' and '-'.");
  const look = typeof args.look === "string" ? args.look : "";
  if (look && !isLook(look)) return toolError("look is text, visual or full.");
  if (look && partOf) return toolError("One part is not judged alone: pass look to work_judge, when every part has ended.");
  const judging = [...(partOf ? [`--part-of=${partOf}`] : []), ...(look ? [`--look=${look}`] : [])];
  return startJob("dispatch", path.join(SCRIPTS, "dispatch.ts"), [...head, ...brief, "--exec", ...outputs, ...skillFlags, ...judging], ctx, label, request, id);
}

async function toolSkillSearch(args: Record<string, unknown>): Promise<ToolResult> {
  const keywords = typeof args.keywords === "string" ? args.keywords.trim() : "";
  if (!keywords) return toolError("keywords is empty.");
  const words = keywords.toLowerCase().split(/\s+/);
  const catalog = listCatalog().filter(s => words.some(w => `${s.id} ${s.what}`.toLowerCase().includes(w)))
    .map(({ id, version, what, not_for, triage, selectable, catalog, needs_runtime }) => ({ id, version, what, not_for, triage, selectable, catalog, needs_runtime }));
  let registry: Awaited<ReturnType<typeof searchRegistry>> | null = null;
  if (args.registry === true) {
    try { registry = await searchRegistry(keywords, { limit: 5 }); } catch (e) { return toolError((e as Error).message); }
  }
  const lines = [
    catalog.length ? `In the catalog:\n${catalog.map(s => `- ${s.id} (${s.triage}): ${s.what.replace(/\s+/g, " ").slice(0, 160)}`).join("\n")}` : "Nothing in the catalog matches.",
    ...(registry ? [registry.unreachable ? `skills.sh: ${registry.unreachable}` : registry.hits.length ? `On skills.sh:\n${registry.hits.map(h => `- ${h.spec} (${h.installs} installs)`).join("\n")}` : "Nothing on skills.sh."] : []),
  ];
  return ok(lines.join("\n\n"), { catalog, registry: registry ? registry.hits : null });
}

async function toolSkillGet(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!id || id.startsWith("-")) return toolError("id is a catalog id or a source.");
  const root = path.join(process.env.NIRVANA_HOME || os.homedir(), ".nirvana", "state", "session-skills");
  try {
    let skill;
    if (isSourceSpec(id)) skill = materializeSourceSkill(id, root, "request", ctx.cwd);
    else {
      const found = findSkill(id);
      if (!found) return toolError(`there is no skill "${id}" in the catalog: skill_search finds one, or pass its source (owner/repo#name).`);
      if (!found.selectable) return toolError(`${id} is quarantined by its triage and is not used until the person releases it: nrv skill release ${id}`);
      skill = materializeCatalogSkill(found, root, "request");
    }
    const file = path.join(skill.path, "SKILL.md");
    const text = fs.readFileSync(file, "utf8");
    return ok([
      `${skill.id} ${skill.version} is at ${skill.path}. Follow its SKILL.md below; paths inside it are relative to that folder.${skill.needs_runtime ? " It ships hooks or a plugin, which are not loaded here." : ""}`,
      "",
      text,
    ].join("\n"), { id: skill.id, version: skill.version, digest: skill.digest, path: skill.path, skill_md: file, triage: skill.triage });
  } catch (e) {
    return toolError((e as Error).message);
  }
}

async function toolRevise(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const project = typeof args.project === "string" ? args.project.trim() : "";
  const change = typeof args.change === "string" ? args.change : "";
  if (!isSafeId(project)) return toolError(`project must be a project id (letters, digits, '.', '_', '-'), as job_status shows it (got "${project}").`);
  if (!change.trim()) return toolError("change is empty: say what to change, in the person's words.");
  if (change.startsWith("--")) return toolError("change must not start with \"--\" (it would be read as a flag): start it with a word.");
  const specs = Array.isArray(args.skills) ? args.skills.map(v => String(v).trim()).filter(Boolean) : [];
  if (specs.some(v => v.startsWith("-") || v.includes(","))) return toolError("a skill is a catalog id or a source; it must not start with \"-\" or hold a comma.");
  const seat = typeof args.seat === "string" ? args.seat.trim() : "";
  if (seat && !SEAT_SLUG.test(seat)) return toolError(`seat must be a member's id as the run's _TEAM.json has it (got "${seat}").`);
  const model = args.model === undefined ? "" : cleanModelId(args.model);
  if (args.model !== undefined && !model) return toolError(`model must be a model id (got "${String(args.model)}").`);
  const effort = typeof args.effort === "string" ? args.effort.trim().toLowerCase() : "";
  if (effort && !isEffortLevel(effort)) return toolError(`effort must be one of ${EFFORT_LEVELS.join(", ")} (got "${effort}").`);
  return startJob("revise", path.join(SCRIPTS, "revise.ts"), [project, change, ...(seat ? [`--seat=${seat}`] : []), ...(model ? [`--model=${model}`] : []), ...(effort ? [`--effort=${effort}`] : []), ...specs.map(v => `--skill=${v}`)], ctx, `revision of ${project}`, change);
}

async function toolWorkJudge(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const work = typeof args.work === "string" ? args.work.trim() : "";
  if (!WORK_NAME_RE.test(work)) return toolError(`work is the name given as part_of (got "${work}").`);
  const look = typeof args.look === "string" ? args.look : "";
  if (look && !isLook(look)) return toolError("look is text, visual or full.");
  const drop = Array.isArray(args.drop) ? args.drop.map((v) => String(v).trim()).filter(Boolean) : [];
  if (drop.some((v) => v.startsWith("-"))) return toolError("drop holds the project ids of parts.");
  const id = newJobId();
  const request = typeof args.request === "string" ? args.request : "";
  const asked: string[] = [];
  if (request.trim()) {
    const file = jobLogFile(id).replace(/\.log$/, ".request.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, request, "utf8");
    asked.push(`--request-file=${file}`);
  }
  return startJob("work", path.join(SCRIPTS, "work.ts"), ["judge", work, ...asked, ...(look ? [`--look=${look}`] : []), ...drop.map((d) => `--drop=${d}`)], ctx, `judgment of ${work}`, request, id);
}

async function toolJobWait(args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  const first = needJob(args);
  if (isResult(first)) return first;
  let timeout = JOB_WAIT_DEFAULT_S;
  if (args.timeout_s !== undefined) {
    const t = Number(args.timeout_s);
    if (!Number.isFinite(t) || t < 0) return toolError(`timeout_s is seconds, 0 to ${TOOL_MAX_WAIT_S}.`);
    timeout = Math.min(TOOL_MAX_WAIT_S, t);
  }
  const db = store();
  const deadline = Date.now() + timeout * 1000;
  let job = first;
  let ticks = 0;
  let nextProgress = 0;
  while (job.status === "running") {
    const now = Date.now();
    if (now >= nextProgress) {
      ctx.progress(++ticks, `job ${job.id} running for ${human(elapsedOf(job))}`);
      nextProgress = now + PROGRESS_EVERY_MS;
    }
    const left = deadline - now;
    if (left <= 0) break;
    await sleep(Math.min(500, left), ctx.signal);
    const raw = getJob(db, job.id);
    if (!raw) break;
    job = refreshJob(db, raw, pidAlive);
  }
  if (job.status === "running") {
    return ok(`Job ${job.id} is still running after ${human(elapsedOf(job))}. Call job_wait again with job_id "${job.id}".`, { ...jobSummary(job), still_running: true });
  }
  return ok(describeJob(job), { ...jobSummary(job), still_running: false });
}

function toolJobCancel(args: Record<string, unknown>): ToolResult {
  const job = needJob(args);
  if (isResult(job)) return job;
  if (job.status !== "running") return ok(`Job ${job.id} is not running (${jobOutcome(job).line}). Nothing to cancel.`, jobSummary(job));
  const r = endJob(store(), job);
  const after = r.job ?? job;
  return ok(`Job ${job.id} cancelled: its processes were ended${job.project ? ` and its run ${job.project} closed` : ""}. Files it already wrote stay where they are.`, jobSummary(after));
}

function toolJobTell(args: Record<string, unknown>): ToolResult {
  const job = needJob(args);
  if (isResult(job)) return job;
  const text = typeof args.message === "string" ? args.message.trim() : "";
  if (!text) return toolError("message is empty: say what should change.");
  if (job.status !== "running") return toolError(`Job ${job.id} is not running (${jobOutcome(job).line}). A change to what it delivered is a revision: revise, with its project id.`);
  const folder = messageFolderOfJob(job);
  if (!folder) return toolError(`Job ${job.id} is running and has not opened its folder yet, so there is nowhere to leave the message: send it again in a few seconds.`);
  const brief = typeof args.brief === "string" && args.brief.trim() ? args.brief : null;
  try {
    const sent = sendRunMessage(folder, { text, via: "mcp", brief, job: job.id });
    const delivery = messageDelivery(runtimeOfJob({ ...job, run_dir: folder }));
    return ok(`Sent to job ${job.id}${sent.brief ? ", with its brief rewritten: the delivery is judged by it now" : ""}. ${delivery.how}`, { job: jobSummary(job), message: sent, delivery });
  } catch (e) {
    return toolError(e instanceof RunMessageRefusal ? e.message : (e as Error).message);
  }
}

function toolJobList(args: Record<string, unknown>): ToolResult {
  const status = typeof args.status === "string" ? args.status as JobStatus : undefined;
  if (status && !["running", "finished", "cancelled", "lost"].includes(status)) return toolError("status is running, finished, cancelled or lost.");
  const limit = Math.max(1, Math.min(100, Number(args.limit) || 20));
  const db = store();
  const jobs = listJobs(db, { limit, status }).map((j) => refreshJob(db, j, pidAlive));
  const text = jobs.length
    ? jobs.map((j) => `${j.id}  ${j.status === "finished" ? (j.state ?? "finished") : j.status}  ${j.project ?? "-"}  ${j.started_at}  nrv ${j.command.slice(0, 2).join(" ")}`).join("\n")
    : (status ? `No ${status} job.` : "No job on this computer yet. dispatch starts one.");
  return ok(text, { jobs: jobs.map(jobSummary) });
}

async function toolFind(args: Record<string, unknown>): Promise<ToolResult> {
  const request = typeof args.request === "string" ? args.request.trim() : "";
  if (!request) return toolError("request is empty: pass the request to find candidates for.");
  const { preflightReindex } = await import("./preflight-index.ts");
  const { renderShortlist, shortlist } = await import("../scripts/find.ts");
  const { createRequire } = await import("node:module");
  const loader = createRequire(import.meta.url)(path.join(import.meta.dir, "registry-loader.js"));
  preflightReindex();
  const list = await shortlist(request, loader.loadAll());
  return ok(renderShortlist(request, list), { shortlist: list as unknown as Record<string, unknown> });
}

function toolTeamCost(args: Record<string, unknown>, ctx: CallContext): ToolResult {
  let dir = ctx.cwd;
  if (typeof args.dir === "string" && args.dir.trim()) dir = path.resolve(ctx.cwd, args.dir.trim());
  else if (typeof args.team === "string" && args.team.trim()) {
    if (!TEAM_SLUG_RE.test(args.team.trim())) return toolError(`"${args.team}" is not a team slug (lowercase letters, digits and '-').`);
    dir = teamHomeDir(args.team.trim());
  }
  const file = teamFileOf(dir);
  if (!fs.existsSync(file)) return toolError(`No team at ${file}. Name the team with team (its slug) or dir (the folder holding .nirvana/team.yaml).`);
  const { spec, problems } = loadTeam(file, scopeLibrary(dir));
  if (!spec || problems.length) return toolError([`${file} has ${problems.length} problem(s); fix them first (\`nrv team sync\` lists them too):`, ...problems.map((p) => `  - ${p}`)].join("\n"));
  const project = typeof args.project === "string" && args.project.trim() ? args.project.trim() : null;
  const folder = teamProjectFolder(spec, project && !path.isAbsolute(project) && fs.existsSync(path.join(ctx.cwd, project)) ? path.join(ctx.cwd, project) : project);
  if (!folder) return toolError(project ? `No project folder "${project}" (looked in ${spec.output_root} too).` : `The team has no project yet under ${spec.output_root}.`);
  const { c, file: costFile } = writeTeamCost(spec, folder);
  const usd = (n: number) => `US$ ${n.toFixed(4)}`;
  const lines = [
    `Project ${folder} (${c.window.from} to ${c.window.to})`,
    `Total: ${usd(c.total_usd)}`,
    `  Hermes ${usd(c.sources.hermes)} · OpenBot ${usd(c.sources.openbot)} · engine ${usd(c.sources.engine)}`,
    ...c.members.map((m) => `  ${m.name} (${m.host} ${m.where}): ${usd(m.cost_usd)} over ${m.items} ${m.host === "hermes" ? "session(s)" : "record(s)"}${m.unpriced ? `, ${m.unpriced} with no price` : ""}`),
    ...c.engine.map((e) => `  engine dispatch ${e.project_id}: ${usd(e.cost_usd)}`),
    ...(!c.members.length && !c.engine.length ? ["  Nothing recorded for this project on Hermes, OpenBot or in the engine's audit."] : []),
    `Written: ${costFile}. The amounts are estimates at list prices; how each is counted is in its "basis".`,
  ];
  const { snapshot: _snapshot, ...rest } = c;
  return ok(lines.join("\n"), { file: costFile, ...rest } as unknown as Record<string, unknown>);
}

function toolLessonsList(args: Record<string, unknown>): ToolResult {
  const status = typeof args.status === "string" ? args.status : "pending";
  if (!["pending", "accepted", "rejected", "all"].includes(status)) return toolError(`status is pending, accepted, rejected or all (got "${status}").`);
  const entity = typeof args.entity === "string" && args.entity.trim() ? args.entity.trim() : undefined;
  const lessons = listLessons({ ...(status === "all" ? {} : { status: status as LessonStatus }), ...(entity ? { entity } : {}) }).filter(isLesson);
  const left = correctionsState();
  const unread = left.fresh ? `\n${left.fresh} correction(s) not read yet: nrv lessons digest looks for lessons in them (one model call).` : "";
  const text = (lessons.length
    ? lessons.map((l) => `${l.id} [${l.status}] ${entitiesOf(l).join(", ")} · seat ${l.seat} (${l.level}): ${l.rule} Why: ${l.why}. Invalidated when: ${l.invalidated_when}.`).join("\n")
    : `No ${status === "all" ? "" : `${status} `}lesson.`) + unread;
  return ok(text, { lessons: lessons as unknown as Record<string, unknown>[], corrections: left } as Record<string, unknown>);
}

/** Accept or reject: the person's decision. A bot's call is refused, never taken as one. */
function toolLessonDecide(action: "accept" | "reject", args: Record<string, unknown>): ToolResult {
  if (botCaller()) return toolError("Only the person accepts or rejects a lesson: ask them, then they decide in Nirvana Desktop or with `nrv lessons`.");
  const id = typeof args.id === "string" ? args.id.trim() : "";
  if (!isLessonId(id)) return toolError(`id must be a lesson id like L-0a1b2c3d4e, as lessons_list shows it (got "${id}").`);
  const level = typeof args.level === "string" ? args.level : undefined;
  if (level && !LESSON_LEVELS.includes(level as LessonLevel)) return toolError(`level is case, class or all (got "${level}").`);
  const text = (k: string) => (typeof args[k] === "string" ? (args[k] as string) : undefined);
  try {
    const lesson = action === "accept"
      ? acceptLesson(id, { rule: text("rule"), why: text("why"), invalidated_when: text("invalidated_when"), ...(level ? { level: level as LessonLevel } : {}) })
      : rejectLesson(id);
    const file = seatLessonsFile(lesson.entity, lesson.seat);
    return ok(action === "accept" ? `Accepted ${id}: the next run of ${entitiesOf(lesson).join(", ")} carries it for seat ${lesson.seat}.` : `Rejected ${id}.`, { lesson: lesson as unknown as Record<string, unknown>, file });
  } catch (e) {
    return toolError((e as Error).message);
  }
}

export async function callTool(name: string, args: Record<string, unknown>, ctx: CallContext): Promise<ToolResult> {
  switch (name) {
    case "find": return toolFind(args);
    case "dispatch": return toolDispatch(args, ctx);
    case "skill_search": return toolSkillSearch(args);
    case "skill_get": return toolSkillGet(args, ctx);
    case "job_status": { const j = needJob(args); return isResult(j) ? j : ok(describeJob(j), jobSummary(j)); }
    case "job_wait": return toolJobWait(args, ctx);
    case "job_cancel": return toolJobCancel(args);
    case "job_tell": return toolJobTell(args);
    case "job_list": return toolJobList(args);
    case "revise": return toolRevise(args, ctx);
    case "work_judge": return toolWorkJudge(args, ctx);
    case "team_cost": return toolTeamCost(args, ctx);
    case "lessons_list": return toolLessonsList(args);
    case "lessons_accept": return toolLessonDecide("accept", args);
    case "lessons_reject": return toolLessonDecide("reject", args);
    case "approval_wait": return toolApprovalWait(args, ctx);
    case "permission_prompt": return toolPermissionPrompt(args, ctx);
  }
  throw new Error(`unknown tool ${name}`);
}

// ── JSON-RPC over stdio ──────────────────────────────────────────────

type Id = string | number;
interface RpcError { code: number; message: string; data?: unknown }

export interface ServerOptions {
  write?: (line: string) => void;
  cwd?: string;
  log?: (line: string) => void;
  /** The tools of another door to the engine (lib/cloud), in place of the ones a host on this computer gets. */
  door?: {
    tools: ToolDef[];
    call: (name: string, args: Record<string, unknown>, ctx: CallContext) => Promise<ToolResult>;
    instructions: string;
    /** Handshake versions answered with the one the client asked for, besides this server's own. */
    legacyVersions?: readonly string[];
  };
}

/** The protocol state of one stdio connection. `handleLine` takes one line of
 *  input; replies go to `write`, one JSON message per line. */
export class McpServer {
  private write: (line: string) => void;
  private log: (line: string) => void;
  private cwd: string;
  private door: ServerOptions["door"];
  private inflight = new Map<string, AbortController>();
  private pending = new Set<Promise<void>>();
  /** The legacy version an `initialize` negotiated, if one did. */
  legacyVersion: string | null = null;
  private serverInfo = { name: "nirvana", title: "Nirvana-OS", version: engineVersion() };

  constructor(opts: ServerOptions = {}) {
    this.write = opts.write ?? ((line) => { process.stdout.write(line + "\n"); });
    this.log = opts.log ?? ((line) => { process.stderr.write(`[nrv mcp] ${line}\n`); });
    this.cwd = opts.cwd ?? process.cwd();
    this.door = opts.door;
  }

  private tools(): ToolDef[] { return this.door?.tools ?? listedTools(); }

  private send(msg: Record<string, unknown>): void { this.write(JSON.stringify({ jsonrpc: "2.0", ...msg })); }
  private reply(id: Id, result: unknown): void { this.send({ id, result }); }
  private fail(id: Id | null, error: RpcError): void { this.send({ id, error }); }

  handleLine(raw: string): void {
    const line = raw.replace(/\r$/, "").trim();
    if (!line) return;
    let msg: any;
    try { msg = JSON.parse(line); } catch { this.fail(null, { code: -32700, message: "Parse error: each line must be one JSON-RPC message" }); return; }
    if (Array.isArray(msg)) { this.fail(null, { code: -32600, message: "Invalid Request: batches are not supported; send one message per line" }); return; }
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") { this.fail(msg?.id ?? null, { code: -32600, message: "Invalid Request: jsonrpc must be \"2.0\"" }); return; }
    if (typeof msg.method !== "string") return; // a response: this server sends no requests
    if (msg.id === undefined || msg.id === null) { this.notification(msg.method, msg.params ?? {}); return; }
    const p = this.request(msg.id, msg.method, msg.params ?? {}).catch((e) => {
      this.log(`${msg.method} failed: ${(e as Error)?.stack ?? e}`);
      this.fail(msg.id, { code: -32603, message: `Internal error: ${(e as Error)?.message ?? e}` });
    });
    this.pending.add(p);
    p.finally(() => this.pending.delete(p));
  }

  /** Wait for every request in flight (the tests, and a clean exit). */
  async drain(): Promise<void> { while (this.pending.size) await Promise.all([...this.pending]); }

  /** Abort every request in flight: stdin closed, nobody will read the answers. */
  abortAll(): void { for (const c of this.inflight.values()) c.abort(); }

  private notification(method: string, params: any): void {
    if (method === "notifications/cancelled") {
      const key = params?.requestId !== undefined ? String(params.requestId) : "";
      const c = this.inflight.get(key);
      if (c) { this.log(`request ${key} cancelled${params?.reason ? `: ${params.reason}` : ""}`); c.abort(); }
      return;
    }
    // notifications/initialized and anything else: nothing to do.
  }

  private async request(id: Id, method: string, params: any): Promise<void> {
    const meta = params && typeof params._meta === "object" && params._meta ? params._meta : {};
    const requested = meta[META_VERSION];
    const modern = typeof requested === "string";
    if (modern && !SUPPORTED_VERSIONS.includes(requested)) {
      this.fail(id, { code: UNSUPPORTED_VERSION, message: "Unsupported protocol version", data: { supported: SUPPORTED_VERSIONS, requested } });
      return;
    }
    const complete = (result: Record<string, unknown>) => (modern
      ? { resultType: "complete", ...result, _meta: { ...(result._meta as object ?? {}), [META_SERVER_INFO]: this.serverInfo } }
      : result);

    switch (method) {
      case "initialize": {
        const asked = typeof params?.protocolVersion === "string" ? params.protocolVersion : "";
        // initialize is the legacy era. The legacy version this server speaks is
        // 2025-11-25; asked for another, it answers with that one (the client
        // decides whether it can go on), as the legacy lifecycle prescribes.
        const version = this.door?.legacyVersions?.includes(asked) ? asked : PROTOCOL_LEGACY;
        this.legacyVersion = version;
        if (asked && asked !== version) this.log(`initialize asked for ${asked}; answering ${version}`);
        this.reply(id, { protocolVersion: version, capabilities: { tools: { listChanged: false } }, serverInfo: this.serverInfo, instructions: this.door?.instructions ?? SERVER_INSTRUCTIONS });
        return;
      }
      case "server/discover":
        this.reply(id, {
          resultType: "complete", supportedVersions: SUPPORTED_VERSIONS, capabilities: { tools: {} },
          _meta: { [META_SERVER_INFO]: this.serverInfo }, instructions: this.door?.instructions ?? SERVER_INSTRUCTIONS, ttlMs: 3_600_000, cacheScope: "private",
        });
        return;
      case "ping":
        this.reply(id, complete({}));
        return;
      case "tools/list":
        this.reply(id, complete({ tools: this.tools(), ...(modern ? { ttlMs: 3_600_000, cacheScope: "private" } : {}) }));
        return;
      case "tools/call": {
        const name = typeof params?.name === "string" ? params.name : "";
        if (!this.tools().some((t) => t.name === name)) {
          this.fail(id, { code: -32602, message: `Unknown tool "${name}". tools/list names them: ${this.tools().map((t) => t.name).join(", ")}` });
          return;
        }
        const args = params?.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
        const token = meta.progressToken;
        const key = String(id);
        const controller = new AbortController();
        this.inflight.set(key, controller);
        let last = 0;
        const ctx: CallContext = {
          cwd: this.cwd, signal: controller.signal,
          progress: (progress, message, total) => {
            if ((typeof token !== "string" && typeof token !== "number") || controller.signal.aborted || progress <= last) return;
            last = progress;
            this.send({ method: "notifications/progress", params: { progressToken: token, progress, ...(total !== undefined ? { total } : {}), message } });
          },
        };
        try {
          let result: ToolResult;
          try { result = await (this.door?.call ?? callTool)(name, args, ctx); }
          catch (e) {
            if (e instanceof CallCancelled) throw e;
            this.log(`${name}: ${(e as Error)?.stack ?? e}`);
            result = toolError(`${name} failed inside the engine: ${(e as Error)?.message ?? e}. Run \`nrv doctor\` in a terminal, or try again.`);
          }
          if (!controller.signal.aborted) this.reply(id, complete(result as unknown as Record<string, unknown>));
        } catch (e) {
          if (!(e instanceof CallCancelled)) throw e;
          // A cancelled request gets no answer.
        } finally { this.inflight.delete(key); }
        return;
      }
      default:
        this.fail(id, { code: -32601, message: `Method not found: ${method}` });
    }
  }
}

/** Serve on this process's stdin and stdout until stdin closes. */
export async function serveStdio(): Promise<void> {
  // stdout is the protocol channel: nothing else may reach it.
  const toErr = (...a: unknown[]) => { process.stderr.write(a.map((x) => (typeof x === "string" ? x : Bun.inspect(x))).join(" ") + "\n"); };
  console.log = toErr; console.info = toErr; console.debug = toErr; console.warn = toErr;
  const server = new McpServer();
  let buffer = "";
  process.stdin.setEncoding("utf8");
  await new Promise<void>((resolve) => {
    process.stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        server.handleLine(line);
      }
    });
    process.stdin.on("end", () => { if (buffer.trim()) server.handleLine(buffer); buffer = ""; resolve(); });
    process.stdin.on("error", () => resolve());
  });
  // The client closed its side: answer what is quick, give up a long wait after
  // a few seconds. The jobs themselves go on either way.
  await Promise.race([server.drain(), new Promise((r) => setTimeout(r, 5_000))]);
  server.abortAll();
  await server.drain();
}

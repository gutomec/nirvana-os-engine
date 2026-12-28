// work-plan.ts — a plan as whoever organizes the work writes it: the parts,
// who does each one, and which parts each one waits for.
//
// The multi-target engine runs plan files in its own shape (a graph of nodes
// and edges, scripts/multi-target.ts). That shape is the engine's; a chief of
// staff or an agent organizing a request should not have to know it. This file
// reads the plain shape and turns it into that one:
//
//   {
//     "work": "cafe-launch",                      optional: the work's name
//     "request": "the whole request, verbatim",
//     "runtime": "claude-code",                   optional: for every part
//     "max_cost_usd": 3,                          optional: the most one run of the plan may cost
//     "facts": ["price of the plan: US$ 29 a month"],  optional: what more than one part states, settled first
//     "parts": [
//       { "id": "brand", "business": "brandcraft", "brief": "..." },
//       { "id": "page", "squad": "web-squad:landing", "brief_file": "briefs/page.md", "after": ["brand"] },
//       { "id": "review", "agent": "a senior editor", "brief": "...", "after": ["brand", "page"], "runtime": "codex" }
//     ]
//   }
//
// Parts that wait for nothing start together; each of the others starts when
// every part it waits for is delivered, and reads their deliveries from disk.
// Every problem is reported at once, with the part it is in.
//
// Pure except for `readBrief`, which the caller gives.

import { PLAN_SCHEMA_VERSION, type MultiTargetPlanFile, type PlanIssue } from "../scripts/multi-target.ts";

export const WORK_PLAN_SCHEMA = "nirvana.work-plan/v1";

export interface WorkPlanPart {
  id: string;
  business?: string;
  squad?: string;
  /** A role no business or squad covers: the runtime's generalist does it. `true` names the role by the id. */
  agent?: string | true;
  brief?: string;
  brief_file?: string;
  after?: string[];
  runtime?: string;
  model?: string;
  /** low | medium | high | xhigh | max: of this part's worker, over the person's setting. */
  effort?: string;
  skills?: string[];
  skills_mode?: "auto" | "fill" | "declared" | "off";
  intake?: Record<string, string>;
  ask_person?: boolean;
  safe?: boolean;
}

export interface WorkPlan {
  schemaVersion?: string;
  work?: string;
  request: string;
  runtime?: string;
  /** The most one run of the plan may cost (USD): no part starts once what the parts reported reaches it. */
  max_cost_usd?: number;
  /** Numbers, names, prices and dates more than one part states, one a line: every part and the judge read them. */
  facts?: string[];
  parts: WorkPlanPart[];
}

const PART_ID = /^[a-z0-9][a-z0-9-]{2,39}$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SQUAD = /^[A-Za-z0-9][A-Za-z0-9._-]*(:[A-Za-z0-9._-]+)?$/;
const OPTION_KEYS = ["runtime", "model", "effort", "skills", "skills_mode", "intake", "ask_person", "safe"] as const;
const KNOWN_KEYS = new Set(["id", "business", "squad", "agent", "brief", "brief_file", "after", ...OPTION_KEYS]);

/** A file in the plain shape: parts, and no engine schema named. */
export function isWorkPlan(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const value = raw as Record<string, unknown>;
  return Array.isArray(value.parts) && (value.schemaVersion === undefined || value.schemaVersion === WORK_PLAN_SCHEMA);
}

/** The work's name in the characters a project id takes, when the plan gives one. */
export function workName(raw: unknown): string | undefined {
  const work = (raw as { work?: unknown } | null)?.work;
  if (typeof work !== "string") return undefined;
  // A slug, as a folder made from a typed name: no accent, no space.
  const name = work.normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+|-+$/g, "").slice(0, 60);
  return name || undefined;
}

const who = (part: WorkPlanPart): string =>
  part.business ? `business ${part.business}` : part.squad ? `squad ${part.squad}` : `agent-x as ${typeof part.agent === "string" ? part.agent : part.id}`;

/** A brief written in a template: three or more `## ` sections, or the slim template's labels (Goal, Done when). */
export function isWrittenBrief(text: string): boolean {
  return (text.match(/^## \S/gm) ?? []).length >= 3 || (/^goal\s*:/im.test(text) && /^done when\s*:/im.test(text));
}

/** A brief written in a template goes as written; plain words become the part of a six-section brief. */
export function partBriefOf(plan: WorkPlan, part: WorkPlanPart, text: string): string {
  if (isWrittenBrief(text)) return text.trim() + "\n";
  const after = part.after ?? [];
  const others = plan.parts.filter((other) => other !== part).map((other) => {
    const first = (other.brief ?? "").split("\n").map((line) => line.trim()).find(Boolean) ?? "its part of the request";
    const reads = (other.after ?? []).includes(part.id) ? " (it reads what you deliver)" : "";
    return `- ${other.id}, ${who(other)}: ${first.length > 140 ? first.slice(0, 137) + "..." : first}${reads}`;
  });
  const role = typeof part.agent === "string" ? `\n\nYour role: ${part.agent}.` : "";
  return [
    "## Request (verbatim)", plan.request.trim(), "",
    "## Decisions", "- None.", "",
    "## Your part", `${text.trim()}${role}`, "",
    "Delivered by others, not by you:", others.join("\n") || "- None.", "",
    "## Inputs", after.length ? after.map((id) => `- What ${id} delivered: its folder is named in your instruction file. Read it before you start.`).join("\n") : "- None.", "",
    "## Done when", `- What "Your part" names is delivered, consistent with the request. (blocking)`, "",
    "## Output", "What your part is made of, in the formats the request implies.", "",
  ].join("\n");
}

/** A circle of parts waiting for each other, as `a → b → a`, or null. */
function circle(parts: WorkPlanPart[]): string[] | null {
  const after = new Map(parts.map((part) => [part.id, (part.after ?? []).filter((id) => id !== part.id)]));
  const state = new Map<string, "open" | "done">();
  const trail: string[] = [];
  const visit = (id: string): string[] | null => {
    if (state.get(id) === "done") return null;
    if (state.get(id) === "open") return [...trail.slice(trail.indexOf(id)), id];
    state.set(id, "open");
    trail.push(id);
    for (const next of after.get(id) ?? []) {
      if (!after.has(next)) continue;
      const found = visit(next);
      if (found) return found;
    }
    trail.pop();
    state.set(id, "done");
    return null;
  };
  for (const part of parts) {
    const found = visit(part.id);
    if (found) return found;
  }
  return null;
}

/** The plain shape, checked, as the engine's plan file. `readBrief` reads a part's brief_file. */
export function workPlanToPlan(raw: unknown, readBrief: (file: string) => string, projectId?: string): { plan: MultiTargetPlanFile | null; issues: PlanIssue[] } {
  const issues: PlanIssue[] = [];
  const value = raw as Partial<WorkPlan> & Record<string, unknown>;
  if (typeof value.request !== "string" || !value.request.trim()) issues.push({ path: "/request", message: "the whole request, in words, is required: every part reads it" });
  if (value.runtime !== undefined && (typeof value.runtime !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(value.runtime))) issues.push({ path: "/runtime", message: "a runtime id, such as claude-code or codex" });
  if (value.max_cost_usd !== undefined && !(typeof value.max_cost_usd === "number" && Number.isFinite(value.max_cost_usd) && value.max_cost_usd > 0)) issues.push({ path: "/max_cost_usd", message: "an amount in USD above 0" });
  if (value.facts !== undefined && !(Array.isArray(value.facts) && value.facts.every((fact) => typeof fact === "string" && fact.trim()))) issues.push({ path: "/facts", message: "a list of texts, one fact each: what it is and its value" });
  for (const key of Object.keys(value)) if (!["schemaVersion", "work", "request", "runtime", "max_cost_usd", "facts", "parts"].includes(key)) issues.push({ path: `/${key}`, message: "not a field of a work plan (work, request, runtime, max_cost_usd, facts, parts)" });
  const parts = (value.parts ?? []) as WorkPlanPart[];
  if (!parts.length) issues.push({ path: "/parts", message: "a plan has at least one part" });

  const ids = new Set<string>();
  const briefs = new Map<string, string>();
  parts.forEach((part, index) => {
    const at = `/parts/${index}`;
    if (!part || typeof part !== "object") { issues.push({ path: at, message: "a part is an object with id, who does it and its brief" }); return; }
    for (const key of Object.keys(part)) if (!KNOWN_KEYS.has(key)) issues.push({ path: `${at}/${key}`, message: "not a field of a part" });
    if (typeof part.id !== "string" || !PART_ID.test(part.id) || part.id === "brief-main") {
      issues.push({ path: `${at}/id`, message: "3 to 40 lowercase letters, digits or hyphens, starting with a letter or digit" });
    } else if (ids.has(part.id)) issues.push({ path: `${at}/id`, message: `another part is already called ${part.id}` });
    else ids.add(part.id);
    const doers = [part.business !== undefined, part.squad !== undefined, part.agent !== undefined].filter(Boolean).length;
    if (doers !== 1) issues.push({ path: at, message: "say who does the part with exactly one of business, squad or agent" });
    if (part.business !== undefined && (typeof part.business !== "string" || !SLUG.test(part.business))) issues.push({ path: `${at}/business`, message: "a business slug" });
    if (part.squad !== undefined && (typeof part.squad !== "string" || !SQUAD.test(part.squad))) issues.push({ path: `${at}/squad`, message: "a squad slug, optionally with :<capability>" });
    if (part.agent !== undefined && part.agent !== true && (typeof part.agent !== "string" || !part.agent.trim() || part.agent.length > 120)) {
      issues.push({ path: `${at}/agent`, message: "true, or the role in a few words (at most 120 characters)" });
    }
    if ((part.brief === undefined) === (part.brief_file === undefined)) issues.push({ path: at, message: "give the part's brief in brief or in brief_file, one of them" });
    else if (part.brief !== undefined) {
      if (typeof part.brief !== "string" || !part.brief.trim()) issues.push({ path: `${at}/brief`, message: "the brief is text" });
      else if (typeof part.id === "string") briefs.set(part.id, part.brief);
    } else {
      try {
        const text = readBrief(String(part.brief_file));
        if (!text.trim()) issues.push({ path: `${at}/brief_file`, message: "the file is empty" });
        else if (typeof part.id === "string") briefs.set(part.id, text);
      } catch (error) {
        issues.push({ path: `${at}/brief_file`, message: `cannot read it: ${(error as Error).message}` });
      }
    }
    if (part.after !== undefined && (!Array.isArray(part.after) || part.after.some((id) => typeof id !== "string"))) issues.push({ path: `${at}/after`, message: "the ids of the parts this one waits for" });
  });
  parts.forEach((part, index) => {
    for (const [i, id] of (Array.isArray(part?.after) ? part.after : []).entries()) {
      if (id === part.id) issues.push({ path: `/parts/${index}/after/${i}`, message: "a part cannot wait for itself" });
      else if (!ids.has(id)) issues.push({ path: `/parts/${index}/after/${i}`, message: `no part is called ${id}` });
    }
  });
  if (!issues.length) {
    const found = circle(parts);
    if (found) issues.push({ path: "/parts", message: `these parts wait for each other in a circle, so none could start: ${found.join(" → ")}` });
  }
  if (issues.length) return { plan: null, issues };

  const plan = value as WorkPlan;
  const nodes: MultiTargetPlanFile["graph"]["nodes"] = [{ id: "brief-main", type: "brief" }];
  const edges: MultiTargetPlanFile["graph"]["edges"] = [];
  const nodeBriefs: Record<string, string> = {};
  for (const part of parts) {
    const options = Object.fromEntries(OPTION_KEYS.filter((key) => part[key] !== undefined).map((key) => [key, part[key]]));
    const slug = part.business ?? part.squad;
    nodes.push({
      id: part.id,
      type: part.business ? "company" : part.squad ? "squad" : "agent",
      payload: { ...(slug ? { slug } : {}), ...options },
    } as MultiTargetPlanFile["graph"]["nodes"][number]);
    nodeBriefs[part.id] = partBriefOf(plan, part, briefs.get(part.id)!);
    const after = [...new Set(part.after ?? [])];
    if (!after.length) edges.push({ id: `brief-${part.id}`, source: "brief-main", target: part.id, type: "briefs" });
    for (const id of after) edges.push({ id: `${part.id}-after-${id}`, source: part.id, target: id, type: "depends_on" });
  }
  return {
    plan: {
      schemaVersion: PLAN_SCHEMA_VERSION,
      ...(projectId ?? workName(raw) ? { projectId: projectId ?? workName(raw) } : {}),
      brief: plan.request.trim(),
      briefs: nodeBriefs,
      graph: { nodes, edges },
      ...(plan.runtime ? { runtime: plan.runtime } : {}),
      ...(plan.max_cost_usd !== undefined ? { maxCostUsd: plan.max_cost_usd } : {}),
      ...(plan.facts?.length ? { facts: plan.facts } : {}),
    } as MultiTargetPlanFile,
    issues: [],
  };
}

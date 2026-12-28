// run-skills.ts — which Agent Skills a dispatch brings, and where the worker finds them (0.19.23).
//
// Three sources, in this order of authority:
//   1. the request: `--skill <id | owner/repo[/path][@sha] | owner/repo#name | folder>`; it wins over everything, and a
//      name the catalog does not have is looked up on skills.sh and imported into the catalog, triaged, before use;
//   2. what the business, its seats or the squad list under `skills:`; a name there is never looked up on skills.sh;
//   3. the engine's own pick, by `skills.select` (auto | declared | off), from where `skills.source` allows
//      (declared | catalog | registry), at the triage `skills.trust` accepts (ok | review). A skill from a source with
//      findings to review never comes in on the engine's own pick.
//
// The engine picks every skill the work needs, with no ceiling on how many (0.19.42), and a skill that points to another
// by path (`../<id>/`) brings that one too.
//
// The run's report keeps every skill considered: the ones loaded and the ones left out, each with its reason.
//
// The chosen skills are copied, checked against their digest, into a folder of the engine's own state, outside the
// project and outside every runtime's configuration. The worker reads them by path; its runtime keeps every tool,
// MCP server and skill the person installed. The copies go when the dispatch process ends; the pins stay in the
// state folder and in the audit, so a revision brings the same skills back.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  addToCatalog, callingProcess, findSkill, findingsLine, isSourceSpec, listCatalog, materializeCatalogSkill, materializeSourceSkill, ReviewRefused, searchRegistry,
  markSkillsUnread, openedSkills, pointedSkills, skillsDirective, splitSpec, type CatalogSkill, type MaterializedSkill, type SkillPin,
} from "../../_shared/lib/skill-catalog.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { extractJsonWithKeys } from "../../_shared/lib/model-json.ts";
import { runHeadless, type Runtime, type RunHeadlessOpts, type RunHeadlessResult } from "./host-agent-driver.ts";
import { routerCwd } from "./agentic-router.ts";
import YAML from "yaml";
import { routerEffort, runChoice } from "./agentic-router.ts";

export type SelectMode = { kind: "auto" } | { kind: "declared" } | { kind: "off" };

export interface SkillsPolicy {
  select: SelectMode;
  source: "declared" | "catalog" | "registry";
  trust: "ok" | "review";
}

export function parseSelect(text: string): SelectMode {
  const t = text.trim().toLowerCase();
  // Until 0.19.41 the pick had a ceiling: `fill` (two) and `top:N`. A setting or a flag that still says so means the pick.
  if (t === "fill" || /^top:[1-5]$/.test(t)) return { kind: "auto" };
  if (t === "auto" || t === "declared" || t === "off") return { kind: t };
  throw new Error(`skills: "${text}" is not auto, declared or off`);
}

/** The settings, with this dispatch's own `--skills` over them. */
export function skillsPolicy(override?: string | null, cwd?: string): SkillsPolicy {
  return {
    select: parseSelect(override || String(resolveSetting("skills.select", { cwd }).value)),
    source: resolveSetting("skills.source", { cwd }).value as SkillsPolicy["source"],
    trust: resolveSetting("skills.trust", { cwd }).value as SkillsPolicy["trust"],
  };
}

/** Whether the engine may add skills on its own. */
export const enginePicks = (policy: SkillsPolicy): boolean => policy.select.kind === "auto" && policy.source !== "declared";

/** The `skills:` list of a manifest or a seat's front matter: ids or sources, as text. */
export function declaredSkills(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(v => (typeof v === "string" ? v : v && typeof v === "object" ? String((v as { id?: unknown; source?: unknown }).source ?? (v as { id?: unknown }).id ?? "") : ""))
    .map(v => v.trim()).filter(Boolean);
}

/** The `skills:` a squad.yaml or business.yaml lists. A missing or unreadable file lists none. */
export function manifestSkills(dir: string | null, file: "squad.yaml" | "business.yaml"): string[] {
  if (!dir) return [];
  try { return declaredSkills((YAML.parse(fs.readFileSync(path.join(dir, file), "utf8")) ?? {}).skills); } catch { return []; }
}

/** Who a squad or a business is, for the engine's pick: what its manifest says it does and how, and the capability asked of a squad. */
export function manifestWork(dir: string | null, file: "squad.yaml" | "business.yaml", capabilityId?: string): string {
  if (!dir) return "";
  try {
    const m = (YAML.parse(fs.readFileSync(path.join(dir, file), "utf8")) ?? {}) as { name?: unknown; description?: unknown; capabilities?: { id?: unknown; description?: unknown }[] };
    const capability = capabilityId && Array.isArray(m.capabilities) ? m.capabilities.find(k => k?.id === capabilityId) : undefined;
    const said = [m.description, capability?.description].filter((t): t is string => typeof t === "string" && !!t.trim()).map(t => t.replace(/\s+/g, " ").trim());
    return said.length ? `${typeof m.name === "string" ? m.name : path.basename(dir)}: ${said.join(" ")}` : "";
  } catch { return ""; }
}

/** The `skills:` each seat of a business lists in its front matter (employees/*.md). */
export function seatSkills(bizDir: string | null): string[] {
  if (!bizDir) return [];
  const dir = path.join(bizDir, "employees");
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter(f => f.endsWith(".md")).sort(); } catch { return []; }
  const out: string[] = [];
  for (const f of files) {
    try {
      const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(fs.readFileSync(path.join(dir, f), "utf8"));
      if (m) out.push(...declaredSkills((YAML.parse(m[1]!) ?? {}).skills));
    } catch { /* a seat that does not parse lists none */ }
  }
  return [...new Set(out)];
}

export function runSkillsRoot(projectId: string, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env.NIRVANA_HOME || os.homedir(), ".nirvana", "state", "run-skills", projectId);
}

const pinsFile = (projectId: string, env: NodeJS.ProcessEnv = process.env) => `${runSkillsRoot(projectId, env)}.json`;

/**
 * One skill a run weighed. Loaded: `requested`, `declared`, `picked` (the engine's pick), `companion` (another skill of
 * the run points to it by path) or `restored` (a revision). Left out: `cap` (a second one from skills.sh), `low_fit`
 * (offered to the pick, not chosen), `triage` (quarantined, or findings the policy does not take), `not_found`,
 * `changed` (its source no longer gives what the run had) or `error`.
 */
export interface ConsideredSkill {
  id: string;
  from: "request" | "declared" | "catalog" | "registry" | "revision";
  loaded: boolean;
  reason: "requested" | "declared" | "picked" | "companion" | "restored" | "cap" | "low_fit" | "triage" | "not_found" | "changed" | "error";
  detail?: string;
}

export interface RunSkills {
  skills: MaterializedSkill[];
  /** The text appended to the worker's directive; empty when the run has no skill. */
  directive: string;
  /** What could not come, and why, in plain words for the report. */
  notes: string[];
  /** Every skill weighed, loaded or left out, with its reason. */
  considered: ConsideredSkill[];
  costUsd: number | null;
}

/** What the audit and the pins file keep of a skill: no local path. */
export const toPin = ({ path: _p, needs_runtime: _n, findings: _f, ...pin }: MaterializedSkill): SkillPin => pin;

export interface PlanArgs {
  projectId: string;
  /** The request, for the engine's own pick. */
  brief: string;
  /** Who does it and how it works (`manifestWork`): a team's own method needs skills the request does not name. */
  worker?: string;
  requested: string[];
  declared: string[];
  /** A revision: the skills the run already has, which stay; `brief` is then the change, and the pick looks for what it needs besides them. */
  already?: RunSkills;
  policy: SkillsPolicy;
  runtime: Runtime;
  cwd?: string;
  maxBudgetUsd?: number;
  runHeadlessImpl?: (opts: RunHeadlessOpts) => RunHeadlessResult;
  searchImpl?: typeof searchRegistry;
  catalogImpl?: () => CatalogSkill[];
  addImpl?: typeof addToCatalog;
  env?: NodeJS.ProcessEnv;
}

const allowed = (skill: CatalogSkill, trust: SkillsPolicy["trust"]) => skill.selectable && (skill.triage === "ok" || trust === "review");

/** One answer-only call over the catalog's cards, whole, and the request, whole: every skill this work needs. */
function choose(args: PlanArgs, candidates: CatalogSkill[], chosen: string[]): { ids: string[]; keywords: string | null; costUsd: number | null; error?: string } {
  const registry = args.policy.source === "registry";
  const cards = candidates.map(c => `- ${c.id}: ${c.what.replace(/\s+/g, " ")}${c.not_for ? ` Not for: ${c.not_for.replace(/\s+/g, " ")}` : ""}`).join("\n");
  const system = [
    "You pick Agent Skills for a piece of work. A skill is a set of instructions and files an agent follows; it helps only when its deliverable matches a part of the work.",
    "From the CATALOG in the message, pick every skill the work needs, as many as that is. Pick one only when it covers a real part of this work that no skill already chosen covers: resembling the subject is not enough, and picking none is a good answer when nothing fits.",
    args.worker ? "WHO DOES IT says what that team makes and how: pick what its way of working on this request needs too. When more than one skill covers the same part, pick the best for this work, not all of them." : "When more than one skill covers the same part, pick the best for this work, not all of them.",
    registry ? "When nothing in the catalog fits and a public skill would clearly help, give 1 to 4 generic English keywords for a search on skills.sh (never names, places or details of the request); otherwise null." : "",
    'Answer with JSON only: {"skills": ["<id>", ...], "registry_keywords": <string or null>}.',
  ].filter(Boolean).join("\n");
  // The catalog goes in the message, not in the system text: some runtimes take the latter on the command line, which has a limit.
  const prompt = [`CATALOG\n${cards || "(empty)"}`, ...(chosen.length ? [`ALREADY CHOSEN: ${chosen.join(", ")}`] : []),
    ...(args.worker ? [`WHO DOES IT\n${args.worker}`] : []),
    `${args.already ? "THE CHANGE ASKED OF WORK ALREADY DONE" : "THE WORK"}\n${args.brief}`].join("\n\n");
  const runner = args.runHeadlessImpl ?? runHeadless;
  const res = runChoice(runner, {
    runtime: args.runtime, prompt, appendSystemPrompt: system, cwd: routerCwd(), noTools: true,
    ...(args.maxBudgetUsd ? { maxBudgetUsd: args.maxBudgetUsd } : {}), timeoutMs: 120_000, dispatchRole: "planner",
    // A choice from a catalog, like the router's: at the engine's automatic effort for choices (routing.effort).
    ...routerEffort(args.brief),
  });
  if (!res.ok) return { ids: [], keywords: null, costUsd: res.costUsd ?? null, error: res.error || res.stderr || "the skill pick failed" };
  // The object that has the answer, by its key: Codex returns its own event stream after it, which is JSON too.
  const answer = extractJsonWithKeys<{ skills?: unknown; registry_keywords?: unknown }>(res.result || "", "skills");
  if (!answer) return { ids: [], keywords: null, costUsd: res.costUsd ?? null, error: "its answer had no list of skills" };
  const known = new Set(candidates.map(c => c.id));
  const ids = Array.isArray(answer.skills) ? (answer.skills as unknown[]).map(String).filter((id, i, all) => known.has(id) && all.indexOf(id) === i) : [];
  const keywords = registry && typeof answer.registry_keywords === "string" && answer.registry_keywords.trim() ? answer.registry_keywords.trim() : null;
  return { ids, keywords, costUsd: res.costUsd ?? null };
}

/** Resolves, copies and describes the skills of one dispatch. Never throws for a skill that cannot come: it is a note. */
export async function planRunSkills(args: PlanArgs): Promise<RunSkills> {
  const env = args.env ?? process.env;
  const root = runSkillsRoot(args.projectId, env);
  const catalog = (args.catalogImpl ?? (() => listCatalog(env)))();
  const byId = new Map(catalog.map(s => [s.id, s]));
  const search = args.searchImpl ?? searchRegistry;
  const skills: MaterializedSkill[] = [...(args.already?.skills ?? [])];
  const notes: string[] = [...(args.already?.notes ?? [])];
  const considered: ConsideredSkill[] = [...(args.already?.considered ?? [])];
  let costUsd: number | null = null;
  const have = (id: string) => skills.some(s => s.id === id);
  const leftOut = (id: string, from: ConsideredSkill["from"], reason: ConsideredSkill["reason"], detail: string) => {
    considered.push({ id, from, loaded: false, reason, detail });
    return detail;
  };
  const loaded = (s: MaterializedSkill, from: ConsideredSkill["from"]) => {
    if (have(s.id)) return;
    skills.push(s);
    considered.push({ id: s.id, from, loaded: true, reason: from === "request" ? "requested" : from === "declared" ? "declared" : "picked" });
  };
  const failure = (e: unknown): ConsideredSkill["reason"] => (e instanceof ReviewRefused || /refused by its triage/.test((e as Error).message) ? "triage" : "error");

  const bring = async (spec: string, chosenBy: "request" | "declared") => {
    const from = chosenBy;
    try {
      if (isSourceSpec(spec)) {
        // The person's request takes findings to review, with a note; a declared list takes them when skills.trust does.
        const review = chosenBy === "request" || args.policy.trust === "review" ? "accept" : "refuse";
        const s = materializeSourceSkill(spec, root, chosenBy, args.cwd, { review });
        if (s.triage === "review") notes.push(`${s.id} (from ${spec}) has triage findings to review and was used because the ${chosenBy === "request" ? "request named it" : "target declares it and skills.trust is review"}: ${findingsLine(s.findings ?? [], "review")}`);
        loaded(s, from);
        return;
      }
      const id = spec.split("@")[0]!;
      if (have(id)) return;
      let skill = byId.get(id) ?? (args.catalogImpl ? null : findSkill(id, env));
      if (!skill && chosenBy === "declared") {
        notes.push(leftOut(id, from, "not_found", `${id} is declared but not in the catalog; a declared name is never looked up on skills.sh: add it with nrv skill add <source>, or declare its source`));
        return;
      }
      if (!skill) {
        // A name the person asked for, which the catalog lacks: found on skills.sh by that exact name, it comes in
        // through the catalog, imported and triaged, and from there into the run.
        const found = await search(id.replace(/[-_]+/g, " "), { limit: 10 });
        const hit = found.hits.find(h => h.name.toLowerCase() === id.toLowerCase());
        if (!hit) { notes.push(leftOut(id, from, "not_found", `${id} is not in the catalog${found.unreachable ? ` and ${found.unreachable}` : " nor on skills.sh"}`)); return; }
        const added = (args.addImpl ?? addToCatalog)(hit.spec, { env, cwd: args.cwd, addedBy: { via: "run import", process: callingProcess() } });
        notes.push(`${id} was not in the catalog: ${hit.spec} from skills.sh was added to it (triage: ${added.triage})`);
        skill = findSkill(added.id, env);
        if (!skill) { notes.push(leftOut(id, from, "error", `${id}: the catalog does not show it after the import`)); return; }
      }
      if (!skill.selectable) { notes.push(leftOut(id, from, "triage", `${id} is quarantined by its triage and was not used; to use it, read what was found (nrv skill show ${id}) and release it (nrv skill release ${id})`)); return; }
      loaded(materializeCatalogSkill(skill, root, chosenBy), from);
    } catch (e) {
      notes.push(leftOut(spec, from, failure(e), `${spec}: ${(e as Error).message}`));
    }
  };

  for (const spec of args.requested) await bring(spec, "request");
  if (args.policy.select.kind !== "off") for (const spec of args.declared) await bring(spec, "declared");

  if (enginePicks(args.policy)) {
    for (const s of catalog) {
      if (have(s.id) || allowed(s, args.policy.trust)) continue;
      leftOut(s.id, "catalog", "triage", !s.selectable ? "quarantined by its triage" : `triage ${s.triage}: skills.trust is ${args.policy.trust}`);
    }
    const candidates = catalog.filter(s => !have(s.id) && allowed(s, args.policy.trust) && s.triage !== "quarantined");
    if (candidates.length || args.policy.source === "registry") {
      const pick = choose(args, candidates, skills.map(s => s.id));
      costUsd = pick.costUsd;
      if (pick.error) notes.push(`the engine's own skill pick did not answer: ${pick.error}`);
      for (const id of pick.ids) {
        const skill = byId.get(id);
        if (!skill || have(id)) continue;
        try { loaded(materializeCatalogSkill(skill, root, "auto"), "catalog"); } catch (e) { notes.push(leftOut(id, "catalog", "error", `${id}: ${(e as Error).message}`)); }
      }
      for (const c of candidates) {
        if (have(c.id) || considered.some(k => k.id === c.id)) continue;
        leftOut(c.id, "catalog", pick.error ? "error" : "low_fit", pick.error ? "the engine's pick did not answer" : "offered to the engine's pick and not chosen");
      }
      if (!pick.ids.length && pick.keywords) {
        try {
          const found = await search(pick.keywords, { limit: 5 });
          if (found.unreachable) notes.push(found.unreachable);
          let done = false;
          for (const hit of found.hits) {
            if (done) { leftOut(hit.spec, "registry", "cap", "the engine brings one skill from skills.sh per run"); continue; }
            try {
              // The engine's own pick never brings a skill from a source with findings to review.
              const s = materializeSourceSkill(hit.spec, root, "auto", args.cwd, { review: "refuse" });
              skills.push(s);
              considered.push({ id: s.id, from: "registry", loaded: true, reason: "picked", detail: hit.spec });
              done = true;
            } catch (e) {
              const reason = failure(e);
              const detail = leftOut(hit.spec, "registry", reason, (e as Error).message);
              if (reason === "triage") notes.push(detail);
            }
          }
        } catch (e) {
          notes.push(`skills.sh: ${(e as Error).message}`);
        }
      }
    }
  }

  // A skill that points to another by path brings it, and that one what it points to. The triage holds for each.
  for (let i = 0; i < skills.length; i++) {
    const parent = skills[i]!;
    for (const id of pointedSkills(parent, known => byId.has(known))) {
      if (have(id)) continue;
      const skill = byId.get(id)!;
      const asked = parent.chosen_by === "request" && skill.selectable;
      const was = considered.findIndex(k => k.id === id && !k.loaded);
      if (was >= 0) considered.splice(was, 1);
      if (!asked && !allowed(skill, args.policy.trust)) {
        notes.push(leftOut(id, "catalog", "triage", `${parent.id} points to ${id}, which was left out: ${skill.selectable ? `it has findings to review and skills.trust is ${args.policy.trust}` : "quarantined by its triage"}`));
        continue;
      }
      try {
        skills.push(materializeCatalogSkill(skill, root, parent.chosen_by));
        considered.push({ id, from: "catalog", loaded: true, reason: "companion", detail: parent.id });
      } catch (e) { notes.push(leftOut(id, "catalog", "error", `${id}: ${(e as Error).message}`)); }
    }
  }

  if (skills.length || considered.length) {
    fs.mkdirSync(path.dirname(pinsFile(args.projectId, env)), { recursive: true });
    fs.writeFileSync(pinsFile(args.projectId, env), `${JSON.stringify({ project_id: args.projectId, skills: skills.map(toPin), notes, considered }, null, 2)}\n`, "utf8");
  }
  const directive = skillsDirective(skills);
  markSkillsUnread(skills);
  return { skills, directive, notes, considered, costUsd };
}

/** The pins a run recorded, for a revision. */
export function readRunPins(projectId: string, env: NodeJS.ProcessEnv = process.env): SkillPin[] {
  try { return (JSON.parse(fs.readFileSync(pinsFile(projectId, env), "utf8")).skills ?? []) as SkillPin[]; } catch { return []; }
}

/** `<source>@<commit>[#name]`: the source a run read, at exactly the commit it read. */
export function pinnedSpec(spec: string, commit: string | null | undefined): string {
  if (!commit) return spec;
  const { source, skill } = splitSpec(spec);
  if (/@(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(source)) return spec;
  return `${source}@${commit}${skill ? `#${skill}` : ""}`;
}

/**
 * Brings a run's skills back for a revision. A skill from a source is fetched at the commit the run read and must give
 * the same digest, else it is left out with a note; a catalog skill that changed comes in its current copy, with a note.
 */
export async function restoreRunSkills(projectId: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunSkills> {
  const env = opts.env ?? process.env;
  const root = runSkillsRoot(projectId, env);
  const skills: MaterializedSkill[] = [];
  const notes: string[] = [];
  const considered: ConsideredSkill[] = [];
  const out = (id: string, reason: ConsideredSkill["reason"], detail: string) => { considered.push({ id, from: "revision", loaded: false, reason, detail }); notes.push(detail); };
  for (const pin of readRunPins(projectId, env)) {
    try {
      if (pin.catalog === "run" && pin.source) {
        skills.push(materializeSourceSkill(pinnedSpec(pin.source, pin.commit), root, pin.chosen_by, opts.cwd, { expectDigest: pin.digest }));
      } else {
        const skill = findSkill(pin.id, env);
        if (!skill) { out(pin.id, "not_found", `${pin.id} is no longer in the catalog`); continue; }
        if (!skill.selectable) { out(pin.id, "triage", `${pin.id} is quarantined in the catalog now and was not used`); continue; }
        if (skill.digest !== pin.digest) notes.push(`${pin.id} changed in the catalog since the run; the revision uses ${skill.version}`);
        skills.push(materializeCatalogSkill(skill, root, pin.chosen_by));
      }
      considered.push({ id: pin.id, from: "revision", loaded: true, reason: "restored" });
    } catch (e) {
      const message = (e as Error).message;
      out(pin.id, /changed since the run/.test(message) ? "changed" : /refused by its triage/.test(message) ? "triage" : "error", `${pin.id}: ${message}`);
    }
  }
  const directive = skillsDirective(skills);
  markSkillsUnread(skills);
  return { skills, directive, notes, considered, costUsd: null };
}

/** What `x_run_skills_used` says: the skills the worker opened, and the ones it was given and did not. `known` is false where the disk does not say. */
export function skillsUsed(skills: MaterializedSkill[], projectId: string, env: NodeJS.ProcessEnv = process.env): { known: boolean; opened: string[]; not_opened: string[] } {
  const opened = openedSkills(skills, runSkillsRoot(projectId, env));
  return { known: opened !== null, opened: opened ?? [], not_opened: opened ? skills.map(s => s.id).filter(id => !opened.includes(id)) : [] };
}

/** When this process ends: says which skills were opened, then takes the run's copies away; the pins stay. */
export function closeSkillsOnExit(projectId: string, skills: MaterializedSkill[], report: (used: ReturnType<typeof skillsUsed>) => void, env: NodeJS.ProcessEnv = process.env): void {
  const root = runSkillsRoot(projectId, env);
  process.once("exit", () => {
    try { if (skills.length) report(skillsUsed(skills, projectId, env)); } catch { /* the record is missing one line */ }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
  });
}

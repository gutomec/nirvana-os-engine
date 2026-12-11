// run-skills.ts — which Agent Skills a dispatch brings, and where the worker finds them (0.19.23).
//
// Three sources, in this order of authority:
//   1. the request: `--skill <id | owner/repo[/path][@sha] | owner/repo#name | folder>`; it wins over everything, and a
//      name the catalog does not have is looked up on skills.sh and imported into the catalog, triaged, before use;
//   2. what the business, its seats or the squad list under `skills:`; a name there is never looked up on skills.sh;
//   3. the engine's own pick, by `skills.select` (declared | fill | top:N | off), from where `skills.source` allows
//      (declared | catalog | registry), at the triage `skills.trust` accepts (ok | review). A skill from a source with
//      findings to review never comes in on the engine's own pick.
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
  skillsDirective, splitSpec, type CatalogSkill, type MaterializedSkill, type SkillPin,
} from "../../_shared/lib/skill-catalog.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { extractJsonObject } from "../../_shared/lib/model-json.ts";
import { runHeadless, type Runtime, type RunHeadlessOpts, type RunHeadlessResult } from "./host-agent-driver.ts";
import { routerCwd } from "./agentic-router.ts";
import YAML from "yaml";

export type SelectMode = { kind: "declared" } | { kind: "fill" } | { kind: "top"; n: number } | { kind: "off" };

export interface SkillsPolicy {
  select: SelectMode;
  source: "declared" | "catalog" | "registry";
  trust: "ok" | "review";
}

export function parseSelect(text: string): SelectMode {
  const t = text.trim().toLowerCase();
  const top = /^top:([1-5])$/.exec(t);
  if (top) return { kind: "top", n: Number(top[1]) };
  if (t === "declared" || t === "fill" || t === "off") return { kind: t };
  throw new Error(`skills: "${text}" is not declared, fill, top:N (1 to 5) or off`);
}

/** The settings, with this dispatch's own `--skills` over them. */
export function skillsPolicy(override?: string | null, cwd?: string): SkillsPolicy {
  return {
    select: parseSelect(override || String(resolveSetting("skills.select", { cwd }).value)),
    source: resolveSetting("skills.source", { cwd }).value as SkillsPolicy["source"],
    trust: resolveSetting("skills.trust", { cwd }).value as SkillsPolicy["trust"],
  };
}

/** How many the engine may add on its own. */
export function autoSlots(policy: SkillsPolicy): number {
  if (policy.source === "declared") return 0;
  return policy.select.kind === "fill" ? 2 : policy.select.kind === "top" ? policy.select.n : 0;
}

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
 * One skill a run weighed. Loaded: `requested`, `declared`, `picked` (the engine's pick) or `restored` (a revision).
 * Left out: `cap` (past the engine's slots), `low_fit` (offered to the pick, not chosen), `triage` (quarantined, or
 * findings the policy does not take), `not_found`, `changed` (its source no longer gives what the run had) or `error`.
 */
export interface ConsideredSkill {
  id: string;
  from: "request" | "declared" | "catalog" | "registry" | "revision";
  loaded: boolean;
  reason: "requested" | "declared" | "picked" | "restored" | "cap" | "low_fit" | "triage" | "not_found" | "changed" | "error";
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
  requested: string[];
  declared: string[];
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

/** One answer-only call over the catalog's cards: which skills help this work. */
function choose(args: PlanArgs, candidates: CatalogSkill[], chosen: string[], slots: number, fill: boolean): { ids: string[]; keywords: string | null; costUsd: number | null; error?: string } {
  const registry = args.policy.source === "registry";
  const cards = candidates.map(c => `- ${c.id}: ${c.what.replace(/\s+/g, " ").slice(0, 300)}${c.not_for ? ` Not for: ${c.not_for.replace(/\s+/g, " ").slice(0, 160)}` : ""}`).join("\n");
  const system = [
    "You pick Agent Skills for a piece of work. A skill is a set of instructions and files an agent follows; it helps only when its deliverable matches a part of the work.",
    `Pick at most ${slots} skill id(s) from the catalog below${fill ? ", only for parts of the work that the skills already chosen do not cover" : ", the best for the work"}. Picking none is a good answer when nothing fits.`,
    registry ? "When nothing in the catalog fits and a public skill would clearly help, give 1 to 4 generic English keywords for a search on skills.sh (never names, places or details of the request); otherwise null." : "",
    'Answer with JSON only: {"skills": ["<id>", ...], "registry_keywords": <string or null>}.',
    "",
    "CATALOG",
    cards || "(empty)",
  ].filter(Boolean).join("\n");
  const prompt = `${chosen.length ? `Already chosen: ${chosen.join(", ")}.\n\n` : ""}THE WORK\n${args.brief.slice(0, 6000)}`;
  const runner = args.runHeadlessImpl ?? runHeadless;
  const res = runner({
    runtime: args.runtime, prompt, appendSystemPrompt: system, cwd: routerCwd(), noTools: true,
    ...(args.maxBudgetUsd ? { maxBudgetUsd: args.maxBudgetUsd } : {}), timeoutMs: 120_000, dispatchRole: "planner",
  });
  if (!res.ok) return { ids: [], keywords: null, costUsd: res.costUsd ?? null, error: res.error || res.stderr || "the skill pick failed" };
  const answer = extractJsonObject(res.result || "") as { skills?: unknown; registry_keywords?: unknown } | null;
  const known = new Set(candidates.map(c => c.id));
  const ids = Array.isArray(answer?.skills) ? (answer!.skills as unknown[]).map(String).filter((id, i, all) => known.has(id) && all.indexOf(id) === i) : [];
  const keywords = registry && typeof answer?.registry_keywords === "string" && answer.registry_keywords.trim() ? answer.registry_keywords.trim() : null;
  return { ids, keywords, costUsd: res.costUsd ?? null };
}

/** Resolves, copies and describes the skills of one dispatch. Never throws for a skill that cannot come: it is a note. */
export async function planRunSkills(args: PlanArgs): Promise<RunSkills> {
  const env = args.env ?? process.env;
  const root = runSkillsRoot(args.projectId, env);
  const catalog = (args.catalogImpl ?? (() => listCatalog(env)))();
  const byId = new Map(catalog.map(s => [s.id, s]));
  const search = args.searchImpl ?? searchRegistry;
  const skills: MaterializedSkill[] = [];
  const notes: string[] = [];
  const considered: ConsideredSkill[] = [];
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

  const slots = autoSlots(args.policy);
  if (slots > 0) {
    for (const s of catalog) {
      if (have(s.id) || allowed(s, args.policy.trust)) continue;
      leftOut(s.id, "catalog", "triage", !s.selectable ? "quarantined by its triage" : `triage ${s.triage}: skills.trust is ${args.policy.trust}`);
    }
    const candidates = catalog.filter(s => !have(s.id) && allowed(s, args.policy.trust) && s.triage !== "quarantined");
    if (candidates.length || args.policy.source === "registry") {
      const pick = choose(args, candidates, skills.map(s => s.id), slots, args.policy.select.kind === "fill");
      costUsd = pick.costUsd;
      if (pick.error) notes.push(`the engine's own skill pick did not answer: ${pick.error}`);
      for (const [i, id] of pick.ids.entries()) {
        const skill = byId.get(id);
        if (!skill || have(id)) continue;
        if (i >= slots) { leftOut(id, "catalog", "cap", `past the ${slots} skill(s) the engine may add`); continue; }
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

  if (skills.length || considered.length) {
    fs.mkdirSync(path.dirname(pinsFile(args.projectId, env)), { recursive: true });
    fs.writeFileSync(pinsFile(args.projectId, env), `${JSON.stringify({ project_id: args.projectId, skills: skills.map(toPin), notes, considered }, null, 2)}\n`, "utf8");
  }
  return { skills, directive: skillsDirective(skills), notes, considered, costUsd };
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
  return { skills, directive: skillsDirective(skills), notes, considered, costUsd: null };
}

/** Takes the run's copies away when this process ends; the pins stay. */
export function removeCopiesOnExit(projectId: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = runSkillsRoot(projectId, env);
  process.once("exit", () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
}

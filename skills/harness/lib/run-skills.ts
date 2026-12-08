// run-skills.ts — which Agent Skills a dispatch brings, and where the worker finds them (0.19.23).
//
// Three sources, in this order of authority:
//   1. the request: `--skill <id | owner/repo[/path] | owner/repo#name | folder>`; it wins over everything, and a
//      name the catalog does not have is looked up on skills.sh;
//   2. what the business, its seats or the squad list under `skills:`;
//   3. the engine's own pick, by `skills.select` (declared | fill | top:N | off), from where `skills.source` allows
//      (declared | catalog | registry), at the triage `skills.trust` accepts (ok | review).
//
// The chosen skills are copied, checked against their digest, into a folder of the engine's own state, outside the
// project and outside every runtime's configuration. The worker reads them by path; its runtime keeps every tool,
// MCP server and skill the person installed. The copies go when the dispatch process ends; the pins stay in the
// state folder and in the audit, so a revision brings the same skills back.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  findSkill, isSourceSpec, listCatalog, materializeCatalogSkill, materializeSourceSkill, searchRegistry, skillsDirective,
  type CatalogSkill, type MaterializedSkill, type SkillPin,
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

export interface RunSkills {
  skills: MaterializedSkill[];
  /** The text appended to the worker's directive; empty when the run has no skill. */
  directive: string;
  /** What could not come, and why, in plain words for the report. */
  notes: string[];
  costUsd: number | null;
}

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
  const ids = Array.isArray(answer?.skills) ? (answer!.skills as unknown[]).map(String).filter(id => known.has(id)).slice(0, slots) : [];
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
  let costUsd: number | null = null;
  const have = (id: string) => skills.some(s => s.id === id);

  const bring = async (spec: string, chosenBy: SkillPin["chosen_by"]) => {
    try {
      if (isSourceSpec(spec)) {
        const s = materializeSourceSkill(spec, root, chosenBy, args.cwd);
        if (!have(s.id)) skills.push(s);
        return;
      }
      const id = spec.split("@")[0]!;
      if (have(id)) return;
      const skill = byId.get(id) ?? (args.catalogImpl ? null : findSkill(id, env));
      if (skill) {
        if (!skill.selectable) { notes.push(`${id} is quarantined by its triage and was not used; release it in the catalog to use it`); return; }
        skills.push(materializeCatalogSkill(skill, root, chosenBy));
        return;
      }
      // A name the catalog does not have: the request (or a pack) named it, so it is looked up on skills.sh by name.
      const found = await search(id.replace(/[-_]+/g, " "), { limit: 10 });
      const hit = found.hits.find(h => h.name.toLowerCase() === id.toLowerCase());
      if (!hit) { notes.push(`${id} is not in the catalog${found.unreachable ? ` and ${found.unreachable}` : " nor on skills.sh"}`); return; }
      const s = materializeSourceSkill(hit.spec, root, chosenBy, args.cwd);
      if (!have(s.id)) skills.push(s);
    } catch (e) {
      notes.push(`${spec}: ${(e as Error).message}`);
    }
  };

  for (const spec of args.requested) await bring(spec, "request");
  if (args.policy.select.kind !== "off") for (const spec of args.declared) await bring(spec, "declared");

  const slots = autoSlots(args.policy);
  if (slots > 0) {
    const candidates = catalog.filter(s => !have(s.id) && allowed(s, args.policy.trust) && s.triage !== "quarantined");
    if (candidates.length || args.policy.source === "registry") {
      const pick = choose(args, candidates, skills.map(s => s.id), slots, args.policy.select.kind === "fill");
      costUsd = pick.costUsd;
      if (pick.error) notes.push(`the engine's own skill pick did not answer: ${pick.error}`);
      for (const id of pick.ids) {
        const skill = byId.get(id);
        if (!skill) continue;
        try { skills.push(materializeCatalogSkill(skill, root, "auto")); } catch (e) { notes.push(`${id}: ${(e as Error).message}`); }
      }
      if (!pick.ids.length && pick.keywords) {
        try {
          const found = await search(pick.keywords, { limit: 5 });
          if (found.unreachable) notes.push(found.unreachable);
          for (const hit of found.hits) {
            try {
              const s = materializeSourceSkill(hit.spec, root, "auto", args.cwd);
              if (s.triage === "ok" || args.policy.trust === "review") { skills.push(s); break; }
              fs.rmSync(s.path, { recursive: true, force: true });
            } catch { /* the next hit */ }
          }
        } catch (e) {
          notes.push(`skills.sh: ${(e as Error).message}`);
        }
      }
    }
  }

  if (skills.length) {
    const pins: SkillPin[] = skills.map(({ path: _p, needs_runtime: _n, ...pin }) => pin);
    fs.mkdirSync(path.dirname(pinsFile(args.projectId, env)), { recursive: true });
    fs.writeFileSync(pinsFile(args.projectId, env), `${JSON.stringify({ project_id: args.projectId, skills: pins, notes }, null, 2)}\n`, "utf8");
  }
  return { skills, directive: skillsDirective(skills), notes, costUsd };
}

/** The pins a run recorded, for a revision. */
export function readRunPins(projectId: string, env: NodeJS.ProcessEnv = process.env): SkillPin[] {
  try { return (JSON.parse(fs.readFileSync(pinsFile(projectId, env), "utf8")).skills ?? []) as SkillPin[]; } catch { return []; }
}

/** Brings a run's skills back for a revision: the same catalog skill (its current copy when it changed), or the same source. */
export async function restoreRunSkills(projectId: string, opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<RunSkills> {
  const env = opts.env ?? process.env;
  const root = runSkillsRoot(projectId, env);
  const skills: MaterializedSkill[] = [];
  const notes: string[] = [];
  for (const pin of readRunPins(projectId, env)) {
    try {
      if (pin.catalog === "run" && pin.source) { skills.push(materializeSourceSkill(pin.source, root, pin.chosen_by, opts.cwd)); continue; }
      const skill = findSkill(pin.id, env);
      if (!skill) { notes.push(`${pin.id} is no longer in the catalog`); continue; }
      if (skill.digest !== pin.digest) notes.push(`${pin.id} changed in the catalog since the run; the revision uses ${skill.version}`);
      skills.push(materializeCatalogSkill(skill, root, pin.chosen_by));
    } catch (e) {
      notes.push(`${pin.id}: ${(e as Error).message}`);
    }
  }
  return { skills, directive: skillsDirective(skills), notes, costUsd: null };
}

/** Takes the run's copies away when this process ends; the pins stay. */
export function removeCopiesOnExit(projectId: string, env: NodeJS.ProcessEnv = process.env): void {
  const root = runSkillsRoot(projectId, env);
  process.once("exit", () => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
}

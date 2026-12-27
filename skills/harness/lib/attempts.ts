// attempts.ts — one brief, several independent attempts side by side.
//
// `nrv dispatch --attempts <N>` runs the same brief N times at once, each on
// another runtime, through the multi-target engine (scripts/multi-target.ts):
// one node per attempt, none waiting for another. An attempt is a whole work,
// not a part of one: its node carries `attempt: true`, so its dispatch goes
// without `--part-of` and gets the one judgment every dispatch gets at its own
// end, which never holds its delivery. Nothing judges the attempts against each
// other: they are compared by what they measured (`_MEASURES.json`,
// measures.ts), and `_ATTEMPTS.json` in the plan's folder names the best.
import * as fs from "node:fs";
import * as path from "node:path";
import { PLAN_SCHEMA_VERSION, type MultiTargetPlanFile } from "../scripts/multi-target.ts";
import { factorText, readMeasures, type CheckedMeasure } from "./measures.ts";
import { accountIn, setAccount } from "./worker-account.ts";

export const ATTEMPTS_FILE = "_ATTEMPTS.json";
export const ATTEMPTS_MIN = 2;
export const ATTEMPTS_MAX = 5;
export const NO_MEASURES_REASON = "no attempt delivered measures: compare them by hand";

/**
 * The runtimes the attempts run on, in order: the list given (a runtime listed twice runs twice), else the usable
 * ones starting with the one the dispatch would pick, each once. Fewer than asked: as many as there are, and a note.
 */
export function attemptRuntimes(input: { n: number; given: string[] | null; first: string; usable: string[] }): { runtimes: string[]; note: string | null } {
  if (input.given) {
    const runtimes = input.given.slice(0, input.n);
    const note = input.given.length < input.n
      ? `${input.n} attempts asked, ${input.given.length} runtime${input.given.length === 1 ? "" : "s"} listed (${input.given.join(", ")}): running ${input.given.length}.`
      : input.given.length > input.n ? `${input.given.length} runtimes listed for ${input.n} attempts: ${input.given.slice(input.n).join(", ")} left out.` : null;
    return { runtimes, note };
  }
  const order = [input.first, ...input.usable.filter((rt) => rt !== input.first)];
  const runtimes = order.slice(0, input.n);
  const note = order.length < input.n
    ? `${input.n} attempts asked, ${order.length} runtime${order.length === 1 ? "" : "s"} usable here (${order.join(", ")}): running ${order.length}. Each runtime runs once; list one twice in --attempt-runtimes to run it again.`
    : null;
  return { runtimes, note };
}

export interface AttemptTarget { kind: "business" | "squad" | "agent-x"; slug: string | null }

/** The node id of attempt i (from 1) on a runtime: `attempt-2-codex`. */
export const attemptId = (i: number, runtime: string): string => `attempt-${i}-${runtime}`;

/** The plan of the attempts: one node per attempt, all after the brief and none after another. */
export function attemptsPlan(input: {
  request: string; projectId: string; target: AttemptTarget; runtimes: string[];
  /** The model of each attempt, in the order of the runtimes; none (or null) leaves the runtime's own. */
  models?: (string | null)[];
  skills?: string[]; intake?: Record<string, string>; safe?: boolean; askPerson?: boolean; budgetUsd?: number;
}): MultiTargetPlanFile {
  const type = input.target.kind === "business" ? "company" : input.target.kind === "squad" ? "squad" : "agent";
  const nodes: MultiTargetPlanFile["graph"]["nodes"] = [{ id: "brief-main", type: "brief" }];
  const edges: MultiTargetPlanFile["graph"]["edges"] = [];
  const briefs: Record<string, string> = {};
  const budgetUsd: Record<string, number> = {};
  input.runtimes.forEach((runtime, index) => {
    const id = attemptId(index + 1, runtime);
    nodes.push({ id, type, payload: {
      attempt: true, runtime, ...(input.models?.[index] ? { model: input.models[index] } : {}),
      ...(input.target.slug && input.target.kind !== "agent-x" ? { slug: input.target.slug } : {}),
      ...(input.skills?.length ? { skills: input.skills } : {}),
      ...(input.intake && Object.keys(input.intake).length ? { intake: input.intake } : {}),
      ...(input.safe ? { safe: true } : {}), ...(input.askPerson ? { ask_person: true } : {}),
    } });
    edges.push({ id: `brief-${id}`, source: "brief-main", target: id, type: "briefs" });
    briefs[id] = input.request.trim();
    if (input.budgetUsd !== undefined && input.budgetUsd > 0) budgetUsd[id] = input.budgetUsd;
  });
  return {
    schemaVersion: PLAN_SCHEMA_VERSION, projectId: input.projectId, brief: input.request.trim(), briefs, graph: { nodes, edges },
    ...(Object.keys(budgetUsd).length ? { budgetUsd } : {}),
  } as MultiTargetPlanFile;
}

/** Whether the plan is a set of attempts: every node that does work is one. */
export function isAttemptsPlan(plan: MultiTargetPlanFile): boolean {
  const workers = plan.graph.nodes.filter((node) => node.type !== "brief" && node.type !== "deliverable");
  return workers.length > 0 && workers.every((node) => (node.payload as { attempt?: unknown } | undefined)?.attempt === true);
}

export interface AttemptPart { id: string; runtime: string | null; model?: string | null; state: string; outputs: string; costUsd: number | null }
export interface AttemptEntry { part: string; runtime: string | null; model?: string; status: string; delivery: string; measures: CheckedMeasure[] | null; cost_usd: number | null }
export interface AttemptsAccount { attempts: AttemptEntry[]; best: string | null; best_reason: string }

/** What one attempt measured: its `_STATUS.json` as the engine checked it, else its `_MEASURES.json`; null for none. */
function measuresOf(outputs: string): CheckedMeasure[] | null {
  try {
    const status = JSON.parse(fs.readFileSync(path.join(outputs, "_STATUS.json"), "utf8")) as { measures?: unknown };
    if (Array.isArray(status.measures)) return status.measures.length ? status.measures as CheckedMeasure[] : null;
  } catch { /* no status: the file itself */ }
  const read = readMeasures(outputs);
  return read?.measures.length ? read.measures : null;
}

/** Each attempt with what it measured, and the best: the delivered one with the highest factor on its first measure, the cheaper on a tie. */
export function attemptsAccount(parts: AttemptPart[]): AttemptsAccount {
  const attempts: AttemptEntry[] = parts.map((p) => ({
    part: p.id, runtime: p.runtime, ...(p.model ? { model: p.model } : {}), status: p.state, delivery: p.outputs, measures: measuresOf(p.outputs), cost_usd: p.costUsd,
  }));
  const ranked = attempts.filter((a) => a.status === "delivered" && a.measures?.length);
  if (!ranked.length) return { attempts, best: null, best_reason: NO_MEASURES_REASON };
  const cost = (a: AttemptEntry) => a.cost_usd ?? Number.POSITIVE_INFINITY;
  const best = ranked.reduce((top, a) => {
    const fa = a.measures![0].factor;
    const ft = top.measures![0].factor;
    return fa > ft || (fa === ft && cost(a) < cost(top)) ? a : top;
  });
  const m = best.measures![0];
  const tied = ranked.filter((a) => a !== best && a.measures![0].factor === m.factor);
  const reason = `the highest factor on its first measure: ${m.name}, ${m.before} ${m.unit} → ${m.after} ${m.unit}, ${factorText(m.factor)} (${m.gain_from})`
    + (tied.length ? `; tied with ${tied.map((a) => a.part).join(", ")}, and the cheaper` : "")
    + (ranked.length < attempts.length ? `; ${attempts.length - ranked.length} other attempt(s) delivered no measures or were not delivered` : "");
  return { attempts, best: best.part, best_reason: reason };
}

const ATTEMPTS_HEADING = "## Attempts";

/** `_ATTEMPTS.json` in the plan's folder, and the section of the plan's account
 *  (`summary` in its `_STATUS.json`) naming the best and why. A later end
 *  replaces the section, never adds a second one or writes over the plan's lines. */
export function writeAttemptsAccount(ws: string, account: AttemptsAccount): void {
  try {
    fs.writeFileSync(path.join(ws, ATTEMPTS_FILE), JSON.stringify(account, null, 2) + "\n", "utf8");
    const current = (accountIn(ws) ?? "").split(ATTEMPTS_HEADING)[0].trimEnd();
    const lines = [
      ATTEMPTS_HEADING, "",
      ...account.attempts.map((a) => {
        const first = a.measures?.[0];
        return `- **${a.part}** (${a.runtime ?? "?"}${a.model ? ` · ${a.model}` : ""}): ${a.status}${first ? `, ${first.name} ${factorText(first.factor)}` : ", no measures"}. Delivery: \`${a.delivery}\``;
      }), "",
      account.best ? `Best: **${account.best}**, ${account.best_reason}.` : `No best: ${account.best_reason}.`, "",
    ];
    setAccount(ws, `${current}${current ? "\n\n" : ""}${lines.join("\n")}`.trimEnd());
  } catch { /* the plan's own account still says how each attempt ended */ }
}

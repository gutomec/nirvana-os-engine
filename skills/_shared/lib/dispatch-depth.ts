// dispatch-depth.ts — how deep a chain of agents dispatching agents may go.
//
// Reported from a live run: the owner dispatched two agents and fifteen ran.
// The two he started opened their own subagents, those opened more, and one
// produced a fork that looped against the orchestration rule of the project's
// own contract. Nothing in the engine bounded any of it. The only recursion
// guards that existed were `NRV_IN_SWEEP` for the supervisor's sweep and the
// ledger's process-identity check — neither of which is about dispatch.
//
// Three separate things made it possible, and this file answers one of them:
//
//   1. no ceiling — an engine dispatch could dispatch, forever;
//   2. a dispatched worker was granted its runtime's OWN subagent tool, which
//      the engine cannot see or count (answered in host-agent-driver.ts);
//   3. the project contract tells whoever reads it to delegate rather than
//      produce, and a dispatched child reads it too (answered in AGENTS.md).
//
// The ceiling is the backstop, not the fix: it bounds the damage when the other
// two fail. It is deliberately a FINITE number rather than a heuristic, because
// the failure mode is exponential and the cost of being wrong in the permissive
// direction is unbounded.
//
// The depth travels in `NIRVANA_DISPATCH_DEPTH`, which reaches every child for
// free: the `NIRVANA_` prefix is kept by the child-env allowlist even in
// `declared` mode, so the counter cannot be lost by a filtered spawn.
import * as path from "node:path";

/** Env var carrying the caller's own depth. Absent means depth 0, the operator. */
export const DEPTH_ENV = "NIRVANA_DISPATCH_DEPTH";

/** Env var carrying WHAT the caller is. Absent means the operator's own session. */
export const ROLE_ENV = "NIRVANA_DISPATCH_ROLE";

/**
 * What a running agent is, which decides what it may dispatch.
 *
 * Owner's rule (2026-09-18), verbatim in substance: "a business employee may
 * use a squad, but may not go dispatching like mad. And squads may NEVER
 * dispatch. Only employees, who may use squads to build their deliverable."
 *
 * So this is a role question, not only a depth question. A depth ceiling alone
 * would let a squad dispatched straight from the maestro open another squad,
 * because it sits at depth 1 with room underneath.
 */
export type DispatchRole = "business" | "employee" | "squad" | "agent-x" | "planner" | "exec" | "solo";

/** What each role is allowed to dispatch. `[]` means: nothing, ever. */
const ALLOWED: Record<DispatchRole, readonly DispatchRole[]> = {
  // A business opens its own org chart, and a seat of it can carry a squad.
  // A planner (the router, the director) opens nothing, so asking one for a
  // decision adds no agent that can dispatch.
  business: ["employee", "squad", "planner"],
  // An employee builds its deliverable, and a squad is a tool it may use; a
  // planner is how `nrv dispatch --auto` finds that squad.
  // Not a business: a seat that convenes another company is the runaway.
  employee: ["squad", "planner"],
  // A squad EXECUTES: it opens no squad, no business, no seat. Its one call is
  // a piece of its work asked of another runtime (`exec`), which opens nothing
  // itself and is counted against the work's quota (harness/lib/runtime-calls.ts).
  squad: ["exec"],
  // The generalist fallback is a worker too.
  "agent-x": [],
  // A decision step: the business director, a judge, a router. It answers with
  // a verdict and opens nothing. It exists as a role because these run with
  // tools and full trust, so "it would not dispatch" is a hope, not a rule.
  planner: [],
  // `nrv exec`: a raw runtime call with no persona, no gate and no outputs
  // root. The operator opens one freely, a business and a squad within the
  // quota of their work, and no other role. What it opens has an empty
  // allowance, which is why a call adds one agent and never a tree of them.
  exec: [],
  // A business is the whole company in one agent (business-solo.ts): it
  // plays its seats itself and runs squads from their cards. Like a squad, it
  // may ask another runtime for a piece, and opens nothing else.
  solo: ["exec"],
};

/** A role whose only door is a counted call to another runtime. */
const onlyCalls = (role: DispatchRole): boolean => ALLOWED[role].every((r) => r === "exec");

/** A worker whose calls to another runtime are counted against its work. */
export function callsAreCounted(env: NodeJS.ProcessEnv = process.env): boolean {
  const role = currentRole(env);
  return role === "solo" || role === "squad";
}

/** The role of the process that is about to spawn; null = the operator. */
export function currentRole(env: NodeJS.ProcessEnv = process.env): DispatchRole | null {
  const raw = (env[ROLE_ENV] ?? "").trim();
  return raw in ALLOWED ? (raw as DispatchRole) : null;
}

/**
 * May this process dispatch `target`?
 *
 * The operator's own session may dispatch anything. A role with an empty
 * allowlist may dispatch nothing, whether or not the target is known — which
 * is what makes "squads never dispatch" enforceable without the caller having
 * to declare what it is dispatching. When the target IS unknown and the role
 * may dispatch some kind of work, the call passes and the depth ceiling bounds
 * it; a role that may only call another runtime has to say that it is a call.
 */
export function roleMayDispatch(target: DispatchRole | null, env: NodeJS.ProcessEnv = process.env): boolean {
  const role = currentRole(env);
  if (!role) return true;
  return target === null ? !onlyCalls(role) : ALLOWED[role].includes(target);
}

/** Set on everything a business opens: a squad it hands a part to works for it, and answers to the same limits. */
export const UNDER_BUSINESS_ENV = "NIRVANA_UNDER_BUSINESS";

/** The mark a child opened as `role` carries, when it works for a business. */
export function underBusiness(role: string | null | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return role === "business" || role === "solo" || role === "employee" || env[UNDER_BUSINESS_ENV] === "1";
}

/**
 * Why this process may not add to the person's library or to their bots; null
 * when it may. A team is made because the person asked for one and said yes: a
 * business at work, whoever works for it, a runtime called for a piece and a
 * decision step make none, or one request could leave behind teams nobody asked
 * for. `target` is where it would be written: a squad that is what the work
 * delivers goes in the work's own folder, and installing it is the person's.
 * A squad the person called by name is not refused: making squads is what some
 * of them are for.
 */
export function creationRefusal(what: string, target?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const role = currentRole(env);
  if (!role || !(role === "exec" || role === "planner" || underBusiness(role, env))) return null;
  const work = env.NIRVANA_WORK_FOLDER;
  if (target && work) {
    const rel = path.relative(path.resolve(work), path.resolve(target));
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) return null;
  }
  return `refused: this is a running ${role}, and work in progress makes no ${what} in the person's library. If the request needs one, say so in your account of the work: the person creates it`;
}

const article = (word: string) => (/^[aeiou]/i.test(word) ? "an" : "a");

/** Why a role-based refusal happened, in words that name the rule. */
export function roleRefusalMessage(target: DispatchRole | null, env: NodeJS.ProcessEnv = process.env): string {
  const role = currentRole(env);
  const what = target ? `a ${target}` : "anything";
  if (role && onlyCalls(role)) {
    return `dispatch refused: ${article(role)} ${role} executes, it never dispatches.`
      + ` Produce the deliverable yourself with the tools you have.`;
  }
  return `dispatch refused: ${article(role as string)} ${role} may dispatch only ${(ALLOWED[role as DispatchRole] ?? []).join(" or ")}, not ${what}.`;
}

/** Ceiling used when the setting cannot be read.
 *
 *  It has to clear the deepest chain the engine walks on purpose, and there are
 *  two topologies, not one:
 *
 *    terminal   the user's own session (0) -> business (1) -> a seat of it (2)
 *               -> a squad the seat uses (3)
 *    Glance     the maestro is itself a spawned child (1) -> business (2)
 *               -> a seat (3) -> a squad the seat uses (4)
 *
 *  The Glance chat maestro runs through the driver like anything else
 *  (control-plane/maestro-turn.ts, child mode), so everything under it sits one
 *  level deeper than the same work started from a terminal. A ceiling of 3
 *  would have refused a legitimate squad in that path only — the worst kind of
 *  limit, the one that fires for half the users.
 *
 *  4 still stops a runaway hard: the incident was exponential fan-out at shallow
 *  depth, and the role matrix, not this number, is what forbids a squad from
 *  dispatching at all. */
export const DEFAULT_MAX_DEPTH = 4;

/** The depth of the process that is about to spawn. 0 = the operator's own session. */
export function currentDepth(env: NodeJS.ProcessEnv = process.env): number {
  const raw = (env[DEPTH_ENV] ?? "").trim();
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** The value stamped on the child this process is spawning. */
export function childDepth(env: NodeJS.ProcessEnv = process.env): number {
  return currentDepth(env) + 1;
}

/**
 * Whether this process may spawn an agent at all.
 *
 * A ceiling of 0 or less means unlimited, matching how every other cap in this
 * engine spells "no limit" (`budget.default_max_cost_usd`, `max_handoffs`).
 */
export function mayDispatch(max: number, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!Number.isFinite(max) || max <= 0) return true;
  return childDepth(env) <= max;
}

/** The message a refusal carries. Names the numbers, never a vague "too deep". */
export function refusalMessage(max: number, env: NodeJS.ProcessEnv = process.env): string {
  return `dispatch refused: this agent is at depth ${currentDepth(env)} and the chain ceiling is ${max}`
    + ` (execution.max_dispatch_depth). An agent this deep must DO the work, not delegate it.`
    + ` Raise the ceiling only if the nesting is intended.`;
}

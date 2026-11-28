// dispatch-caller.ts — may whoever is asking dispatch this target?
//
// Three rules, in this order, and the same for `nrv dispatch` and for the
// `dispatch` tool of `nrv mcp`:
//
//   role     the matrix of dispatch-depth.ts: a squad never dispatches, an
//            employee opens only squads.
//   member   a team member runs on its host with no engine role, so the matrix
//            reads it as the operator. Its host says what it is (team-hosts.ts,
//            `teamMemberCaller`): a Hermes profile or an OpenBot workspace
//            carrying a team's section. A member hands squad parts only.
//   depth    the chain ceiling, execution.max_dispatch_depth.
//
// Read only: it looks at the environment, the caller's folder and the
// settings, and returns the refusal's text, or null.
import { currentRole, DEFAULT_MAX_DEPTH, mayDispatch, refusalMessage, roleMayDispatch, roleRefusalMessage, type DispatchRole } from "./dispatch-depth.ts";
import { resolveSetting } from "./settings.ts";
import { teamMemberCaller } from "./team-hosts.ts";
import { memberDispatchRefusal } from "./team.ts";

export interface DispatchAsk {
  /** The explicit target flag: --squad, --agent-x, --judge-x, --business; null for none. */
  kind: "squad" | "agent-x" | "judge-x" | "business" | null;
  /** --auto. */
  auto: boolean;
  /** The business named positionally (or by --business), when there is one. */
  slug?: string | null;
}

/** Why this caller may not dispatch the target, or null when it may. */
export function dispatchCallerRefusal(ask: DispatchAsk, cwd: string = process.cwd(), env: NodeJS.ProcessEnv = process.env): string | null {
  const targetRole: DispatchRole | null = ask.kind === "squad" ? "squad"
    : ask.kind === "agent-x" ? "agent-x"
    : ask.kind === "judge-x" ? "planner"
    : (!ask.auto && ask.slug) ? "solo" : null;
  if (!roleMayDispatch(targetRole, env)) return roleRefusalMessage(targetRole, env);
  if (!currentRole(env) && (ask.auto || ask.kind === "agent-x" || ask.kind === "business" || (!ask.kind && ask.slug))) {
    const member = teamMemberCaller(cwd);
    if (member) return memberDispatchRefusal(member.team);
  }
  const max = (() => {
    try { const v = Number(resolveSetting("execution.max_dispatch_depth").value); return Number.isFinite(v) ? v : DEFAULT_MAX_DEPTH; }
    catch { return DEFAULT_MAX_DEPTH; }
  })();
  if (!mayDispatch(max, env)) return refusalMessage(max, env);
  return null;
}

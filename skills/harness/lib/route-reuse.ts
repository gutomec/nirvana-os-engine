/**
 * The router's choice for a request, kept for a while: the same request routed again (a scaffold, then the same
 * dispatch with --exec; a retry) reuses it instead of a second 20 to 40 second call. The key holds the request,
 * the routing mode, the runtime that routes, the person's runtime rules and the library's registries as they are
 * on disk, so a library that changed, or another runtime, routes afresh. Only the key's hash and the decision are
 * kept, never the request's text.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findProjectRoot } from "../../_shared/lib/project-root.js";
import type { AgenticRouteDecision } from "./agentic-router.ts";

/** The most choices kept: the newest stay. */
const KEPT_MAX = 50;

export interface KeptRoute {
  decision: AgenticRouteDecision;
  /** The cards router's done states for the request, carried with the choice. */
  done: string[];
  at: number;
}

export interface RouteKeyParts {
  brief: string;
  mode: string;
  runtime: string;
  rules: unknown;
  /** The registries the router reads: their size and time on disk are part of the key. */
  registries: string[];
}

const onDisk = (file: string): string => {
  try {
    const s = fs.statSync(file);
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return "-";
  }
};

export function routeKey(parts: RouteKeyParts): string {
  return crypto
    .createHash("sha256")
    .update(JSON.stringify({
      brief: parts.brief.trim().replace(/\s+/g, " "),
      mode: parts.mode,
      runtime: parts.runtime,
      rules: parts.rules ?? null,
      library: parts.registries.map(onDisk),
    }))
    .digest("hex");
}

/** In the project's own state when the request runs in a project, else in the engine's home: never a stray folder. */
export function routeReuseFile(cwd: string): string {
  const project = findProjectRoot(path.resolve(cwd));
  const home = process.env.NIRVANA_HOME || os.homedir();
  return project ? path.join(project, ".nirvana", "state", "route-reuse.json") : path.join(home, ".nirvana", "state", "route-reuse.json");
}

function readKept(file: string): Record<string, KeptRoute> {
  try {
    const kept = JSON.parse(fs.readFileSync(file, "utf8"));
    return kept && typeof kept === "object" ? kept : {};
  } catch {
    return {};
  }
}

/** The choice kept for this key, while it is younger than `hours`; null when there is none, or reuse is off (0). */
export function keptRoute(file: string, key: string, hours: number, now = Date.now()): KeptRoute | null {
  if (!(hours > 0)) return null;
  const hit = readKept(file)[key];
  return hit?.decision?.ok && now - hit.at <= hours * 3_600_000 ? hit : null;
}

/** Keeps a choice the router made; one that failed is never kept. */
export function keepRoute(file: string, key: string, decision: AgenticRouteDecision, done: string[], hours: number, now = Date.now()): void {
  if (!(hours > 0) || !decision.ok) return;
  const kept = readKept(file);
  kept[key] = { decision, done, at: now };
  const fresh = Object.entries(kept)
    .filter(([, route]) => now - route.at <= hours * 3_600_000)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, KEPT_MAX);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(Object.fromEntries(fresh)) + "\n", { mode: 0o600 });
  } catch {
    // A choice not kept costs one router call next time, nothing more.
  }
}

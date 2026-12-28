// The router's choice is reused for the same request, and only while nothing it depends on changed.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { keepRoute, keptRoute, routeKey, routeReuseFile } from "../lib/route-reuse.ts";
import type { AgenticRouteDecision } from "../lib/agentic-router.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "route-reuse-"));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const decision = (slug: string, ok = true): AgenticRouteDecision => ({
  ok, kind: ok ? "single_business" as any : "no_match", primary_business: ok ? slug : null, mandatory_squads: [], optional_squads: [],
  suggested_mind_clones: [], candidates: [], rationale: "", runtime: null, warnings: [], cost_usd: 0.02, duration_ms: 21_000,
});

describe("the key", () => {
  const squads = path.join(TMP, "squads.json");
  fs.writeFileSync(squads, JSON.stringify({ squads: { a: {} } }));
  const parts = { brief: "a landing page", mode: "agentic", runtime: "claude-code", rules: [], registries: [squads] };
  test("the same request with other spacing is the same key; another runtime or request is not", () => {
    expect(routeKey({ ...parts, brief: "  a   landing page " })).toBe(routeKey(parts));
    expect(routeKey({ ...parts, runtime: "codex" })).not.toBe(routeKey(parts));
    expect(routeKey({ ...parts, brief: "a poem" })).not.toBe(routeKey(parts));
  });
  test("a library that changed on disk is another key", () => {
    const before = routeKey(parts);
    fs.writeFileSync(squads, JSON.stringify({ squads: { a: {}, b: {} } }));
    expect(routeKey(parts)).not.toBe(before);
  });
});

describe("what is kept", () => {
  test("a choice is reused within the hours, not after, and never when reuse is off", () => {
    const file = path.join(TMP, "kept-1.json");
    keepRoute(file, "k", decision("studio"), ["done"], 24, 1_000);
    expect(keptRoute(file, "k", 24, 1_000 + 3_600_000)?.decision.primary_business).toBe("studio");
    expect(keptRoute(file, "k", 24, 1_000 + 3_600_000)?.done).toEqual(["done"]);
    expect(keptRoute(file, "k", 24, 1_000 + 25 * 3_600_000)).toBeNull();
    expect(keptRoute(file, "k", 0, 1_000)).toBeNull();
  });
  test("a failed call is never kept, and the file holds no request text", () => {
    const file = path.join(TMP, "kept-2.json");
    keepRoute(file, "k", decision("x", false), [], 24, 1_000);
    expect(fs.existsSync(file)).toBe(false);
    keepRoute(file, routeKey({ brief: "secret plan for acme", mode: "agentic", runtime: "claude-code", rules: [], registries: [] }), decision("studio"), [], 24, 1_000);
    expect(fs.readFileSync(file, "utf8")).not.toContain("secret plan");
  });
  test("at most fifty choices, the newest", () => {
    const file = path.join(TMP, "kept-3.json");
    for (let i = 0; i < 60; i++) keepRoute(file, `k${i}`, decision(`s${i}`), [], 24, 1_000 + i);
    const kept = JSON.parse(fs.readFileSync(file, "utf8"));
    expect(Object.keys(kept)).toHaveLength(50);
    expect(kept.k59).toBeDefined();
    expect(kept.k0).toBeUndefined();
  });
});

describe("where it is kept", () => {
  test("in a project's own state; outside one, in the engine's home, never in a stray folder", () => {
    const project = path.join(TMP, "project");
    fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "schema_version: nirvana.project/v1alpha1\nproject_id: prj_test\n");
    expect(routeReuseFile(project)).toBe(path.join(fs.realpathSync.native(project), ".nirvana", "state", "route-reuse.json"));
    const stray = fs.mkdtempSync(path.join(os.tmpdir(), "stray-"));
    const home = process.env.NIRVANA_HOME;
    process.env.NIRVANA_HOME = path.join(TMP, "home");
    try {
      expect(routeReuseFile(stray)).toBe(path.join(TMP, "home", ".nirvana", "state", "route-reuse.json"));
    } finally {
      if (home === undefined) delete process.env.NIRVANA_HOME;
      else process.env.NIRVANA_HOME = home;
      fs.rmSync(stray, { recursive: true, force: true });
    }
  });
});

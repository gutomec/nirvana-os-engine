// team-hardening.test.ts — 0.18.9: a team member's dispatches are refused by
// the engine, cloned Hermes profiles lose their owner's memory, a team's
// project cost is totalled, and a tier's model is applied.
//
// Every host is a fixture: a Hermes home on disk with a stand-in `hermes`
// command, an OpenBot root and database written here, and an audit log in a
// temp folder. The real Hermes, OpenBot and Orca are never touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { askHermesBot, hermesMemoryFile, hermesProfileDir, hermesSoulFile } from "../lib/hermes-bots.ts";
import { loadTeam, memberDispatchRefusal, teamFileOf, tierModel, type TeamLibrary } from "../lib/team.ts";
import { syncHermes, teamMemberCaller } from "../lib/team-hosts.ts";
import { engineCost, hermesSessions, openBotRecords, teamCost } from "../lib/team-cost.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const DISPATCH = path.join(SKILLS, "harness", "scripts", "dispatch.ts");
const TEAM_CLI = path.join(SKILLS, "harness", "scripts", "team.ts");
const posix = process.platform !== "win32";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-team-hardening-")));
const home = path.join(root, "hermes");
const nirvana = path.join(root, "home");
const obRoot = path.join(root, "OpenBot");
const obDb = path.join(root, "openbot.db");
const logs = path.join(root, "logs");
const fake = path.join(root, "hermes-standin");
const calls = path.join(root, "calls.jsonl");
const ENV: Record<string, string | undefined> = {
  NIRVANA_HERMES_HOME: home, NIRVANA_HERMES_BIN: fake, HERMES_HOME: undefined, HERMES_SESSION_PROFILE: undefined,
  NIRVANA_HOME: nirvana, NIRVANA_HERMES_STATE: path.join(root, "hermes-clean.json"),
  NIRVANA_OPENBOT_DIR: obRoot, NIRVANA_OPENBOT_DB: obDb, NIRVANA_OPENBOT_STATE: path.join(root, "openbot-state.json"),
  HARNESS_LOGS_DIR: logs,
};
const saved: Record<string, string | undefined> = {};

// The stand-in. `profile create --help` says whether a fresh profile gets the
// person's model (no `--no-credentials` here: an old Hermes, so it clones).
// `profile create <id> --clone` copies the owner's MEMORY.md, USER.md and a
// config with the stale hook. `-p <id> config set k v` writes the value into
// that profile's config.yaml. `--help` names `--usage-file`, and a one-shot
// writes the usage report there.
const STANDIN = `#!/usr/bin/env bun
import * as fs from "node:fs";
import * as path from "node:path";
import { parseDocument } from ${JSON.stringify(require.resolve("yaml"))};
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ argv: a }) + "\\n");
const HOME = process.env.HERMES_HOME;
if (a[0] === "--help") { console.log("usage: hermes [-z PROMPT] [--usage-file PATH]"); process.exit(0); }
if (a[0] === "profile" && a[1] === "create" && a[2] === "--help") { console.log("--clone --no-alias"); process.exit(0); }
if (a[0] === "profile" && a[1] === "create") {
  const dir = path.join(HOME, "profiles", a[2]);
  fs.mkdirSync(path.join(dir, "memories"), { recursive: true });
  fs.writeFileSync(path.join(dir, "SOUL.md"), "You are the owner's Hermes.\\n");
  if (a.includes("--clone")) {
    fs.writeFileSync(path.join(dir, "memories", "MEMORY.md"), "The owner's private notes.\\n");
    fs.writeFileSync(path.join(dir, "memories", "USER.md"), "The owner prefers short answers.\\n");
    fs.writeFileSync(path.join(dir, "config.yaml"), "model:\\n  default: owner-model\\nhooks:\\n  pre_tool_call:\\n    - matcher: terminal|file\\n      command: bun /x/audit-emit-from-hermes-hook.ts pre\\n      timeout: 5\\n");
  }
  process.exit(0);
}
if (a[0] === "-p" && a[2] === "config" && a[3] === "set") {
  const file = path.join(HOME, "profiles", a[1], "config.yaml");
  const doc = parseDocument(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
  if (!doc.contents) doc.contents = doc.createNode({});
  doc.setIn(a[4].split("."), a[5]);
  fs.writeFileSync(file, doc.toString());
  process.exit(0);
}
if (a[0] === "-p" && a[4] === "-z") {
  const at = a.indexOf("--usage-file");
  if (at > 0) fs.writeFileSync(a[at + 1], JSON.stringify({ estimated_cost_usd: 0.0123, cost_status: "estimated", model: "cheap-model", session_id: "s-1", completed: true }));
  console.log("Done.");
  process.exit(0);
}
process.exit(2);
`;

beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  for (const d of [home, nirvana, obRoot, logs]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(fake, STANDIN, { mode: 0o755 });
});
afterAll(() => {
  for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  fs.rmSync(root, { recursive: true, force: true });
});

const lib: TeamLibrary = { employeeFile: () => null, cloneDir: () => null };
const teamYaml = (slug: string, models = "") => `
team: ${slug}
display_name: "${slug}"
output_root: ${JSON.stringify(path.join(root, "out", slug))}
orchestrator: director
members:
  - id: director
    name: "${slug} Director"
    tier: lead
    expert: { role: "Runs the project", delivers: "The delivery", done_when: "Every part exists" }
  - id: writer
    name: "${slug} Writer"
    reports_to: director
    expert: { role: "Writes the copy", delivers: "The copy", done_when: "Every line is concrete" }
${models}`;
function team(slug: string, models = "") {
  const dir = path.join(root, "teams", slug);
  fs.mkdirSync(path.dirname(teamFileOf(dir)), { recursive: true });
  fs.writeFileSync(teamFileOf(dir), teamYaml(slug, models));
  const { spec, problems } = loadTeam(teamFileOf(dir), lib);
  expect(problems).toEqual([]);
  return { spec: spec!, dir };
}
const callLog = (): string[][] => (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l).argv) : []);
const marker = (slug: string) => `<!-- nirvana-os:team:v1 ${slug} -->\nmember\n<!-- /nirvana-os:team -->\n`;

function dispatchEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("NIRVANA_DISPATCH_") && !k.startsWith("HERMES_SESSION_")) env[k] = v;
  delete env.HERMES_HOME;
  return { ...env, NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", ...extra };
}
const dispatch = (args: string[], cwd: string, env: Record<string, string>) => spawnSync(process.execPath, [DISPATCH, ...args, "--exec"], { cwd, env, encoding: "utf8", timeout: 60_000 });

// ── 1. A team member dispatches only squads ─────────────────────────

describe("the engine refuses a team member's business, --auto and --agent-x", () => {
  test("a Hermes profile carrying a team's section is a member; one without it is not", () => {
    const member = path.join(home, "profiles", "crew-writer");
    fs.mkdirSync(member, { recursive: true });
    fs.writeFileSync(hermesSoulFile(member), `My soul.\n\n${marker("crew")}`);
    const plain = path.join(home, "profiles", "plain");
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(hermesSoulFile(plain), "Just me.\n");
    process.env.HERMES_HOME = member;
    expect(teamMemberCaller(root)).toEqual({ team: "crew", host: "hermes", id: "crew-writer" });
    process.env.HERMES_HOME = plain;
    expect(teamMemberCaller(root)).toBeNull();
    delete process.env.HERMES_HOME;
  });

  test("an OpenBot agent's workspace carrying a team's section is a member", () => {
    const ws = path.join(obRoot, "Agents", "agent-crew");
    fs.mkdirSync(path.join(ws, "sub"), { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), `Owner text.\n\n${marker("crew")}`);
    expect(teamMemberCaller(path.join(ws, "sub"))).toEqual({ team: "crew", host: "openbot", id: "agent-crew" });
    expect(teamMemberCaller(root)).toBeNull();
  });

  test("nrv dispatch refuses the three before anything runs, and lets --squad through to its own checks", () => {
    const env = dispatchEnv({ HERMES_HOME: path.join(home, "profiles", "crew-writer") });
    const refusal = memberDispatchRefusal("crew");
    for (const args of [["--business", "acme", "a whole launch"], ["--auto", "a whole launch"], ["--agent-x", "a whole launch"], ["acme", "a whole launch"]]) {
      const r = dispatch(args, root, env);
      expect(r.status, `${args.join(" ")}: ${r.stderr}`).toBe(4);
      expect(r.stderr).toContain(refusal);
      expect(r.stderr).toContain("--squad=<squad>:<capability id>");
    }
    const squad = dispatch(["--squad=nope:x.y", "a part"], root, env);
    expect(squad.stderr).not.toContain("member of the team");
    // The same business from the person's own session is not this refusal.
    const owner = dispatch(["--business", "acme", "a whole launch"], root, dispatchEnv());
    expect(owner.stderr).not.toContain("member of the team");
  }, 120_000);

  test("from an OpenBot member's workspace the refusal is the same", () => {
    const r = dispatch(["--auto", "a whole launch"], path.join(obRoot, "Agents", "agent-crew"), dispatchEnv());
    expect(r.status).toBe(4);
    expect(r.stderr).toContain("you are a member of the team crew");
  }, 60_000);
});

// ── 2. Clean cloned Hermes profiles ─────────────────────────────────

describe.skipIf(!posix)("a cloned Hermes profile starts clean", () => {
  test("a profile created by --clone loses the owner's MEMORY.md, keeps USER.md and gets the current hook matcher", () => {
    const { spec } = team("clean");
    const r = syncHermes(spec, lib, { create: true });
    expect(r.failed).toEqual([]);
    const dir = hermesProfileDir("clean-writer");
    expect(fs.readFileSync(hermesMemoryFile(dir), "utf8")).toBe("");
    expect(fs.readFileSync(path.join(dir, "memories", "USER.md"), "utf8")).toBe("The owner prefers short answers.\n");
    const config = parseYaml(fs.readFileSync(path.join(dir, "config.yaml"), "utf8"));
    expect(config.hooks.pre_tool_call[0].matcher).toBe("terminal|write_file|patch");
    // Created clean, so nothing was backed up and a re-sync keeps the Bot's own memory.
    fs.writeFileSync(hermesMemoryFile(dir), "A lesson about this role.\n");
    syncHermes(spec, lib, { create: true });
    expect(fs.readFileSync(hermesMemoryFile(dir), "utf8")).toBe("A lesson about this role.\n");
    expect(fs.existsSync(path.join(nirvana, ".nirvana", "backups", "hermes", "clean-writer"))).toBe(false);
  });

  test("a re-sync repairs an existing member once, with a backup; other profiles are untouched", () => {
    const { spec } = team("older");
    const write = (id: string, soul: string) => {
      const dir = path.join(home, "profiles", id);
      fs.mkdirSync(path.join(dir, "memories"), { recursive: true });
      fs.writeFileSync(hermesSoulFile(dir), soul);
      fs.writeFileSync(hermesMemoryFile(dir), "The owner's private notes.\n");
      fs.writeFileSync(path.join(dir, "config.yaml"), "hooks:\n  post_tool_call:\n    - matcher: terminal|file\n      command: bun /x/audit-emit-from-hermes-hook.ts post\n    - matcher: terminal|file\n      command: my-own-hook\n");
      return dir;
    };
    const member = write("older-director", marker("older"));
    const writer = write("older-writer", marker("older"));
    const stranger = write("someone-else", "Not a team.\n");
    const r = syncHermes(spec, lib);
    expect(r.repaired.map((x) => [x.id, x.memory, x.hook]).sort()).toEqual([["older-director", true, true], ["older-writer", true, true]]);
    expect(fs.readFileSync(hermesMemoryFile(member), "utf8")).toBe("");
    const backup = r.repaired.find((x) => x.id === "older-director")!.backup!;
    expect(backup.startsWith(path.join(nirvana, ".nirvana", "backups", "hermes", "older-director", "MEMORY."))).toBe(true);
    expect(fs.readFileSync(backup, "utf8")).toBe("The owner's private notes.\n");
    const hooks = parseYaml(fs.readFileSync(path.join(writer, "config.yaml"), "utf8")).hooks.post_tool_call;
    expect(hooks.map((h: any) => h.matcher)).toEqual(["terminal|write_file|patch", "terminal|file"]);
    expect(fs.readFileSync(hermesMemoryFile(stranger), "utf8")).toBe("The owner's private notes.\n");
    // Once repaired, the next sync leaves the member's memory alone.
    fs.writeFileSync(hermesMemoryFile(member), "Its own lesson.\n");
    expect(syncHermes(spec, lib).repaired).toEqual([]);
    expect(fs.readFileSync(hermesMemoryFile(member), "utf8")).toBe("Its own lesson.\n");
  });
});

// ── 4. Model per tier ───────────────────────────────────────────────

describe("a tier's model", () => {
  const MODELS = `models:
  lead: { provider: claude, model: claude-opus-5-5, effort: high, hermes: { provider: openrouter, model: anthropic/claude-opus-5.5 }, openbot: { effort: xhigh } }
`;

  test("the host's block overrides the tier's own fields, and a bad block is a problem", () => {
    const { spec } = team("tiers", MODELS);
    expect(tierModel(spec, "lead")).toEqual({ provider: "claude", model: "claude-opus-5-5", effort: "high" });
    expect(tierModel(spec, "lead", "hermes")).toEqual({ provider: "openrouter", model: "anthropic/claude-opus-5.5", effort: "high" });
    expect(tierModel(spec, "lead", "openbot")).toEqual({ provider: "claude", model: "claude-opus-5-5", effort: "xhigh" });
    expect(tierModel(spec, "member", "hermes")).toEqual({});
    const dir = path.join(root, "teams", "badtier");
    fs.mkdirSync(path.dirname(teamFileOf(dir)), { recursive: true });
    fs.writeFileSync(teamFileOf(dir), teamYaml("badtier", "models:\n  lead: { model: x, hermes: oops }\n"));
    expect(loadTeam(teamFileOf(dir), lib).problems).toEqual(["models.lead.hermes: expected a mapping (provider, model, effort)"]);
  });

  test.skipIf(!posix)("sync sets the lead's model on Hermes with config set, once, and nothing for a tier with none", () => {
    for (const id of ["tiers-director", "tiers-writer"]) {
      fs.mkdirSync(path.join(home, "profiles", id), { recursive: true });
      fs.writeFileSync(hermesSoulFile(path.join(home, "profiles", id)), "");
    }
    fs.rmSync(calls, { force: true });
    const { spec } = team("tiers", MODELS);
    const r = syncHermes(spec, lib);
    expect(r.models).toEqual([{ id: "tiers-director", set: ["model.default=anthropic/claude-opus-5.5", "model.provider=openrouter", "agent.reasoning_effort=high"], failed: null }]);
    expect(callLog().filter((a) => a[2] === "config")).toEqual([
      ["-p", "tiers-director", "config", "set", "model.default", "anthropic/claude-opus-5.5"],
      ["-p", "tiers-director", "config", "set", "model.provider", "openrouter"],
      ["-p", "tiers-director", "config", "set", "agent.reasoning_effort", "high"],
    ]);
    fs.rmSync(calls, { force: true });
    expect(syncHermes(spec, lib).models).toEqual([]);
    expect(callLog().filter((a) => a[2] === "config")).toEqual([]);
    // No models at all: no config call.
    const plain = team("tiers");
    expect(syncHermes(plain.spec, lib).models).toEqual([]);
  });

  test("the OpenBot plan names provider, model and reasoningEffort for create_agent", () => {
    const { dir } = team("obtiers", MODELS);
    const r = spawnSync(process.execPath, [TEAM_CLI, "sync", "--dir", dir, "--host", "openbot"], { cwd: dir, env: dispatchEnv(), encoding: "utf8" });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('name "obtiers Director" | title "expert-x: Runs the project" | provider "claude" | model "claude-opus-5-5" | reasoningEffort "xhigh"');
    expect(r.stdout).toContain('name "obtiers Writer" | title "expert-x: Writes the copy" | no provider or model: it starts on yours');
  });
});

// ── 3. A team's project cost ────────────────────────────────────────

describe("a team's project cost", () => {
  const secs = (iso: string) => Date.parse(iso) / 1000;

  function hermesDb(id: string, rows: Array<{ id: string; started: string; ended?: string; est?: number | null; actual?: number | null }>, extraColumns = true) {
    const dir = path.join(home, "profiles", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.rmSync(path.join(dir, "state.db"), { force: true });
    const db = new Database(path.join(dir, "state.db"));
    db.exec(extraColumns
      ? "CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL NOT NULL, ended_at REAL, last_activity_at REAL, model TEXT, estimated_cost_usd REAL, actual_cost_usd REAL, cost_status TEXT)"
      : "CREATE TABLE sessions (id TEXT PRIMARY KEY, started_at REAL NOT NULL)");
    for (const r of rows) {
      if (extraColumns) db.query("INSERT INTO sessions VALUES (?, ?, ?, NULL, 'cheap', ?, ?, ?)").run(r.id, secs(r.started), r.ended ? secs(r.ended) : null, r.est ?? null, r.actual ?? null, r.est != null ? "estimated" : null);
      else db.query("INSERT INTO sessions VALUES (?, ?)").run(r.id, secs(r.started));
    }
    db.close();
  }

  function project(slug: string, delivered: string): string {
    const dir = path.join(root, "out", slug, "launch");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "brief.md"), "# Brief\n");
    fs.writeFileSync(path.join(dir, "delivery.md"), "# Delivery\n");
    fs.utimesSync(path.join(dir, "delivery.md"), new Date(delivered), new Date(delivered));
    return dir;
  }

  test("Hermes sessions: only those active in the window, actual cost before the estimate, a missing column is no data", () => {
    hermesDb("costs-director", [
      { id: "before", started: "2026-11-20T10:00:00Z", ended: "2026-11-20T10:05:00Z", est: 9 },
      { id: "intake", started: "2026-11-28T09:55:00Z", ended: "2026-11-28T10:30:00Z", est: 0.02 },
      { id: "work", started: "2026-11-28T11:00:00Z", ended: "2026-11-28T11:10:00Z", est: 0.5, actual: 0.4 },
      { id: "unpriced", started: "2026-11-28T11:20:00Z", ended: "2026-11-28T11:21:00Z", est: null },
      { id: "after", started: "2026-11-29T10:00:00Z", est: 7 },
    ]);
    const rows = hermesSessions("costs-director", hermesProfileDir("costs-director"), Date.parse("2026-11-28T10:00:00Z"), Date.parse("2026-11-28T12:00:00Z"));
    expect(rows.map((r) => [r.session_id, r.cost_usd, r.cost_status])).toEqual([["intake", 0.02, "estimated"], ["work", 0.4, "actual"], ["unpriced", null, null]]);
    hermesDb("costs-old", [{ id: "a", started: "2026-11-28T11:00:00Z" }], false);
    expect(hermesSessions("costs-old", hermesProfileDir("costs-old"), 0, Date.now()).map((r) => r.cost_usd)).toEqual([null]);
    expect(hermesSessions("nobody", path.join(home, "profiles", "nobody"), 0, Date.now())).toEqual([]);
  });

  test("OpenBot records in the window; a database with no usage table is no data", () => {
    const db = new Database(obDb);
    db.exec("CREATE TABLE IF NOT EXISTS projection_agents (agent_id TEXT PRIMARY KEY, agent_json TEXT)");
    db.exec("CREATE TABLE IF NOT EXISTS agent_usage_records (agent_id TEXT NOT NULL, record_id TEXT NOT NULL, session_id TEXT NOT NULL, turn_id TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, occurred_at TEXT NOT NULL, tokens_json TEXT NOT NULL, estimated_cost_usd REAL, rate_basis TEXT, recorded_at TEXT NOT NULL, PRIMARY KEY(agent_id, record_id))");
    const add = (agent: string, rec: string, at: string, cost: number | null) => db.query("INSERT INTO agent_usage_records VALUES (?, ?, 's', 't', 'claude', 'sonnet', ?, '{}', ?, 'list', ?)").run(agent, rec, at, cost, at);
    add("agent-cw", "r1", "2026-11-28T10:30:00.000Z", 0.1);
    add("agent-cw", "r2", "2026-11-28T11:30:00.000Z", null);
    add("agent-cw", "r3", "2026-11-27T11:30:00.000Z", 5);
    add("agent-other", "r4", "2026-11-28T10:30:00.000Z", 3);
    db.query("INSERT OR REPLACE INTO projection_agents VALUES ('agent-cw', ?)").run(JSON.stringify({ name: "costs Writer" }));
    db.close();
    const rows = openBotRecords(["agent-cw"], Date.parse("2026-11-28T10:00:00Z"), Date.parse("2026-11-28T12:00:00Z"));
    expect(rows.map((r) => [r.record_id, r.cost_usd])).toEqual([["r1", 0.1], ["r2", null]]);
    const empty = path.join(root, "empty.db");
    new Database(empty).close();
    expect(openBotRecords(["agent-cw"], 0, Date.now(), empty)).toEqual([]);
  });

  test("the engine's cost is the dispatches whose outputs are inside the project", () => {
    const dir = project("costs", "2026-11-28T11:50:00Z");
    const day = path.join(logs, "2026-11-28");
    fs.mkdirSync(day, { recursive: true });
    const lines = [
      { event: "dispatch_squad", trace_id: "p-in", outputs_dir: path.join(dir, "finance", "ledger"), ts: "2026-11-28T11:00:00Z" },
      { event: "agent_executed", trace_id: "p-in", cost_usd: 0.25, ts: "2026-11-28T11:05:00Z" },
      { event: "agentic_route_decision", trace_id: "p-in", cost_usd: 0.01, ts: "2026-11-28T11:00:01Z" },
      { event: "dispatch_squad", trace_id: "p-out", outputs_dir: path.join(root, "elsewhere"), ts: "2026-11-28T11:00:00Z" },
      { event: "agent_executed", trace_id: "p-out", cost_usd: 4, ts: "2026-11-28T11:05:00Z" },
    ];
    fs.writeFileSync(path.join(day, "audit.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    expect(engineCost(dir, Date.parse("2026-11-28T10:00:00Z"), Date.parse("2026-11-28T12:00:00Z"))).toEqual([{ project_id: "p-in", cost_usd: 0.26 }]);
  });

  test("nrv team cost writes _COST.json with every source, keeps a deleted agent's records, and status shows the total", () => {
    // The writer is an OpenBot agent of this team; the director a Hermes Bot.
    const ws = path.join(obRoot, "Agents", "agent-cw");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "AGENTS.md"), "<!-- nirvana-os:team:v1 costs -->\nx\n<!-- /nirvana-os:team -->\n");
    const { spec, dir: teamDir } = team("costs");
    const folder = path.join(spec.output_root, "launch");
    expect(teamCost(spec, folder).basis.length).toBeGreaterThan(0);

    const env = dispatchEnv();
    const run = (args: string[]) => spawnSync(process.execPath, [TEAM_CLI, ...args, "--dir", teamDir], { cwd: teamDir, env, encoding: "utf8" });
    // The folder was made during this test, so its window is around now: the fixtures are put there.
    const nowIso = (offsetMin: number) => new Date(Date.now() + offsetMin * 60_000).toISOString();
    fs.utimesSync(path.join(folder, "delivery.md"), new Date(nowIso(5)), new Date(nowIso(5)));
    hermesDb("costs-director", [{ id: "live", started: nowIso(-1), ended: nowIso(1), est: 0.03 }]);
    const db = new Database(obDb);
    db.query("INSERT INTO agent_usage_records VALUES ('agent-cw', 'live1', 's', 't', 'claude', 'sonnet', ?, '{}', 0.07, 'list', ?)").run(nowIso(0), nowIso(0));
    db.close();
    const today = path.join(logs, new Date().toISOString().slice(0, 10));
    fs.mkdirSync(today, { recursive: true });
    fs.appendFileSync(path.join(today, "audit.jsonl"), [
      JSON.stringify({ event: "dispatch_squad", trace_id: "p-live", outputs_dir: path.join(folder, "copy", "squad"), ts: nowIso(0) }),
      JSON.stringify({ event: "agent_executed", trace_id: "p-live", cost_usd: 0.5, ts: nowIso(0) }),
    ].join("\n") + "\n");

    const r = run(["cost", "launch"]);
    expect(r.status, r.stderr).toBe(0);
    const file = JSON.parse(fs.readFileSync(path.join(folder, "_COST.json"), "utf8"));
    expect(file.sources.hermes).toBeCloseTo(0.03, 6);
    expect(file.sources.openbot).toBeCloseTo(0.07, 6);
    expect(file.engine).toContainEqual({ project_id: "p-live", cost_usd: 0.5 });
    expect(file.total_usd).toBeCloseTo(file.sources.hermes + file.sources.openbot + file.sources.engine, 6);
    expect(file.members.map((m: any) => [m.id, m.host])).toEqual([["director", "hermes"], ["writer", "openbot"]]);
    expect(file.basis.join(" ")).toContain("not a subscription charge");
    expect(r.stdout).toContain("Total: US$");

    // OpenBot deleted the agent and its records: the snapshot keeps them.
    const db2 = new Database(obDb);
    db2.exec("DELETE FROM agent_usage_records WHERE agent_id = 'agent-cw'");
    db2.close();
    fs.rmSync(ws, { recursive: true, force: true });
    expect(run(["cost", folder]).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(folder, "_COST.json"), "utf8")).sources.openbot).toBeCloseTo(0.07, 6);

    const s = run(["status"]);
    expect(s.status, s.stderr).toBe(0);
    expect(s.stdout).toMatch(/Last project: .*launch — cost US\$ \d+\.\d{4}/);
    expect(run(["cost", "nope"]).status).not.toBe(0);
  });
});

// ── nrv bot ask reads the turn's cost ───────────────────────────────

describe.skipIf(!posix)("a Hermes Bot's turn reports its cost", () => {
  test("--usage-file is passed when the installed hermes takes it, and its cost comes back", async () => {
    const dir = path.join(home, "profiles", "pricey");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "profile.yaml"), "ui_meta:\n  hermes-bots: {}\n");
    fs.rmSync(calls, { force: true });
    const r = await askHermesBot("pricey", "A task.", { outDir: path.join(root, "out-pricey"), timeoutMs: 20_000 });
    expect(r.state).toBe("done");
    expect(r.usage).toEqual({ cost_usd: 0.0123, cost_status: "estimated", model: "cheap-model", session_id: "s-1" });
    const call = callLog().find((a) => a[0] === "-p")!;
    expect(call.slice(0, 5)).toEqual(["-p", "pricey", "--in", path.join(root, "out-pricey"), "-z"]);
    expect(call[6]).toBe("--usage-file");
    expect(fs.existsSync(call[7])).toBe(false);
  });
});

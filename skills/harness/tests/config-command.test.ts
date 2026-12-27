// config-command.test.ts — `nrv config list|get|set|unset|explain` end to end:
// the effective value and origin per key, the default write scope (the
// project inside one, else global), the refusals (invalid value, unknown key,
// a scope the key rejects, a key pinned by a variable), the audit event of
// every write, and a config file the resolver cannot read. Hermetic: a temp
// HOME (HOME and NIRVANA_HOME), a temp project, a temp harness log; every
// schema variable scrubbed from the inherited environment. Runs with: bun test skills/harness/tests
import { parseAuditLine } from "../../_shared/lib/cloudevents.js";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { SETTINGS_SCHEMA } from "../../_shared/lib/settings.ts";
import { removeDir } from "./helpers/temp-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

/** The body of a config file, with the self-documenting header a blank file is
 *  born with stripped off. The header names the layer and says `nrv update`
 *  never replaces the global one; the body is what these assertions are about. */
const body = (file: string): string => {
  const text = fs.readFileSync(file, "utf8");
  return text.startsWith("# Nirvana-OS —")
    ? text.slice(text.indexOf("\n\n") + 2).replace(/^\n+/, "")
    : text;
};


const SCRIPT = path.join(import.meta.dir, "..", "scripts", "config.ts");
const SCHEMA_VARIABLES = new Set(SETTINGS_SCHEMA.flatMap((spec) => [spec.env, ...(spec.envAliases ?? [])]).filter((name): name is string => !!name));

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) removeDir(root); });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-config-cmd-")));
  roots.push(root);
  const home = path.join(root, "home");
  const project = path.join(root, "project");
  const logs = path.join(root, "logs");
  fs.mkdirSync(path.join(home, ".nirvana"), { recursive: true });
  fs.mkdirSync(path.join(project, ".nirvana"), { recursive: true });
  fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "{}\n");
  return { root, home, project, logs, globalFile: path.join(home, ".nirvana", "config.yaml"), projectFile: path.join(project, ".nirvana", "config.yaml") };
}
type Fixture = ReturnType<typeof fixture>;

function nrvConfig(setup: Fixture, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || SCHEMA_VARIABLES.has(key) || key === "NIRVANA_PROJECT_ROOT" || key === "HARNESS_LOGS_DIR" || key === "CI") continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: setup.home, USERPROFILE: setup.home, NIRVANA_HOME: setup.home, HARNESS_LOGS_DIR: setup.logs,
    NIRVANA_SCOPE_QUIET: "1", NIRVANA_SKIP_PATH_PERSIST: "1", NO_COLOR: "1",
  }, opts.env ?? {});
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: opts.cwd ?? setup.root, encoding: "utf8", env });
  // `out` / `err` read paths with slashes whatever the OS prints; `stdout` stays raw for JSON.
  return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "", out: slashes(r.stdout ?? ""), err: slashes(r.stderr ?? "") };
}

const slashes = (text: string): string => text.replace(/\\/g, "/");

function auditEvents(setup: Fixture): Array<Record<string, unknown>> {
  let days: string[] = [];
  try { days = fs.readdirSync(setup.logs); } catch { return []; }
  return days.flatMap((day) => {
    try { return fs.readFileSync(path.join(setup.logs, day, "audit.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((line) => parseAuditLine(line)); }
    catch { return []; }
  });
}

describe("nrv config", () => {
  test("list prints every key with its effective value, origin and default; --json is the same as data", () => {
    const setup = fixture();
    fs.writeFileSync(setup.globalFile, "routing:\n  mode: cards\n", "utf8");
    const text = nrvConfig(setup, ["list"]);
    expect(text.status).toBe(0);
    expect(text.out).toMatch(/^key\s+value\s+source\s+default$/m);
    expect(text.out).toMatch(/^routing\.mode\s+cards\s+global ~\/\.nirvana\/config\.yaml\s+agentic$/m);
    expect(text.out).toMatch(/^multi_target\.enabled\s+true\s+default\s+true$/m);
    const json = nrvConfig(setup, ["list", "--json"], { env: { NIRVANA_ROUTER_DENSE: "1" } });
    expect(json.status).toBe(0);
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.key)).toEqual(SETTINGS_SCHEMA.map((spec) => spec.key));
    expect(rows.find((row) => row.key === "routing.mode")).toMatchObject({ value: "cards", source: "global", path: setup.globalFile, default: "agentic", kind: "enum", options: ["agentic", "cards"], env: "NIRVANA_ROUTING_MODE" });
    expect(rows.find((row) => row.key === "routing.dense")).toMatchObject({ value: "fallback", source: "env", variable: "NIRVANA_ROUTER_DENSE", raw: "1" });
    expect(rows.every((row) => row.secret === false && typeof row.description === "string")).toBe(true);
  }, spawnBudgetMs(2));

  test("list takes words, and --changed: the settings about something, with what each does, and what differs from the default", () => {
    const setup = fixture();
    fs.writeFileSync(setup.globalFile, "routing:\n  mode: cards\n", "utf8");
    const about = nrvConfig(setup, ["list", "ROUTING", "mode"]);
    expect(about.stdout).toMatch(/^routing\.mode\s+cards\s+global .*\n {4}\S/m);
    expect(about.stdout).not.toMatch(/^multi_target\.enabled/m);
    const changed = nrvConfig(setup, ["list", "--changed"]);
    expect(changed.stdout.trim().split("\n").map((row) => row.split(/\s+/)[0])).toEqual(["key", "routing.mode"]);
    expect(changed.err).toContain(`1 of ${SETTINGS_SCHEMA.length} settings`);
    const none = nrvConfig(setup, ["list", "xyzzy"]);
    expect(none.status).toBe(0);
    expect(none.stdout).toContain(`no setting about: xyzzy · nrv config list shows all ${SETTINGS_SCHEMA.length}`);
  }, spawnBudgetMs(3));

  test("set writes the project inside one and the global outside, get reads the effective value, every write is audited", () => {
    const setup = fixture();
    const inside = nrvConfig(setup, ["set", "routing.mode", "cards"], { cwd: path.join(setup.project, ".nirvana") });
    expect(inside.status).toBe(0);
    expect(inside.out).toContain(`routing.mode = cards written to ${slashes(setup.projectFile)} (project)`);
    expect(body(setup.projectFile)).toBe('routing:\n  mode: "cards"\n');

    const outside = nrvConfig(setup, ["set", "quality_gate.max_revisions", "4"]);
    expect(outside.status).toBe(0);
    expect(outside.out).toContain("quality_gate.max_revisions = 4 written to ~/.nirvana/config.yaml (global)");
    expect(body(setup.globalFile)).toBe("quality_gate:\n  max_revisions: 4\n");

    const shadowed = nrvConfig(setup, ["set", "routing.mode", "agentic", "--global"], { cwd: setup.project });
    expect(shadowed.out).toContain("routing.mode = agentic written to ~/.nirvana/config.yaml (global)");
    expect(shadowed.out).toContain(`effective value now: cards (project ${slashes(setup.projectFile)})`);
    expect(nrvConfig(setup, ["get", "routing.mode"], { cwd: setup.project }).stdout.trim()).toBe("cards");
    expect(nrvConfig(setup, ["get", "routing.mode"]).stdout.trim()).toBe("agentic");
    expect(JSON.parse(nrvConfig(setup, ["get", "quality_gate.max_revisions", "--json"]).stdout)).toMatchObject({ key: "quality_gate.max_revisions", value: 4, source: "global" });

    const again = nrvConfig(setup, ["set", "quality_gate.max_revisions", "4"]);
    expect(again.stdout).toContain("was already 4");

    expect(auditEvents(setup).filter((event) => event.event === "x_settings_changed")).toEqual([
      expect.objectContaining({ key: "routing.mode", scope: "project", path: setup.projectFile, from: null, to: "cards" }),
      expect.objectContaining({ key: "quality_gate.max_revisions", scope: "global", path: setup.globalFile, from: null, to: 4 }),
      expect.objectContaining({ key: "routing.mode", scope: "global", path: setup.globalFile, from: null, to: "agentic" }),
    ]);
  }, spawnBudgetMs(8));

  test("refusals: an invalid value, an unknown key, a scope the key rejects, a key pinned by a variable, missing arguments", () => {
    const setup = fixture();
    const invalid = nrvConfig(setup, ["set", "routing.mode", "turbo"]);
    expect(invalid.status).toBe(4);
    expect(invalid.stderr).toContain('nrv config: routing.mode: invalid value "turbo"; expected agentic | cards');
    const unknown = nrvConfig(setup, ["get", "routing.nope"]);
    expect(unknown.status).toBe(4);
    expect(unknown.stderr).toContain("unknown key: routing.nope");
    const scope = nrvConfig(setup, ["set", "updates.check", "false", "--project"], { cwd: setup.project });
    expect(scope.status).toBe(4);
    expect(scope.stderr).toContain("updates.check only accepts scope global");
    const pinned = nrvConfig(setup, ["set", "routing.mode", "cards"], { env: { NIRVANA_ROUTING_MODE: "agentic" } });
    expect(pinned.status).toBe(4);
    expect(pinned.stderr).toContain("routing.mode is pinned by the variable NIRVANA_ROUTING_MODE=agentic");
    expect(fs.existsSync(setup.globalFile)).toBe(false);
    const noProject = nrvConfig(setup, ["set", "routing.mode", "cards", "--project"]);
    expect(noProject.status).toBe(4);
    expect(noProject.stderr).toContain("no Nirvana project");
    expect(nrvConfig(setup, ["set", "routing.mode"]).status).toBe(4);
    expect(nrvConfig(setup, ["frobnicate"]).status).toBe(4);
    expect(auditEvents(setup)).toEqual([]);
  }, spawnBudgetMs(7));

  test("unset removes the key and audits it; explain describes the key", () => {
    const setup = fixture();
    fs.writeFileSync(setup.globalFile, "# mine\nrouting:\n  mode: fast\n  dense: fallback\n", "utf8");
    const removed = nrvConfig(setup, ["unset", "routing.mode"]);
    expect(removed.status).toBe(0);
    expect(removed.out).toContain("routing.mode removed from ~/.nirvana/config.yaml (global); was fast");
    expect(body(setup.globalFile)).toBe("# mine\nrouting:\n  dense: fallback\n");
    expect(nrvConfig(setup, ["unset", "routing.mode"]).out).toContain("was not set");
    expect(auditEvents(setup).filter((event) => event.event === "x_settings_changed")).toEqual([
      expect.objectContaining({ key: "routing.mode", scope: "global", from: "fast", to: null }),
    ]);

    const explain = nrvConfig(setup, ["explain", "routing.dense"]);
    expect(explain.status).toBe(0);
    expect(explain.stdout).toContain("routing.dense — ");
    expect(explain.stdout).toContain("type:      off | fallback");
    expect(explain.stdout).toContain("default:   off");
    expect(explain.stdout).toContain("scopes:    global, project");
    expect(explain.stdout).toContain("variable:  NIRVANA_ROUTER_DENSE");
    expect(explain.out).toContain("effective: fallback (global ~/.nirvana/config.yaml)");
    expect(nrvConfig(setup, ["explain", "multi_target.enabled"]).stdout).toContain("(also NIRVANA_MULTI_TARGET_ENGINE)");
  }, spawnBudgetMs(4));

  test("the retired routing.mode fast: set is refused with exit 4, a stored one reads as the profile default, once loudly", () => {
    const setup = fixture();
    const refused = nrvConfig(setup, ["set", "routing.mode", "fast"]);
    expect(refused.status).toBe(4);
    expect(refused.stderr).toContain('routing.mode: "fast" was retired');
    expect(refused.stderr).toContain("expected agentic | cards");
    expect(fs.existsSync(setup.globalFile)).toBe(false);

    fs.writeFileSync(setup.globalFile, "execution:\n  profile: balanced\nrouting:\n  mode: fast\n", "utf8");
    const got = nrvConfig(setup, ["get", "routing.mode"]);
    expect(got.status).toBe(0);
    expect(got.stdout.trim()).toBe("cards");
    expect(got.err).toContain(`routing.mode: "fast" in ${slashes(setup.globalFile)} was retired`);
    expect(got.stderr).toContain("nrv config unset routing.mode --global");
    expect(got.stderr.split("was retired").length - 1).toBe(1);
  }, spawnBudgetMs(2));

  test("a config file the resolver cannot read is reported with its path, exit 1", () => {
    const setup = fixture();
    fs.writeFileSync(setup.globalFile, "routing: [oops\n", "utf8");
    const broken = nrvConfig(setup, ["list"]);
    expect(broken.status).toBe(1);
    expect(broken.err).toContain(`nrv config: ${slashes(setup.globalFile)}: invalid YAML`);
    fs.writeFileSync(setup.globalFile, "routing:\n  mode: turbo\n", "utf8");
    const bad = nrvConfig(setup, ["get", "routing.mode"]);
    expect(bad.status).toBe(4);
    expect(bad.err).toContain(`${slashes(setup.globalFile)}: routing.mode: invalid value "turbo"`);
    // The write does not validate what it replaces, so the file can be repaired from the CLI.
    expect(nrvConfig(setup, ["set", "routing.mode", "cards"]).status).toBe(0);
    expect(nrvConfig(setup, ["get", "routing.mode"]).stdout.trim()).toBe("cards");
  }, spawnBudgetMs(4));
});

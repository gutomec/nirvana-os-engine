// team-delivery.e2e.test.ts — a team's squad work goes through the same chain
// as a direct dispatch.
//
// Until 0.18.8 every team member was told never to call `nrv dispatch`, so a
// part of a team's project that was a squad's capability skipped the squad's
// program checks, the quality gate, the seal and the audit chain. A member now
// hands that part to `nrv dispatch --squad=<slug>:<capability> … --exec`.
//
// The host is faked: the member is the instruction text `compileMember` gives
// it, and its "turn" is this test running the command that text names, from the
// team's project folder, with the environment a host agent has (no
// NIRVANA_DISPATCH_DEPTH, no NIRVANA_DISPATCH_ROLE). A fake `claude` on PATH is
// the squad's worker: it writes a wrong total first, so the program check has
// something to correct, and it tries to dispatch from inside the squad, so the
// recursion guard is exercised. No LLM, no network.
//
// What is pinned:
//   1. the command a member is told is a squad dispatch with --exec, and it
//      runs the squad's program check, corrects, passes the gate and seals;
//   2. one audit trace for that delivery, in one log;
//   3. the squad's worker cannot dispatch (no recursion);
//   4. the same work dispatched directly costs the same: same worker calls,
//      same cost, same verdict.
import { parseAuditLine } from "../../_shared/lib/cloudevents.js";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { compileMember, loadTeam, teamFileOf, type TeamLibrary } from "../../_shared/lib/team.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const REPO = path.resolve(import.meta.dir, "..", "..", "..");
const SKILLS = path.join(REPO, "skills");
const DISPATCH = path.join(SKILLS, "harness", "scripts", "dispatch.ts");

const PASSING_HTML = [
  "<!doctype html><html><head><title>Month close</title></head><body><main>",
  "<h1>Month close</h1><p>This local fixture contains enough structured content for deterministic validation.</p>",
  "<p>The manifest, quality gate and publication stages all run without network access or an external runtime.</p>",
  "</main></body></html>",
].join("");

// The squad's program check: total.txt must say 100.
const CHECK_SUM = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const file = path.join(process.argv[2] ?? ".", "total.txt");
if (!fs.existsSync(file)) { console.log("total.txt is not in the outputs folder"); process.exit(2); }
const total = fs.readFileSync(file, "utf8").trim();
if (total !== "100") { console.log("total.txt says " + total + "; the lines add up to 100"); process.exit(1); }
process.exit(0);
`;

// The squad's worker. Every call is counted; the first writes 90, later ones
// 100. The first also tries a dispatch of its own and records what happened.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
await Bun.stdin.text();
const capture = process.env.FAKE_CAPTURE_DIR;
const calls = path.join(capture, "calls.log");
const n = (fs.existsSync(calls) ? fs.readFileSync(calls, "utf8").split("\n").filter(Boolean).length : 0) + 1;
fs.appendFileSync(calls, JSON.stringify({ n, depth: process.env.NIRVANA_DISPATCH_DEPTH ?? null, role: process.env.NIRVANA_DISPATCH_ROLE ?? null }) + "\n");
if (n === 1) {
  const r = spawnSync(process.execPath, [process.env.FAKE_DISPATCH, "--squad=ledger:finance.close.execute", "a nested part", "--exec"], { encoding: "utf8", env: process.env });
  fs.writeFileSync(path.join(capture, "nested.json"), JSON.stringify({ status: r.status, stderr: r.stderr }), "utf8");
}
const out = process.env.FAKE_CLAUDE_OUTPUTS_ROOT;
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "close.html"), ${JSON.stringify(PASSING_HTML)}, "utf8");
fs.writeFileSync(path.join(out, "total.txt"), n === 1 ? "90" : "100", "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: "sess-fake", total_cost_usd: 0.01 }));
`;

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

function writeLibrary(home: string): { lib: TeamLibrary; squadDir: string } {
  const squadDir = path.join(home, "squads", "ledger");
  fs.mkdirSync(path.join(squadDir, "agents"), { recursive: true });
  fs.mkdirSync(path.join(squadDir, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(squadDir, "agents", "closer.md"), "# closer\n", "utf8");
  fs.writeFileSync(path.join(squadDir, "scripts", "check-sum.ts"), CHECK_SUM, "utf8");
  fs.writeFileSync(path.join(squadDir, "squad.yaml"), [
    "name: ledger", "version: 1.0.0", 'protocol: "5.0"', "description: Closes the month and states its total.",
    "experimental_domains: true", "components:", "  agents: [closer.md]", "  tasks: []", "  workflows: []", "capabilities:",
    "  - id: finance.close.execute", "    description: Close the month and state the total.", "    domains: [finance]", "    produces: [report]",
    '    examples: ["close the month"]', "    invoke:", "      type: agent", "      ref: closer",
    "    acceptance:", "      - id: totals_match", "        description: the total equals the sum of the lines", "        blocking: true",
    "        check: scripts/check-sum.ts", "",
  ].join("\n"), "utf8");
  const employee = path.join(home, "businesses", "acme", "employees", "controller.md");
  fs.mkdirSync(path.dirname(employee), { recursive: true });
  fs.writeFileSync(employee, "---\nname: controller\nrole: Controller\nsquads_authorized: [ledger]\n---\n# Controller\nCloses the books.\n", "utf8");
  const lib: TeamLibrary = {
    employeeFile: (r) => (r === "acme/controller" ? employee : null),
    cloneDir: () => null,
    squadDir: (s) => (s === "ledger" ? squadDir : null),
  };
  return { lib, squadDir };
}

function fixture() {
  const root = makeTempRoot("nrv-team-delivery-"); roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const capture = path.join(root, "capture");
  const teamDir = path.join(root, "team");
  const project = path.join(root, "team-out", "month-close");
  for (const d of [home, capture, project]) fs.mkdirSync(d, { recursive: true });
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  const { lib } = writeLibrary(home);
  fs.mkdirSync(path.dirname(teamFileOf(teamDir)), { recursive: true });
  fs.writeFileSync(teamFileOf(teamDir), [
    "team: books", 'display_name: "Books"', `output_root: ${JSON.stringify(path.dirname(project))}`, "orchestrator: director", "members:",
    "  - id: director", '    name: "Director"', "    tier: lead",
    '    expert: { role: "Runs the close", delivers: "The delivery", done_when: "Every part exists" }',
    "  - id: controller", '    name: "Controller"', "    role_from: acme/controller", "    reports_to: director", "",
  ].join("\n"), "utf8");
  const { spec, problems } = loadTeam(teamFileOf(teamDir), lib);
  expect(problems).toEqual([]);
  const instructions = compileMember(spec!, spec!.members.find((m) => m.id === "controller")!, { host: "claude-code", lib });

  // The environment of an agent on its host: the operator's, with no dispatch depth or role.
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), NIRVANA_SKILLS_DIR: SKILLS,
    NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false",
    NIRVANA_ORCA_BOTS_DIR: path.join(root, "orca-bots"),
    FAKE_CAPTURE_DIR: capture, FAKE_DISPATCH: DISPATCH, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  return { root, home, capture, project, instructions, env };
}

/** The command a member's instructions name, filled in for its part, as argv for `nrv`. */
function memberCommand(instructions: string, fill: Record<string, string>): string[] {
  const line = instructions.split("\n").map((l) => l.trim()).find((l) => l.startsWith("`nrv dispatch --squad="));
  expect(line, "the member is told the command").toBeTruthy();
  let cmd = line!.slice(1, line!.lastIndexOf("`"));
  for (const [k, v] of Object.entries(fill)) cmd = cmd.split(k).join(v);
  const argv = [...cmd.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  expect(argv.slice(0, 2)).toEqual(["nrv", "dispatch"]);
  return argv.slice(2);
}

function auditFiles(dir: string): string[] {
  const found: string[] = [];
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(current, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(current, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.name === "audit.jsonl" && (full.includes(path.join("logs", "harness")) || full.includes(".harness-logs"))) found.push(full);
    }
  };
  walk(dir);
  return found.sort();
}
const eventsOf = (file: string) => fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((l) => parseAuditLine(l) as Record<string, any>);
const pidOf = (stdout: string) => /Project ID:\s+(\S+)/.exec(stdout.replace(/\x1b\[[0-9;]*m/g, ""))?.[1] ?? "";
const calls = (capture: string) => fs.readFileSync(path.join(capture, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));

function run(fx: ReturnType<typeof fixture>, args: string[], outputs: string) {
  for (const f of ["calls.log", "nested.json"]) fs.rmSync(path.join(fx.capture, f), { force: true });
  const r = spawnSync(process.execPath, [DISPATCH, ...args], { cwd: fx.project, encoding: "utf8", env: { ...fx.env, FAKE_CLAUDE_OUTPUTS_ROOT: outputs } });
  return { ...r, pid: pidOf(r.stdout) };
}

describe("a team member hands a squad's capability to the engine", () => {
  test("the chain of a direct dispatch: program check, correction, seal, one trace; no recursion; the same cost", () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "finance", "ledger");
    const args = memberCommand(fx.instructions, {
      "<squad>:<capability id>": "ledger:finance.close.execute",
      "<the part, in the request's words>": "Close October's books and state the total.",
      "<the project folder's name>": "20261128-close",
      "<project folder>/<your area>/<squad>": outputs,
    });
    expect(args).toContain("--exec");
    expect(args[0]).toBe("--squad=ledger:finance.close.execute");

    const member = run(fx, args, outputs);
    expect(member.status, member.stdout + member.stderr).toBe(0);
    expect(member.pid).toBeTruthy();
    const memberCalls = calls(fx.capture);

    // 1. The squad's program check ran, failed on 90, the worker corrected, the files are sealed. A part is not judged alone.
    const status = JSON.parse(fs.readFileSync(path.join(outputs, "_STATUS.json"), "utf8"));
    expect(status).toMatchObject({ state: "delivered", gate: "skipped", part_of: "20261128-close" });
    expect(status.checks).toEqual([{ id: "totals_match", state: "pass", blocking: true }]);
    expect(status.sealed).toBe(true);
    expect(fs.readFileSync(path.join(outputs, "total.txt"), "utf8")).toBe("100");
    expect(JSON.parse(fs.readFileSync(path.join(outputs, "_SEAL.json"), "utf8")).trace).toBe(member.pid);
    expect(memberCalls.length).toBe(2);

    // 2. One trace, one log, the whole chain in it.
    const logs = auditFiles(fx.root).filter((f) => eventsOf(f).some((e) => e.trace_id === member.pid));
    expect(logs.length).toBe(1);
    const chain = eventsOf(logs[0]).filter((e) => e.trace_id === member.pid).map((e) => e.event);
    for (const name of ["dispatch_squad", "x_program_checks", "x_part_ready", "x_delivery_sealed", "delivered"]) expect(chain, name).toContain(name);
    const traces = new Set(eventsOf(logs[0]).filter((e) => e.event === "dispatch_squad").map((e) => e.trace_id));
    expect([...traces]).toEqual([member.pid]);

    // 3. The squad's worker is a squad: it dispatches nothing, before anything is written.
    expect(memberCalls[0]).toMatchObject({ depth: "1", role: "squad" });
    const nested = JSON.parse(fs.readFileSync(path.join(fx.capture, "nested.json"), "utf8"));
    expect(nested.status).toBe(4);
    expect(nested.stderr).toContain("a squad executes, it never dispatches");

    // 4. The same work dispatched straight from the operator: the same calls, cost and verdict.
    const directOut = path.join(fx.root, "direct");
    const direct = run(fx, [args[0], args[1], "--exec", "--outputs-root", directOut], directOut);
    expect(direct.status, direct.stdout + direct.stderr).toBe(0);
    const directCalls = calls(fx.capture);
    expect(memberCalls.length).toBe(directCalls.length);
    const cost = (pid: string) => eventsOf(auditFiles(fx.root).find((f) => eventsOf(f).some((e) => e.trace_id === pid))!)
      .filter((e) => e.trace_id === pid && typeof e.cost_usd === "number").reduce((s, e) => s + e.cost_usd, 0);
    expect(cost(member.pid)).toBeGreaterThan(0);
    expect(cost(member.pid)).toBe(cost(direct.pid));
    expect(JSON.parse(fs.readFileSync(path.join(directOut, "_STATUS.json"), "utf8")).checks).toEqual(status.checks);
  }, 180000);
});

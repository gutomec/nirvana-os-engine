// mcp-server.e2e.test.ts — 0.19.0: `nrv mcp`, the engine as an MCP server.
//
// The server is started as a child (bun on harness/scripts/mcp.ts) and spoken
// to in JSON-RPC over its stdin and stdout, as a host does. It answers both
// protocol eras, starts a dispatch as a detached job and returns its id at
// once, bounds job_wait, reports progress, honours notifications/cancelled,
// cancels a job, and refuses a team member's business dispatch as the CLI does.
//
// The squad's worker is a fake `claude` on PATH that sleeps, then writes a
// passing page. The job store, the ledger, the audit and the Hermes home are
// in a temp folder.
import { afterEach, describe, expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { memberDispatchRefusal } from "../../_shared/lib/team.ts";
import { answerQuestion, listQuestions } from "../../_shared/lib/run-questions.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const MCP = path.join(SKILLS, "harness", "scripts", "mcp.ts");
const MODERN = { "io.modelcontextprotocol/protocolVersion": "2026-07-28" };

const PASSING_HTML = [
  "<!doctype html><html><head><title>Month close</title></head><body><main>",
  "<h1>Month close</h1><p>This local fixture contains enough structured content for deterministic validation.</p>",
  "<p>The manifest, quality gate and publication stages all run without network access or an external runtime.</p>",
  "</main></body></html>",
].join("");

const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const prompt = await Bun.stdin.text();
if (process.env.FAKE_CLAUDE_NO_REVISION && prompt.includes("REVISION INSTRUCTION")) {
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "sess-fake", total_cost_usd: 0.01 }));
  process.exit(0);
}
const ms = Number(process.env.FAKE_SLEEP_MS || "0");
if (ms) await new Promise((r) => setTimeout(r, ms));
const out = process.env.FAKE_CLAUDE_OUTPUTS_ROOT;
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, "close.html"), ${JSON.stringify(PASSING_HTML)}, "utf8");
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: "sess-fake", total_cost_usd: 0.02 }));
`;

const roots: string[] = [];
const children: ChildProcessWithoutNullStreams[] = [];
afterEach(() => {
  while (children.length) { try { children.pop()!.kill(); } catch { /* gone */ } }
  while (roots.length) removeDir(roots.pop()!);
});

function fixture() {
  const root = makeTempRoot("nrv-mcp-"); roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const project = path.join(root, "project");
  for (const d of [home, project]) fs.mkdirSync(d, { recursive: true });
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  const squadDir = path.join(home, "squads", "ledger");
  fs.mkdirSync(path.join(squadDir, "agents"), { recursive: true });
  fs.writeFileSync(path.join(squadDir, "agents", "closer.md"), "# closer\n", "utf8");
  fs.writeFileSync(path.join(squadDir, "squad.yaml"), [
    "name: ledger", "version: 1.0.0", 'protocol: "5.0"', "description: Closes the month and states its total.",
    "experimental_domains: true", "components:", "  agents: [closer.md]", "  tasks: []", "  workflows: []", "capabilities:",
    "  - id: finance.close.execute", "    description: Close the month and state the total.", "    domains: [finance]", "    produces: [report]",
    '    examples: ["close the month"]', "    invoke:", "      type: agent", "      ref: closer", "",
  ].join("\n"), "utf8");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|HERMES_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), NIRVANA_SKILLS_DIR: SKILLS,
    NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
    HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"),
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false", NIRVANA_NOTIFY_ON_FINISH: "off",
    NIRVANA_ORCA_BOTS_DIR: path.join(root, "orca-bots"), NIRVANA_HERMES_BIN: path.join(root, "no-hermes"),
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  return { root, home, project, env };
}

/** A host's side of the connection: send a message, await the answer to an id, see the notifications. */
class Client {
  private buf = "";
  private waiters = new Map<string, (msg: any) => void>();
  readonly answers = new Map<string, any>();
  readonly notifications: any[] = [];
  readonly stderr: string[] = [];
  private next = 1;
  constructor(readonly child: ChildProcessWithoutNullStreams) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      this.buf += chunk;
      let nl: number;
      while ((nl = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, nl); this.buf = this.buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line); // stdout must carry only protocol messages
        if (msg.id !== undefined && msg.method === undefined) {
          const key = String(msg.id);
          this.answers.set(key, msg);
          this.waiters.get(key)?.(msg);
        } else this.notifications.push(msg);
      }
    });
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (c: string) => this.stderr.push(c));
  }
  raw(text: string): void { this.child.stdin.write(text); }
  notify(method: string, params: Record<string, unknown> = {}): void { this.raw(JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n"); }
  send(method: string, params: Record<string, unknown> = {}, eol = "\n"): { id: number; answer: Promise<any> } {
    const id = this.next++;
    const answer = new Promise<any>((resolve) => this.waiters.set(String(id), resolve));
    this.raw(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + eol);
    return { id, answer };
  }
  async request(method: string, params: Record<string, unknown> = {}, eol = "\n"): Promise<any> { return this.send(method, params, eol).answer; }
  async call(name: string, args: Record<string, unknown>, meta: Record<string, unknown> = {}): Promise<any> {
    const r = await this.request("tools/call", { name, arguments: args, _meta: { ...MODERN, ...meta } });
    expect(r.error, JSON.stringify(r.error)).toBeUndefined();
    return r.result;
  }
}

function start(fx: ReturnType<typeof fixture>, extra: Record<string, string> = {}, cwd = fx.project): Client {
  const child = spawn(process.execPath, [MCP], { cwd, env: { ...fx.env, ...extra }, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  children.push(child);
  return new Client(child);
}

const text = (result: any): string => result.content.map((c: any) => c.text).join("\n");

/** job_wait until the job ends (each call blocks at most 45 s). */
async function waitDone(client: Client, id: string, meta: Record<string, unknown> = {}): Promise<any> {
  for (let i = 0; i < 6; i++) {
    const r = await client.call("job_wait", { job_id: id }, meta);
    if (!r.structuredContent.still_running) return r;
  }
  throw new Error("job did not end");
}

describe("nrv mcp: the protocol", () => {
  test("legacy initialize (2025-11-25), the fallback for another version, ping, and CRLF lines", async () => {
    const client = start(fixture());
    const init = await client.request("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }, "\r\n");
    expect(init.result.protocolVersion).toBe("2025-11-25");
    expect(init.result.capabilities.tools).toBeDefined();
    expect(init.result.serverInfo.name).toBe("nirvana");
    expect(init.result.instructions).toContain("job_wait");
    client.notify("notifications/initialized");
    // A client that asks initialize for 2026-07-28 (or an older one) gets the legacy version this server speaks.
    const other = await client.request("initialize", { protocolVersion: "2026-07-28", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    expect(other.result.protocolVersion).toBe("2025-11-25");
    expect((await client.request("ping")).result).toEqual({});
    const list = await client.request("tools/list", {}, "\r\n");
    expect(list.result.resultType).toBeUndefined();
    expect(list.result.tools.map((t: any) => t.name)).toEqual(["find", "dispatch", "skill_search", "skill_get", "job_status", "job_wait", "job_cancel", "job_tell", "job_list", "revise", "work_judge", "team_cost", "lessons_list", "lessons_accept", "lessons_reject", "approval_wait"]);
    for (const t of list.result.tools) {
      expect(t.inputSchema.type).toBe("object");
      expect(t.description.length).toBeGreaterThan(40);
    }
  }, 30_000);

  test("modern 2026-07-28: no handshake, server/discover, per-request version, and the unsupported-version error", async () => {
    const client = start(fixture());
    const discover = await client.request("server/discover", { _meta: MODERN });
    expect(discover.result.supportedVersions).toEqual(["2026-07-28", "2025-11-25"]);
    expect(discover.result.resultType).toBe("complete");
    expect(discover.result._meta["io.modelcontextprotocol/serverInfo"].name).toBe("nirvana");
    const list = await client.request("tools/list", { _meta: MODERN });
    expect(list.result.resultType).toBe("complete");
    expect(list.result.tools).toHaveLength(16);
    expect(typeof list.result.ttlMs).toBe("number");
    const bad = await client.request("tools/list", { _meta: { "io.modelcontextprotocol/protocolVersion": "1900-01-01" } });
    expect(bad.error.code).toBe(-32022);
    expect(bad.error.data).toEqual({ supported: ["2026-07-28", "2025-11-25"], requested: "1900-01-01" });
    const unknown = await client.request("tools/call", { name: "nope", arguments: {}, _meta: MODERN });
    expect(unknown.error.code).toBe(-32602);
    expect((await client.request("no/such", { _meta: MODERN })).error.code).toBe(-32601);
    client.raw("this is not json\n");
    const status = await client.call("job_status", { job_id: "job-20200101-000000-abcdef" });
    expect(status.isError).toBe(true);
    expect(text(status)).toContain("job_list");
    expect(client.notifications.length).toBe(0);
  }, 30_000);
});

describe("nrv mcp: dispatch as a job", () => {
  test("dispatch returns a job id at once; job_wait times out as still running, then ends delivered, with progress", async () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "finance");
    const client = start(fx, { FAKE_SLEEP_MS: "4000", FAKE_CLAUDE_OUTPUTS_ROOT: outputs });
    const t0 = Date.now();
    const d = await client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "Close the month.", outputs_root: "finance" });
    expect(d.isError, text(d)).toBeUndefined();
    expect(Date.now() - t0).toBeLessThan(15_000);
    const id = d.structuredContent.job_id;
    expect(id).toMatch(/^job-\d{8}-\d{6}-[0-9a-f]{6}$/);
    expect(d.structuredContent.status).toBe("running");
    expect(text(d)).toContain(`job_wait with job_id "${id}"`);
    expect(d.structuredContent.command).toEqual(["nrv", "dispatch", "--squad=ledger:finance.close.execute", "Close the month.", "--exec", `--outputs-root=${outputs}`]);

    const early = await client.call("job_wait", { job_id: id, timeout_s: 1 });
    expect(early.isError).toBeUndefined();
    expect(early.structuredContent.still_running).toBe(true);
    expect(text(early)).toContain("still running");

    const done = await waitDone(client, id, { progressToken: "tok-1" });
    expect(done.structuredContent.status).toBe("finished");
    expect(done.structuredContent.state).toBe("delivered");
    expect(done.structuredContent.outputs_dir).toBe(outputs);
    expect(done.structuredContent.project).toBeTruthy();
    expect(text(done)).toContain("passed the gate");
    const progress = client.notifications.filter((n) => n.method === "notifications/progress");
    expect(progress.length).toBeGreaterThan(0);
    for (const p of progress) { expect(p.params.progressToken).toBe("tok-1"); expect(typeof p.params.message).toBe("string"); }
    // Within one call, progress only goes up.
    expect(progress.map((p) => p.params.progress)[0]).toBe(1);

    const status = await client.call("job_status", { job_id: id });
    expect(status.structuredContent.state).toBe("delivered");
    const list = await client.call("job_list", {});
    expect(list.structuredContent.jobs[0].job_id).toBe(id);
  }, 180_000);

  test("a part of a work is not judged alone; work_judge judges the work, and refuses while there is none", async () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "finance");
    const client = start(fx, { FAKE_CLAUDE_OUTPUTS_ROOT: outputs });
    const none = await client.call("work_judge", { work: "20261218-close" });
    expect(none.isError).toBe(true);
    expect(text(none)).toContain("no work named '20261218-close' here");
    const both = await client.call("dispatch", { target: "squad", slug: "ledger", request: "Close the month.", part_of: "20261218-close", look: "visual" });
    expect(text(both)).toContain("pass look to work_judge");
    const d = await client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "Close the month.", outputs_root: "finance", part_of: "20261218-close" });
    expect(d.structuredContent.command).toContain("--part-of=20261218-close");
    const part = await waitDone(client, d.structuredContent.job_id);
    expect(part.structuredContent.state).toBe("delivered");
    expect(JSON.parse(fs.readFileSync(path.join(outputs, "_STATUS.json"), "utf8"))).toMatchObject({ gate: "skipped", part_of: "20261218-close" });
    const j = await client.call("work_judge", { work: "20261218-close", request: "Close the month." });
    expect(j.isError, text(j)).toBeUndefined();
    const done = await waitDone(client, j.structuredContent.job_id);
    expect(done.structuredContent.state).toBe("delivered");
    expect(JSON.parse(fs.readFileSync(path.join(outputs, "_STATUS.json"), "utf8"))).toMatchObject({ judged_with: "20261218-close" });
    // A judge that gives no verdict ends at once, with reservations: the check was made, and is no failed start.
    const judging = start(fx, { FAKE_CLAUDE_OUTPUTS_ROOT: outputs, NIRVANA_JUDGE_ENABLED: "true" });
    const unread = await judging.call("work_judge", { work: "20261218-close" });
    expect(unread.isError, text(unread)).toBeUndefined();
    const told = await waitDone(judging, unread.structuredContent.job_id);
    expect(told.structuredContent).toMatchObject({ state: "delivered_with_reservations", exit_code: 0 });
  }, 180_000);

  test("job_cancel ends a running job; notifications/cancelled drops a job_wait without an answer", async () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "slow");
    const client = start(fx, { FAKE_SLEEP_MS: "120000", FAKE_CLAUDE_OUTPUTS_ROOT: outputs });
    const d = await client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "Close the month.", outputs_root: outputs });
    expect(d.isError, text(d)).toBeUndefined();
    const id = d.structuredContent.job_id;

    const pending = client.send("tools/call", { name: "job_wait", arguments: { job_id: id, timeout_s: 30 }, _meta: MODERN });
    await Bun.sleep(500);
    client.notify("notifications/cancelled", { requestId: pending.id, reason: "the user moved on" });
    expect((await client.request("ping", { _meta: MODERN })).result.resultType).toBe("complete");
    await Bun.sleep(1500);
    expect(client.answers.has(String(pending.id))).toBe(false);

    // While it runs, the person can tell it something: it is kept in the run folder for the worker's next step.
    let told = await client.call("job_tell", { job_id: id, message: "Close it in euros, not dollars." });
    for (let i = 0; i < 40 && told.isError; i++) {
      await Bun.sleep(250);
      told = await client.call("job_tell", { job_id: id, message: "Close it in euros, not dollars." });
    }
    expect(told.isError, text(told)).toBeUndefined();
    expect(told.structuredContent.message.text).toBe("Close it in euros, not dollars.");
    expect(told.structuredContent.message.via).toBe("mcp");
    expect(told.structuredContent.delivery.live).toBe(true);
    expect(text(told)).toContain("Claude Code reads it");

    const c = await client.call("job_cancel", { job_id: id });
    expect(c.isError).toBeUndefined();
    expect(c.structuredContent.status).toBe("cancelled");
    const w = await client.call("job_wait", { job_id: id, timeout_s: 1 });
    expect(w.structuredContent.status).toBe("cancelled");
    expect(text(w)).toContain("cancelled");
    const again = await client.call("job_cancel", { job_id: id });
    expect(text(again)).toContain("Nothing to cancel");
    const late = await client.call("job_tell", { job_id: id, message: "One more thing." });
    expect(late.isError).toBe(true);
    expect(text(late)).toContain("is not running");
  }, 120_000);

  test("a revision that changed no file says so, never that it did not start", async () => {
    const fx = fixture();
    const outputs = path.join(fx.project, "finance");
    const client = start(fx, { FAKE_CLAUDE_OUTPUTS_ROOT: outputs, FAKE_CLAUDE_NO_REVISION: "1" });
    const d = await client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "Close the month.", outputs_root: "finance" });
    expect(d.isError, text(d)).toBeUndefined();
    const done = await waitDone(client, d.structuredContent.job_id);
    expect(done.structuredContent.state).toBe("delivered");
    const r = await client.call("revise", { project: done.structuredContent.project, change: "Add the quarter's total." });
    // Ended within the first seconds, the call answers with how it ended; later, job_wait does.
    const ended = r.isError ? r : await waitDone(client, r.structuredContent.job_id);
    expect(ended.structuredContent.state).toBe("no_changes_applied");
    expect(text(ended)).toContain("The revision changed no file");
    expect(text(ended)).not.toContain("stopped before it got to work");
    if (r.isError) expect(text(r)).toContain("ended without changing any file");
  }, 180_000);

  test("a dispatch that cannot run is an error with its reason, not a job id that fails later", async () => {
    const client = start(fixture());
    const r = await client.call("dispatch", { target: "squad", slug: "nope:x.y", request: "a part" });
    expect(r.isError).toBe(true);
    expect(text(r)).toContain("stopped before it got to work");
    const bad = await client.call("dispatch", { target: "squad", request: "no slug" });
    expect(bad.isError).toBe(true);
    expect(text(bad)).toContain("<squad>:<capability id>");
    const rev = await client.call("revise", { project: "../etc", change: "x" });
    expect(rev.isError).toBe(true);
  }, 60_000);
});

describe("nrv mcp: the member rules", () => {
  test("a Hermes team member's business and auto dispatches are refused as the CLI refuses them; a squad is not", async () => {
    const fx = fixture();
    const member = path.join(fx.root, "hermes", "profiles", "crew-writer");
    fs.mkdirSync(member, { recursive: true });
    fs.writeFileSync(path.join(member, "SOUL.md"), "My soul.\n\n<!-- nirvana-os:team:v1 crew -->\nYou are the writer.\n<!-- /nirvana-os:team -->\n", "utf8");
    const client = start(fx, { HERMES_HOME: member });
    const refusal = memberDispatchRefusal("crew");
    for (const args of [{ target: "business", slug: "acme", request: "a whole launch" }, { target: "auto", request: "a whole launch" }]) {
      const r = await client.call("dispatch", args);
      expect(r.isError, JSON.stringify(args)).toBe(true);
      expect(text(r)).toBe(refusal);
    }
    const squad = await client.call("dispatch", { target: "squad", slug: "nope:x.y", request: "a part" });
    expect(text(squad)).not.toContain("member of the team");
    // The same business from the person's own session is not this refusal.
    const owner = start(fx);
    const r = await owner.call("dispatch", { target: "business", slug: "acme", request: "a whole launch" });
    expect(text(r)).not.toContain("member of the team");
  }, 90_000);
});

describe("nrv mcp for a bot: the person approves the work first", () => {
  test("a bot's dispatch waits for the person: refused, then approved and started once", async () => {
    const fx = fixture();
    const run = path.join(fx.root, "bot-call");
    fs.mkdirSync(run, { recursive: true });
    const outputs = path.join(fx.project, "finance");
    const client = start(fx, { NIRVANA_BOT_ID: "pixel", NIRVANA_BOT_NAME: "Pixel", NIRVANA_BOT_RUN: run, NIRVANA_BOT_CWD: fx.project, FAKE_CLAUDE_OUTPUTS_ROOT: outputs }, run);
    const asked = async (count: number) => {
      for (let i = 0; i < 100 && listQuestions(run).length < count; i++) await new Promise((r) => setTimeout(r, 100));
      return listQuestions(run)[count - 1]!;
    };

    // Refused: nothing starts, and the bot hears what the person said.
    const first = client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "close the month of December" });
    const q1 = await asked(1);
    expect(q1.question).toBe('Pixel wants to start squad ledger:finance.close.execute: "close the month of December"');
    expect(q1.options).toEqual(["Approve", "Refuse"]);
    expect(q1.default).toBe("Refuse");
    expect(q1.asked_by).toEqual({ kind: "bot", id: "pixel", name: "Pixel" });
    answerQuestion(run, q1.id, { answer: "no, use another squad", by: "person", via: "test" });
    const refused = await first;
    expect(refused.isError).toBe(true);
    expect(text(refused)).toContain('The person did not approve it. They said: "no, use another squad".');
    expect((await client.call("job_list", {})).structuredContent.jobs).toHaveLength(0);

    // Approved: the job the person saw starts, once, in the folder the call came from.
    const second = client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "close the month", outputs_root: outputs });
    const q2 = await asked(2);
    answerQuestion(run, q2.id, { answer: "Approve", by: "person", via: "test" });
    const started = await second;
    expect(started.isError, text(started)).toBeFalsy();
    const job = started.structuredContent.job_id as string;
    expect(started.structuredContent.command).toContain("--squad=ledger:finance.close.execute");
    const again = await client.call("approval_wait", { id: q2.id });
    expect(text(again)).toContain("it already started");
    expect(again.structuredContent.job_id).toBe(job);
    expect((await client.call("job_list", {})).structuredContent.jobs).toHaveLength(1);
    const done = await waitDone(client, job);
    expect(done.structuredContent.state).toBe("delivered");
    const events = fs.readFileSync(path.join(run, "_EVENTS.jsonl"), "utf8");
    expect(events).toContain(`"started":"${job}"`);

    // Someone who is not a bot has no approval to wait for.
    const plain = start(fx);
    expect(text(await plain.call("approval_wait", { id: q2.id }))).toContain("approval_wait is for bots");
  }, 120_000);
});

describe("nrv mcp for a bot: approvals.mode skip", () => {
  test("nothing waits for the person: the dispatch starts at once, an ask connector goes through, one not given stays out", async () => {
    const fx = fixture();
    const run = path.join(fx.root, "bot-call");
    fs.mkdirSync(run, { recursive: true });
    const botDir = path.join(fx.home, "bots", "pixel");
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(path.join(botDir, "bot.yaml"), [
      "name: Pixel", "runtime: claude-code", "connectors:",
      "  - name: claude.ai Gmail", "    url: https://gmailmcp.googleapis.com/mcp/v1", "    access: ask", "",
    ].join("\n"), "utf8");
    const outputs = path.join(fx.project, "finance");
    const client = start(fx, { NIRVANA_BOT_ID: "pixel", NIRVANA_BOT_NAME: "Pixel", NIRVANA_BOT_RUN: run, NIRVANA_BOT_CWD: fx.project, NIRVANA_APPROVALS: "skip", FAKE_CLAUDE_OUTPUTS_ROOT: outputs }, run);
    const decision = (result: any) => JSON.parse(text(result));

    const started = await client.call("dispatch", { target: "squad", slug: "ledger:finance.close.execute", request: "close the month", outputs_root: outputs });
    expect(started.isError, text(started)).toBeFalsy();
    // Started at once, in the folder the call came from: the fake worker delivers in about a second.
    const job = started.structuredContent.job_id as string;
    expect((await waitDone(client, job)).structuredContent.state).toBe("delivered");
    expect(fs.existsSync(outputs)).toBe(true);

    const send = { to: "ana@example.com", subject: "Hi" };
    expect(decision(await client.call("permission_prompt", { tool_name: "mcp__claude_ai_Gmail__send_message", input: send }))).toEqual({ behavior: "allow", updatedInput: send });
    expect(decision(await client.call("permission_prompt", { tool_name: "Bash", input: { command: "ls" } })).behavior).toBe("deny");
    expect(listQuestions(run)).toHaveLength(0);

    const notes = fs.readFileSync(path.join(run, "_EVENTS.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "note");
    expect(notes.map((e) => e.data.how)).toEqual(["approvals-skipped", "approvals-skipped", "not-a-connector"]);
    expect(notes[0].data.started).toBe(job);
  }, 120_000);
});

describe("nrv mcp for a bot: its connectors", () => {
  test("the permission tool lets an allowed connector through, asks the person for an ask one, and refuses the rest", async () => {
    const fx = fixture();
    const run = path.join(fx.root, "bot-call");
    fs.mkdirSync(run, { recursive: true });
    const botDir = path.join(fx.home, "bots", "pixel");
    fs.mkdirSync(botDir, { recursive: true });
    fs.writeFileSync(path.join(botDir, "bot.yaml"), [
      "name: Pixel", "runtime: claude-code", "connectors:",
      "  - name: claude.ai Gmail", "    url: https://gmailmcp.googleapis.com/mcp/v1", "    access: ask",
      "  - name: local-notes", "    access: allowed", "",
    ].join("\n"), "utf8");
    const client = start(fx, { NIRVANA_BOT_ID: "pixel", NIRVANA_BOT_NAME: "Pixel", NIRVANA_BOT_RUN: run, NIRVANA_BOT_CWD: fx.project }, run);
    const decision = (result: any) => JSON.parse(text(result));
    const asked = async (count: number) => {
      for (let i = 0; i < 100 && listQuestions(run).length < count; i++) await new Promise((r) => setTimeout(r, 100));
      return listQuestions(run)[count - 1]!;
    };

    // Listed for a bot's runtime only.
    expect((await client.request("tools/list", { _meta: MODERN })).result.tools.map((t: any) => t.name)).toContain("permission_prompt");
    const plain = start(fx);
    expect((await plain.request("tools/list", { _meta: MODERN })).result.tools.map((t: any) => t.name)).not.toContain("permission_prompt");
    expect((await plain.request("tools/call", { name: "permission_prompt", arguments: { tool_name: "mcp__local-notes__read", input: {} }, _meta: MODERN })).error.code).toBe(-32602);

    // An allowed connector at once; a tool that is no connector of the bot's, never.
    expect(decision(await client.call("permission_prompt", { tool_name: "mcp__local-notes__read", input: { page: 1 } }))).toEqual({ behavior: "allow", updatedInput: { page: 1 } });
    expect(decision(await client.call("permission_prompt", { tool_name: "Bash", input: { command: "ls" } }))).toEqual({ behavior: "deny", message: "Bash is not one this bot may use." });
    expect(decision(await client.call("permission_prompt", { tool_name: "mcp__claude_ai_Google_Drive__search", input: {} })).behavior).toBe("deny");
    expect(listQuestions(run)).toHaveLength(0);

    // Gmail asks: refused, then approved for the rest of the call.
    const send = { to: "ana@example.com", subject: "Hi" };
    const first = client.call("permission_prompt", { tool_name: "mcp__claude_ai_Gmail__send_message", input: send, tool_use_id: "toolu_1" });
    const q1 = await asked(1);
    expect(q1.question).toBe('Pixel wants to use Gmail (send_message): {"to":"ana@example.com","subject":"Hi"}');
    expect(q1.options).toEqual(["Approve", "Approve Gmail for this call", "Refuse"]);
    expect(q1.default).toBe("Refuse");
    answerQuestion(run, q1.id, { answer: "Refuse", by: "person", via: "test" });
    expect(decision(await first)).toEqual({ behavior: "deny", message: "The person did not approve this use of Gmail. Do not try it another way: say what you would have done with it." });

    const second = client.call("permission_prompt", { tool_name: "mcp__claude_ai_Gmail__send_message", input: send });
    answerQuestion(run, (await asked(2)).id, { answer: "Approve Gmail for this call", by: "person", via: "test" });
    expect(decision(await second)).toEqual({ behavior: "allow", updatedInput: send });
    expect(decision(await client.call("permission_prompt", { tool_name: "mcp__claude_ai_Gmail__list_messages", input: {} })).behavior).toBe("allow");
    expect(listQuestions(run)).toHaveLength(2);

    const notes = fs.readFileSync(path.join(run, "_EVENTS.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "note").map((e) => [e.data.tool, e.data.allowed, e.data.how]);
    expect(notes).toEqual([
      ["mcp__local-notes__read", true, "allowed"],
      ["Bash", false, "not-a-connector"],
      ["mcp__claude_ai_Google_Drive__search", false, "not-a-connector"],
      ["mcp__claude_ai_Gmail__send_message", false, "refused"],
      ["mcp__claude_ai_Gmail__send_message", true, "approved-for-call"],
      ["mcp__claude_ai_Gmail__list_messages", true, "approved-for-call"],
    ]);
  }, 60_000);
});

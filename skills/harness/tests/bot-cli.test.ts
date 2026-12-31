// bot-cli.test.ts — `nrv bot` as an agent runs it, on a machine where no
// OpenBot agent is open to local scripts and Hermes has no Bot: every answer
// says what to do next. Then with one Hermes Bot in the roster. Then the
// person's own bots: made, listed, asked (on a fake claude that shows what
// the bot was given), asked as a background job, given connectors, shown and
// changed, and removed.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fakeHomeEnv } from "./helpers/fake-home.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { approvalState, askApproval } from "../lib/bot-approval.ts";
import { removeDir } from "./helpers/temp-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const BOT = path.join(SKILLS, "harness", "scripts", "bot.ts");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-bot-cli-")));
const home = path.join(root, "home");
fs.mkdirSync(path.join(home, ".nirvana"), { recursive: true });
afterAll(() => removeDir(root));

const bin = path.join(root, "bin");
// A claude that writes what it was given next to it, makes a file in its folder and answers.
writeFakeCli(bin, "claude", String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const task = await Bun.stdin.text();
const args = Bun.argv.slice(2);
const at = (flag) => args[args.indexOf(flag) + 1];
// The connectors it offers: its list, then the first line of a run, which says who is signed in.
if (args[0] === "mcp" && args[1] === "list") {
  console.log("Checking MCP server health…\n\nclaude.ai Gmail: https://gmailmcp.googleapis.com/mcp/v1 - ✔ Connected\nlocal-notes: notes-mcp --stdio - ✔ Connected");
  process.exit(0);
}
if (args.includes("stream-json")) {
  console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [{ name: "claude.ai Gmail", status: "needs-auth" }, { name: "local-notes", status: "connected" }] }));
  await new Promise((r) => setTimeout(r, 30_000));
  process.exit(0);
}
const mcp = args.includes("--mcp-config") ? JSON.parse(fs.readFileSync(at("--mcp-config"), "utf8")) : null;
const settings = args.includes("--settings") && fs.existsSync(at("--settings")) ? JSON.parse(fs.readFileSync(at("--settings"), "utf8")) : null;
const prompt = args.includes("--append-system-prompt-file") ? fs.readFileSync(at("--append-system-prompt-file"), "utf8") : at("--append-system-prompt");
fs.writeFileSync(path.join(process.env.FAKE_LOG_DIR, "call-" + Date.now() + ".json"), JSON.stringify({ args, task, cwd: process.cwd(), mcp, settings, prompt, workspace: process.env.NIRVANA_RUN_WORKSPACE }));
// A session Claude Code no longer has: refused before any turn, with these words and nothing on stdout.
if (process.env.FAKE_SESSION_GONE && args.includes("--resume")) { console.error("No conversation found with session ID: " + at("--resume")); process.exit(1); }
fs.writeFileSync(path.join(process.cwd(), "poster.txt"), "a poster for: " + task);
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "Made poster.txt.", session_id: args.includes("--resume") ? at("--resume") : at("--session-id"), total_cost_usd: 0.01 }));
`);
const logs = path.join(root, "claude-calls");
fs.mkdirSync(logs, { recursive: true });
const calls = () => fs.readdirSync(logs).sort().map((f) => JSON.parse(fs.readFileSync(path.join(logs, f), "utf8")));

function run(args: string[], extra: Record<string, string> = {}): { code: number; out: string; err: string } {
  const env = fakeHomeEnv(home, {
    NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_SCOPE_QUIET: "1",
    NIRVANA_OPENBOT_DIR: path.join(root, "OpenBot"), NIRVANA_OPENBOT_DB: path.join(root, "openbot.db"),
    NIRVANA_OPENBOT_AUTOMATION_DIR: path.join(root, "automation"),
    NIRVANA_HERMES_HOME: path.join(root, "hermes"), NIRVANA_HERMES_BIN: path.join(root, "no-hermes"),
    NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"), PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_LOG_DIR: logs,
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_NOTIFY_ON_FINISH: "off", ...extra,
  }) as Record<string, string>;
  const r = spawnSync(process.execPath, [BOT, ...args], { cwd: root, env, encoding: "utf8" });
  return { code: r.status ?? -1, out: r.stdout ?? "", err: r.stderr ?? "" };
}

describe("nrv bot with nobody to call", () => {
  test("list says nobody can be called and how the person opens an agent", () => {
    const r = run(["list"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("No bot of yours, no OpenBot agent and no Hermes Bot can be called");
    expect(r.out).toContain('nrv bot create "<name>"');
    expect(r.out).toContain("Local scripts");
    expect(JSON.parse(run(["list", "--json"]).out)).toEqual({ ok: true, nirvana: { dir: path.join(home, "bots"), bots: [] }, reachable: false, agents: [], hermes: { installed: false, bots: [] } });
  }, spawnBudgetMs(2));

  test("ask fails with the same pointer, and bad arguments name the usage", () => {
    const r = run(["ask", "Image Studio", "a hero image"]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("Local scripts");
    expect(run(["ask", "Image Studio"]).code).toBe(4);
    expect(run(["ask", "x", "y", "--timeout", "soon"]).code).toBe(4);
    expect(run(["status", "nope"]).code).toBe(1);
    expect(run(["list", "--host", "elsewhere"]).code).toBe(4);
  }, spawnBudgetMs(5));

  test("a Hermes Bot in the roster is listed, and a call without the hermes command says so", () => {
    const dir = path.join(root, "hermes", "profiles", "artist");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "profile.yaml"), 'description: Makes images\nui_meta:\n  hermes-bots:\n    title: "Image Studio"\n');
    const list = run(["list"]);
    expect(list.code).toBe(0);
    expect(list.out).toContain('"Image Studio" (artist): Makes images');
    expect(list.out).toContain("the hermes command is not on PATH");
    const ask = run(["ask", "Image Studio", "a hero image", "--out", path.join(root, "out")]);
    expect(ask.code).toBe(1);
    expect(ask.err).toContain("the hermes command is not installed");
  }, spawnBudgetMs(2));
});

describe("nrv bot: the person's own bots", () => {
  test("create, list, and refuse what cannot be a bot", () => {
    const made = run(["create", "Café Poster Studio", "--runtime", "claude-code", "--description", "Makes posters for launches."]);
    expect(made.code, made.err).toBe(0);
    expect(made.out).toContain("Made Café Poster Studio (cafe-poster-studio), on claude-code");
    const dir = path.join(home, "bots", "cafe-poster-studio");
    expect(fs.readFileSync(path.join(dir, "SOUL.md"), "utf8")).toContain("Makes posters for launches.");
    // From the environment, as the app sends a person's words.
    const spec = run(["create", "--json"], { NIRVANA_BOT_SPEC: JSON.stringify({ name: "Reviewer", description: "Reviews copy.", runtime: "codex", model: "gpt-5.5" }) });
    expect(JSON.parse(spec.out).bot).toMatchObject({ id: "reviewer", name: "Reviewer", runtime: "codex", model: "gpt-5.5" });
    expect(run(["create", "Reviewer", "--runtime", "codex"]).err).toContain('There is already a bot "reviewer"');
    expect(run(["create", "Nobody", "--runtime", "gemini"]).code).toBe(4);
    expect(run(["create", "Nobody"]).code).toBe(4);
    const list = run(["list"]);
    expect(list.out).toContain("Your bots (2):");
    expect(list.out).toContain('"Café Poster Studio" (cafe-poster-studio, claude-code): Makes posters for launches.');
    expect(list.out).toContain('"Reviewer" (reviewer, codex gpt-5.5): Reviews copy.');
    expect(JSON.parse(run(["list", "--json", "--host", "nirvana"]).out).nirvana.bots.map((b: any) => b.id)).toEqual(["cafe-poster-studio", "reviewer"]);
  }, spawnBudgetMs(8));

  test("ask runs the bot on its runtime with its instructions and the nirvana server, and no shell", () => {
    const r = run(["ask", "Café Poster Studio", "a launch poster", "--out", path.join(root, "posters"), "--json"]);
    expect(r.code, r.err).toBe(0);
    const result = JSON.parse(r.out);
    expect(result).toMatchObject({ ok: true, host: "nirvana", bot: { id: "cafe-poster-studio" }, state: "done", answer: "Made poster.txt.", files: ["poster.txt"] });
    expect(fs.readFileSync(path.join(root, "posters", "poster.txt"), "utf8")).toBe("a poster for: a launch poster");
    const call = calls().at(-1);
    expect(call.cwd).toBe(fs.realpathSync(result.folder));
    expect(call.workspace).toBe(result.folder);
    expect(call.prompt).toContain("You are Café Poster Studio, one of the person's bots in Nirvana.");
    expect(call.prompt).toContain("## Working as a Nirvana bot");
    expect(call.args).toContain("--strict-mcp-config");
    expect(call.args[call.args.indexOf("--allowedTools") + 1].split(" ")).toEqual(["Write", "Edit", "Read", "Glob", "Grep", "WebSearch", "WebFetch", "mcp__nirvana"]);
    expect(call.args).not.toContain("--dangerously-skip-permissions");
    expect(call.mcp.mcpServers.nirvana.args.at(-1)).toEndWith(path.join("harness", "scripts", "mcp.ts"));
    expect(call.mcp.mcpServers.nirvana.env).toMatchObject({ NIRVANA_BOT_ID: "cafe-poster-studio", NIRVANA_BOT_NAME: "Café Poster Studio", NIRVANA_BOT_RUN: result.folder, NIRVANA_BOT_CWD: root });
    // The next call continues the bot's session.
    run(["ask", "cafe-poster-studio", "another poster"]);
    expect(calls().at(-1).args).toContain("--resume");
  }, spawnBudgetMs(8));

  test("a session the runtime no longer has: the bot starts a new one and answers", () => {
    const before = calls().length;
    const r = run(["ask", "cafe-poster-studio", "a poster after a cleanup", "--json"], { FAKE_SESSION_GONE: "1" });
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out)).toMatchObject({ ok: true, state: "done", answer: "Made poster.txt." });
    const made = calls().slice(before);
    expect(made.map((c) => c.args.includes("--resume"))).toEqual([true, false]);
    // The new session is the one the next call continues.
    run(["ask", "cafe-poster-studio", "one more poster"]);
    const last = calls().at(-1).args;
    expect(last[last.indexOf("--resume") + 1]).toBe(made[1].args[made[1].args.indexOf("--session-id") + 1]);
  }, spawnBudgetMs(8));

  test("ask --detach is a job: its folder, its events and its answer", async () => {
    const r = run(["ask", "cafe-poster-studio", "--detach", "--json"], { NIRVANA_BOT_TASK: "a Christmas poster" });
    expect(r.code, r.err).toBe(0);
    const { job } = JSON.parse(r.out);
    expect(job).toMatch(/^job-\d{8}-\d{6}-[0-9a-f]{6}$/);
    const wait = spawnSync(process.execPath, [path.join(SKILLS, "harness", "scripts", "job.ts"), "wait", job, "--timeout", "60", "--json"], {
      cwd: root, encoding: "utf8", env: fakeHomeEnv(home, { NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_JOB_DB: path.join(root, "jobs.sqlite") }) as Record<string, string>,
    });
    const ended = JSON.parse(wait.stdout).job;
    expect(ended).toMatchObject({ status: "finished", state: "delivered" });
    const folder = path.join(home, ".nirvana", "state", "bot-calls", job);
    expect(ended.command).toEqual(["bot", "ask", "cafe-poster-studio", "a Christmas poster", "--json"]);
    expect(ended.run_dir).toBe(folder);
    expect(fs.readFileSync(path.join(folder, "_ANSWER.md"), "utf8")).toBe("Made poster.txt.\n");
    expect(fs.readFileSync(path.join(folder, "poster.txt"), "utf8")).toBe("a poster for: a Christmas poster");
    const events = fs.readFileSync(path.join(folder, "_EVENTS.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.map((e) => e.type)).toEqual(["run.started", "agent.started", "agent.finished", "run.finished"]);
    expect(events[0]).toMatchObject({ job, actor: { kind: "bot", id: "cafe-poster-studio", name: "Café Poster Studio" }, data: { task: "a Christmas poster" } });
    expect(events[3].data).toMatchObject({ state: "done", answer: "Made poster.txt." });
  }, spawnBudgetMs(10));

  test("an approval nobody answers is a refusal", () => {
    const call = path.join(root, "silent-call");
    fs.mkdirSync(call, { recursive: true });
    const caller = { id: "reviewer", name: "Reviewer", run: call, job: null, cwd: root };
    const asked = new Date("2026-12-03T12:00:00Z");
    const id = askApproval(caller, { kind: "dispatch", script: "dispatch.ts", args: ["acme"], label: "business acme", cwd: root, request: "a launch page" }, asked)!;
    expect(approvalState(caller, id, new Date(asked.getTime() + 60_000)).state).toBe("waiting");
    expect(approvalState(caller, id, new Date(asked.getTime() + 5 * 60_000))).toEqual({ state: "refused", answer: "Refuse", by: "default" });
  });

  test("connectors: the runtime's offer, given to a bot, and a turn that loads only them", () => {
    const offered = run(["connectors", "cafe-poster-studio", "--json"]);
    expect(offered.code, offered.err).toBe(0);
    expect(JSON.parse(offered.out)).toEqual({
      ok: true, bot: { id: "cafe-poster-studio", name: "Café Poster Studio", runtime: "claude-code" }, connectors: [],
      available: [
        { name: "claude.ai Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", status: "needs-auth", source: "claude.ai" },
        { name: "local-notes", url: null, status: "connected", source: "local" },
      ],
    });
    expect(run(["connectors", "cafe-poster-studio"]).out).toContain('"claude.ai Gmail": needs-auth (sign in to it in Claude Code: /mcp)');

    const given = [{ name: "claude.ai Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", access: "ask" }, { name: "local-notes", access: "allowed" }];
    const set = run(["connectors", "cafe-poster-studio", "--set", "--json"], { NIRVANA_BOT_CONNECTORS: JSON.stringify(given) });
    expect(set.code, set.err).toBe(0);
    expect(JSON.parse(set.out).connectors).toEqual(given);
    expect(fs.readFileSync(path.join(home, "bots", "cafe-poster-studio", "bot.yaml"), "utf8")).toContain("access: ask");
    expect(run(["connectors", "cafe-poster-studio", "--set"], { NIRVANA_BOT_CONNECTORS: JSON.stringify([{ name: "x", url: "http://example.com", access: "ask" }]) }).err).toContain("an https URL");
    expect(run(["connectors", "reviewer", "--set"], { NIRVANA_BOT_CONNECTORS: JSON.stringify(given) }).err).toContain("Reviewer runs on codex, and connectors work on claude-code bots for now.");
    expect(run(["connectors", "reviewer", "--json"]).out).toContain("A bot on codex has no connectors yet");

    // The turn: no strict flag; the settings keep the nirvana server and the two connectors, and Gmail asks.
    const r = run(["ask", "cafe-poster-studio", "leia meus e-mails", "--json"]);
    expect(r.code, r.err).toBe(0);
    const call = calls().at(-1);
    expect(call.args).not.toContain("--strict-mcp-config");
    expect(call.settings).toEqual({
      allowedMcpServers: [{ serverCommand: [call.mcp.mcpServers.nirvana.command, ...call.mcp.mcpServers.nirvana.args] }, { serverUrl: "https://gmailmcp.googleapis.com/mcp/v1" }, { serverName: "local-notes" }],
      permissions: { ask: ["mcp__claude_ai_Gmail"] },
    });
    expect(call.args[call.args.indexOf("--permission-prompt-tool") + 1]).toBe("mcp__nirvana__permission_prompt");
    expect(call.args[call.args.indexOf("--allowedTools") + 1].split(" ")).toEqual(["Write", "Edit", "Read", "Glob", "Grep", "WebSearch", "WebFetch", "mcp__nirvana", "ToolSearch", "mcp__local-notes"]);
    expect(call.prompt).toContain("You may also use these connectors of the person's: Gmail (the person approves each use), local-notes.");

    // Taken away: the next turn is closed again.
    expect(JSON.parse(run(["connectors", "cafe-poster-studio", "--set", "--json"], { NIRVANA_BOT_CONNECTORS: "[]" }).out).connectors).toEqual([]);
    expect(fs.readFileSync(path.join(home, "bots", "cafe-poster-studio", "bot.yaml"), "utf8")).not.toContain("connectors");
    run(["ask", "cafe-poster-studio", "another"]);
    const closed = calls().at(-1);
    expect(closed.args).toContain("--strict-mcp-config");
    expect(closed.args).not.toContain("--permission-prompt-tool");
    expect(closed.settings).toBeNull();
  }, spawnBudgetMs(12));

  test("show and edit: a new name and role rewrite instructions Nirvana wrote, keep the person's own, and a runtime without connectors is refused", () => {
    const soulOf = () => fs.readFileSync(path.join(home, "bots", "reviewer", "SOUL.md"), "utf8");
    const shown = JSON.parse(run(["show", "reviewer", "--json"]).out);
    expect(shown.bot).toMatchObject({ id: "reviewer", name: "Reviewer", runtime: "codex", model: "gpt-5.5" });
    expect(shown.soul).toContain("You are Reviewer");
    expect(shown.soul_written).toBe(true);

    // Name and role from the environment, as the app sends them; the id stays; the instructions follow.
    const renamed = run(["edit", "reviewer", "--json"], { NIRVANA_BOT_CHANGES: JSON.stringify({ name: "Copy Reviewer", description: "Reviews the launch copy." }) });
    expect(renamed.code, renamed.err).toBe(0);
    expect(JSON.parse(renamed.out).bot).toMatchObject({ id: "reviewer", name: "Copy Reviewer", description: "Reviews the launch copy.", runtime: "codex", model: "gpt-5.5" });
    expect(soulOf()).toContain("You are Copy Reviewer");
    expect(soulOf()).toContain("Reviews the launch copy.");

    // Instructions of the person's own stay when the role changes, and come back on request.
    const own = "# Reviewer\n\nReview strictly and answer in plain words.";
    expect(run(["edit", "reviewer"], { NIRVANA_BOT_CHANGES: JSON.stringify({ soul: own }) }).code).toBe(0);
    expect(soulOf()).toBe(`${own}\n`);
    expect(run(["edit", "reviewer", "--description", "Reviews emails."]).code).toBe(0);
    expect(soulOf()).toBe(`${own}\n`);
    expect(JSON.parse(run(["show", "reviewer", "--json"]).out).soul_written).toBe(false);
    expect(run(["show", "reviewer"]).out).toContain("as you wrote them");
    expect(run(["edit", "reviewer", "--default-instructions"]).code).toBe(0);
    expect(soulOf()).toContain("Reviews emails.");

    // Runtime and model: to claude-code on its default model, by flags.
    const moved = run(["edit", "reviewer", "--runtime", "claude-code", "--no-model"]);
    expect(moved.code, moved.err).toBe(0);
    expect(moved.out).toContain("Copy Reviewer (reviewer) is on claude-code.");
    const yaml = fs.readFileSync(path.join(home, "bots", "reviewer", "bot.yaml"), "utf8");
    expect(yaml).not.toContain("model:");
    expect(yaml).toContain("created_at:");
    expect(yaml).toContain("updated_at:");

    // With connectors it stays on claude-code; what cannot be a bot is refused and nothing changes.
    expect(run(["connectors", "reviewer", "--set"], { NIRVANA_BOT_CONNECTORS: JSON.stringify([{ name: "local-notes", access: "allowed" }]) }).code).toBe(0);
    const back = run(["edit", "reviewer", "--runtime", "codex"]);
    expect(back.code).toBe(4);
    expect(back.err).toContain("take them away first, or keep it on claude-code");
    expect(run(["connectors", "reviewer", "--set"], { NIRVANA_BOT_CONNECTORS: "[]" }).code).toBe(0);
    expect(run(["edit", "reviewer", "--runtime", "gemini"]).code).toBe(4);
    expect(run(["edit", "reviewer", "--name", " "]).err).toContain("a name of 1 to 60 characters");
    expect(run(["edit", "reviewer", "--model", "two words"]).err).toContain("A model is one id");
    expect(run(["edit", "reviewer"]).code).toBe(4);
    expect(run(["edit", "nobody-here", "--name", "X"]).err).toContain('you have no bot "nobody-here"');
    expect(JSON.parse(run(["show", "reviewer", "--json"]).out).bot).toMatchObject({ name: "Copy Reviewer", runtime: "claude-code", model: null, connectors: [] });
    // Back to codex for the test that removes it.
    expect(run(["edit", "reviewer", "--runtime", "codex"]).code).toBe(0);
  }, spawnBudgetMs(16));

  test("effort: set at creation or in an edit, as its runtime takes it, given to the runtime at each call, and gone with --no-effort or a runtime that does not take it", () => {
    const yamlOf = (id: string) => fs.readFileSync(path.join(home, "bots", id, "bot.yaml"), "utf8");
    const set = run(["edit", "cafe-poster-studio", "--effort", "xhigh", "--json"]);
    expect(set.code, set.err).toBe(0);
    expect(JSON.parse(set.out).bot.effort).toBe("xhigh");
    expect(yamlOf("cafe-poster-studio")).toContain("effort: xhigh");
    expect(run(["show", "cafe-poster-studio"]).out).toContain("at effort xhigh");
    expect(run(["ask", "cafe-poster-studio", "a poster", "--json"]).code).toBe(0);
    const args = calls().at(-1).args as string[];
    expect(args[args.indexOf("--effort") + 1]).toBe("xhigh");

    // From the environment, as the app sends it; one the runtime does not take is refused and nothing changes.
    expect(run(["edit", "cafe-poster-studio"], { NIRVANA_BOT_CHANGES: JSON.stringify({ effort: "max" }) }).code).toBe(0);
    const refused = run(["edit", "cafe-poster-studio", "--effort", "turbo"]);
    expect(refused.code).toBe(4);
    expect(refused.err).toContain("runs at low, medium, high, xhigh, max");
    expect(run(["edit", "reviewer", "--effort", "max"]).err).toContain("A bot on codex runs at low, medium, high, xhigh");
    expect(JSON.parse(run(["show", "cafe-poster-studio", "--json"]).out).bot.effort).toBe("max");

    // Back to the runtime's own: no effort in its file, none given at the next call.
    expect(run(["edit", "cafe-poster-studio", "--no-effort"]).code).toBe(0);
    expect(yamlOf("cafe-poster-studio")).not.toContain("effort:");
    run(["ask", "cafe-poster-studio", "another poster"]);
    expect(calls().at(-1).args).not.toContain("--effort");

    // At creation; moved to a runtime that does not take it, it goes back to that runtime's own.
    const made = run(["create", "Quick Drafts", "--runtime", "claude-code", "--effort", "max", "--json"]);
    expect(made.code, made.err).toBe(0);
    expect(JSON.parse(made.out).bot).toMatchObject({ id: "quick-drafts", effort: "max" });
    expect(JSON.parse(run(["edit", "quick-drafts", "--runtime", "codex", "--json"]).out).bot).toMatchObject({ runtime: "codex", effort: null });
    expect(JSON.parse(run(["edit", "quick-drafts", "--effort", "low", "--json"]).out).bot.effort).toBe("low");
    expect(run(["create", "Slow Drafts", "--runtime", "codex", "--effort", "max"]).err).toContain("A bot on codex runs at low, medium, high, xhigh");
    expect(run(["remove", "quick-drafts"]).code).toBe(0);
  }, spawnBudgetMs(16));

  test("remove takes the bot away", () => {
    expect(run(["remove", "reviewer"]).out).toContain("Removed Copy Reviewer (reviewer).");
    expect(fs.existsSync(path.join(home, "bots", "reviewer"))).toBe(false);
    expect(run(["remove", "reviewer"]).code).toBe(1);
    expect(run(["ask", "reviewer", "anything", "--host", "nirvana"]).err).toContain('you have no bot "reviewer"');
    const nobody = run(["ask", "nobody-here", "anything", "--detach", "--json"]);
    expect(nobody.code).toBe(1);
    expect(nobody.err).toContain('there is no bot "nobody-here"');
  }, spawnBudgetMs(3));
});

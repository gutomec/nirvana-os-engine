// run-messages.test.ts — 0.19.34: the person tells work that is already running.
//
// `nrv job tell` keeps a message (and, when the change alters what is delivered,
// the brief rewritten) under the run folder's `_MESSAGES/`. The worker reads it
// at its next step, in the session it works in, through the hook its runtime
// runs between steps: Claude Code's from the worker's own settings file, Codex's
// from the engine's `post codex` audit hook, Antigravity's from its
// PreInvocation hook. The gate judges by the newest brief.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { engineBunCommand } from "../../_shared/lib/engine-bun.js";
import { appendRunEvent, readRunEvents } from "../../_shared/lib/run-events.ts";
import {
  allMessages, claimUndelivered, currentBrief, deliveryText, listRunMessages, MAX_MESSAGE_CHARS, MAX_MESSAGES_PER_RUN, messageFolders, noteResumed, RunMessageRefusal, sendRunMessage,
} from "../../_shared/lib/run-messages.ts";
import { agyHookReady, codexHookReady, messageDelivery, runtimeOfCommand, runtimeOfJob } from "../../_shared/lib/run-message-delivery.ts";
import { codexHookHash, codexHookStateKey } from "../../_shared/lib/codex-hooks.ts";
import { confineToWorkspace, RUN_MESSAGES_HOOK_SCRIPT, runMessagesHooks } from "../../_shared/lib/run-workspace.ts";
import { createJob, noteJob, openJobStore } from "../../_shared/lib/job-store.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { briefWithRevisions } from "../lib/owner-revisions.ts";
import { messageFolderOfJob } from "../lib/run-session.ts";
import { doneWhenCriteria } from "../lib/work-brief.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const JOB = path.join(SKILLS, "harness", "scripts", "job.ts");
const AUDIT_HOOK = path.join(SKILLS, "_shared", "scripts", "audit-emit-from-hook.ts");
const AGY_HOOK = path.join(SKILLS, "_shared", "scripts", "gemini-session-start.ts");

const roots: string[] = [];
const stores: Array<ReturnType<typeof openJobStore>> = [];
afterEach(() => {
  while (stores.length) stores.pop()!.close();
  while (roots.length) removeDir(roots.pop()!);
});
const temp = (prefix: string) => { const dir = makeTempRoot(prefix); roots.push(dir); return dir; };
const store = (file: string) => { const db = openJobStore(file); stores.push(db); return db; };

/** The environment of a test process: the person's own NIRVANA_ variables never leak in. */
function cleanEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  return { ...env, NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NIRVANA_NOTIFY_ON_FINISH: "off", ...extra };
}
const hook = (script: string, args: string[], env: Record<string, string>, payload: unknown) =>
  spawnSync(process.execPath, [script, ...args], { encoding: "utf8", env: cleanEnv(env), input: JSON.stringify(payload), timeout: 20_000 });

describe("run messages", () => {
  test("a message is kept whole with its brief, said in the run's events, and the gate reads the newest brief", () => {
    const run = temp("nrv-msg-run-");
    const first = sendRunMessage(run, { text: "  Use the blue palette, not the green one.  ", via: "desktop", job: "job-1" }, new Date("2026-12-16T10:00:00Z"));
    const second = sendRunMessage(run, { text: "Two pages, not three.", brief: "# Brief\n\nDone when:\n- two pages\n", job: "job-1" }, new Date("2026-12-16T10:05:00Z"));
    expect(first.text).toBe("Use the blue palette, not the green one.");
    expect(first.brief).toBeUndefined();
    expect(second.brief).toBe(`${second.id}.brief.md`);
    expect(listRunMessages(run).map((m) => m.id)).toEqual([first.id, second.id]);
    // The newest brief, then the messages from the one that carried it on; the earlier one is in the new brief.
    const now = currentBrief(run, "the original");
    expect(now.startsWith("# Brief\n\nDone when:\n- two pages\n\n## Changes the person sent while the work ran")).toBe(true);
    expect(now).toContain("Two pages, not three.");
    expect(now).not.toContain("blue palette");
    expect(doneWhenCriteria(now).map((c) => c.description)).toEqual(["two pages"]);
    expect(currentBrief(temp("nrv-msg-empty-"), "the original")).toBe("the original");
    expect(currentBrief(null, "the original")).toBe("the original");
    const events = readRunEvents(run).events.filter((e) => e.type === "message.sent");
    expect(events.map((e) => e.data!.id)).toEqual([first.id, second.id]);
    expect(events[0]!.actor).toEqual({ kind: "person", id: "desktop" });
    expect(events[0]!.job).toBe("job-1");
    expect(events[1]!.data!.brief_changed).toBe(true);
    // No temporary file is left behind for a reader to trip on.
    expect(fs.readdirSync(path.join(run, "_MESSAGES")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("without a rewritten brief, the messages follow the brief the run started from, and add no criterion", () => {
    const run = temp("nrv-msg-plain-");
    const original = "## Goal\nFour pages.\n\n## Done when\n- four pages about the sea\n";
    sendRunMessage(run, { text: "From the next page on,\nthe mountains, not the sea." }, new Date("2026-12-16T10:00:00Z"));
    const now = currentBrief(run, original);
    expect(now.startsWith(original.trimEnd())).toBe(true);
    expect(now).toContain("- [2026-12-16T10:00:00.000Z] From the next page on, the mountains, not the sea.");
    expect(doneWhenCriteria(now).map((c) => c.description)).toEqual(doneWhenCriteria(original).map((c) => c.description));
  });

  test("work taken up again after a stop reads what it was told before as before the stop, and what comes after as it is", () => {
    const run = temp("nrv-msg-run-");
    noteResumed(run, new Date("2026-12-16T09:00:00Z"));
    expect(fs.existsSync(path.join(run, "_MESSAGES"))).toBe(false);
    sendRunMessage(run, { text: "Use the blue palette." }, new Date("2026-12-16T10:00:00Z"));
    sendRunMessage(run, { text: "Stop everything." }, new Date("2026-12-16T10:05:00Z"));
    expect(deliveryText(allMessages([run]))).not.toContain("no longer");
    noteResumed(run, new Date("2026-12-16T11:00:00Z"));
    expect(deliveryText(allMessages([run]))).toContain("a request to stop, wait or pause no longer does");
    sendRunMessage(run, { text: "Add a map." }, new Date("2026-12-16T11:30:00Z"));
    const said = deliveryText(allMessages([run]));
    expect(said).toContain("(before the stop) Stop everything.");
    expect(said).toMatch(/\] Add a map\./);
    expect(currentBrief(run, "the original")).toContain("one sent before that which only asks to stop, wait or pause no longer holds");
  });

  test("an empty, too long or one-too-many message is refused, and so is a run folder that is not there", () => {
    const run = temp("nrv-msg-refuse-");
    expect(() => sendRunMessage(run, { text: "   " })).toThrow(RunMessageRefusal);
    expect(() => sendRunMessage(run, { text: "x".repeat(MAX_MESSAGE_CHARS + 1) })).toThrow(/at most/);
    expect(() => sendRunMessage(path.join(run, "gone"), { text: "hello" })).toThrow(/does not exist/);
    for (let i = 0; i < MAX_MESSAGES_PER_RUN; i++) sendRunMessage(run, { text: `message ${i}` }, new Date(Date.UTC(2026, 11, 16, 10, i)));
    expect(() => sendRunMessage(run, { text: "one more" })).toThrow(/already has/);
  });

  test("each session gets a message once; another session gets it too; a dispatch nested in the run gets its run's messages", () => {
    const run = temp("nrv-msg-claim-");
    const nested = path.join(run, "dispatches", "child-run");
    fs.mkdirSync(nested, { recursive: true });
    expect(messageFolders(nested)).toEqual([path.resolve(nested), path.resolve(run)]);
    expect(messageFolders(run)).toEqual([path.resolve(run)]);
    expect(messageFolders(undefined)).toEqual([]);
    sendRunMessage(run, { text: "Stop using the old logo." });
    expect(claimUndelivered(messageFolders(nested), "s1").map((i) => i.message.text)).toEqual(["Stop using the old logo."]);
    expect(claimUndelivered(messageFolders(nested), "s1")).toEqual([]);
    expect(claimUndelivered(messageFolders(run), "s/2:x").length).toBe(1);
    sendRunMessage(nested, { text: "Only for the child." }, new Date(Date.now() + 1000));
    expect(allMessages(messageFolders(nested)).map((i) => i.message.text)).toEqual(["Stop using the old logo.", "Only for the child."]);
  });

  test("what the worker reads names each message and, when the brief changed, the file to read again", () => {
    const run = temp("nrv-msg-text-");
    const plain = sendRunMessage(run, { text: "Add a FAQ section." }, new Date("2026-12-16T10:00:00Z"));
    expect(deliveryText([])).toBe("");
    const one = deliveryText([{ folder: run, message: plain }]);
    expect(one).toContain("A MESSAGE FROM THE PERSON YOU WORK FOR");
    expect(one).toContain("Add a FAQ section.");
    expect(one).not.toContain("The brief changed");
    const rewritten = sendRunMessage(run, { text: "It is for children now.", brief: "Brief for children" }, new Date("2026-12-16T10:01:00Z"));
    const two = deliveryText([{ folder: run, message: plain }, { folder: run, message: rewritten }]);
    expect(two).toContain("2 MESSAGES");
    expect(two).toContain(path.join(run, "_MESSAGES", rewritten.brief!));
    expect(two.indexOf("Add a FAQ section.")).toBeLessThan(two.indexOf("It is for children now."));
  });
});

describe("delivery hooks", () => {
  test("Claude Code: the worker's PostToolUse hook answers with the message once per session, and outside a run with nothing", () => {
    const run = temp("nrv-msg-claude-");
    const quiet = hook(RUN_MESSAGES_HOOK_SCRIPT, ["claude-code"], { NIRVANA_RUN_WORKSPACE: run }, { session_id: "abc" });
    expect(quiet.status).toBe(0);
    expect(quiet.stdout).toBe("");
    sendRunMessage(run, { text: "Write it in Spanish." });
    const first = hook(RUN_MESSAGES_HOOK_SCRIPT, ["claude-code"], { NIRVANA_RUN_WORKSPACE: run }, { session_id: "abc", tool_name: "Bash" });
    expect(first.status).toBe(0);
    const out = JSON.parse(first.stdout);
    expect(out.hookSpecificOutput.hookEventName).toBe("PostToolUse");
    expect(out.hookSpecificOutput.additionalContext).toContain("Write it in Spanish.");
    expect(hook(RUN_MESSAGES_HOOK_SCRIPT, ["claude-code"], { NIRVANA_RUN_WORKSPACE: run }, { session_id: "abc" }).stdout).toBe("");
    expect(hook(RUN_MESSAGES_HOOK_SCRIPT, ["claude-code"], {}, { session_id: "other" }).stdout).toBe("");
    const read = readRunEvents(run).events.filter((e) => e.type === "message.read");
    expect(read.length).toBe(1);
    expect(read[0]!.data!.runtime).toBe("claude-code");
  });

  test("Codex: the engine's post audit hook answers with the message; the pre hook and Claude Code's async hook never do", () => {
    const run = temp("nrv-msg-codex-");
    sendRunMessage(run, { text: "Keep the tests green." });
    const payload = { session_id: "codex-1", tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "Exit code: 0\nOutput:\n" };
    expect(hook(AUDIT_HOOK, ["pre", "codex"], { NIRVANA_RUN_WORKSPACE: run }, payload).stdout).toBe("");
    // Claude Code runs its audit hooks async: a message claimed there would be lost.
    expect(hook(AUDIT_HOOK, ["post", "claude-code"], { NIRVANA_RUN_WORKSPACE: run }, { ...payload, session_id: "cc-1" }).stdout).toBe("");
    const delivered = hook(AUDIT_HOOK, ["post", "codex"], { NIRVANA_RUN_WORKSPACE: run }, payload);
    expect(delivered.status).toBe(0);
    expect(JSON.parse(delivered.stdout).hookSpecificOutput.additionalContext).toContain("Keep the tests green.");
    expect(hook(AUDIT_HOOK, ["post", "codex"], { NIRVANA_RUN_WORKSPACE: run }, payload).stdout).toBe("");
    // Claude Code's session can still get it from its own hook.
    expect(hook(RUN_MESSAGES_HOOK_SCRIPT, ["claude-code"], { NIRVANA_RUN_WORKSPACE: run }, { session_id: "cc-1" }).stdout).toContain("Keep the tests green.");
  });

  test("Antigravity: a worker gets every message before each model call, read once; a router and an empty run get nothing", () => {
    const run = temp("nrv-msg-agy-");
    const worker = { NIRVANA_RUN_WORKSPACE: run, NIRVANA_DISPATCH_DEPTH: "1" };
    expect(hook(AGY_HOOK, ["--agy"], worker, { conversationId: "c1" }).stdout.trim()).toBe("");
    sendRunMessage(run, { text: "Use metric units." });
    for (let call = 0; call < 2; call++) {
      const r = hook(AGY_HOOK, ["--agy"], worker, { conversationId: "c1" });
      expect(r.status).toBe(0);
      expect(JSON.parse(r.stdout).injectSteps[0].ephemeralMessage).toContain("Use metric units.");
    }
    expect(readRunEvents(run).events.filter((e) => e.type === "message.read").length).toBe(1);
    expect(hook(AGY_HOOK, ["--agy"], { ...worker, NIRVANA_ANSWER_ONLY: "1" }, {}).stdout.trim()).toBe("");
    // A child of the engine with no run folder still steps aside.
    expect(hook(AGY_HOOK, ["--agy"], { NIRVANA_DISPATCH_DEPTH: "1" }, {}).stdout.trim()).toBe("");
  });

  test("a Claude Code worker in a run folder gets the hook in its own settings file; a judge or a router does not, nor another runtime", () => {
    const run = temp("nrv-msg-confine-");
    const worker = confineToWorkspace({ runtime: "claude-code", cwd: run, workspace: run, appendSystemPrompt: "You are the worker." });
    try {
      const settings = JSON.parse(fs.readFileSync(worker.opts.claudeSettings!, "utf8"));
      expect(settings.hooks).toEqual(runMessagesHooks());
      expect(settings.hooks.PostToolUse[0].hooks[0].command).toContain(RUN_MESSAGES_HOOK_SCRIPT);
    } finally { worker.cleanup(); }
    const judge = confineToWorkspace({ runtime: "claude-code", cwd: run, workspace: run });
    try {
      const file = judge.opts.claudeSettings;
      if (file) expect(JSON.parse(fs.readFileSync(file, "utf8")).hooks).toBeUndefined();
    } finally { judge.cleanup(); }
    const codex = confineToWorkspace({ runtime: "codex", cwd: run, workspace: run, appendSystemPrompt: "You are the worker." });
    expect(codex.opts.claudeSettings).toBeUndefined();
    codex.cleanup();
    expect(runMessagesHooks("/opt/bun/bin/bun").PostToolUse[0]!.hooks[0]!.command.startsWith(`${engineBunCommand("/opt/bun/bin/bun")} `)).toBe(true);
    expect(runMessagesHooks("/usr/bin/node").PostToolUse[0]!.hooks[0]!.command.startsWith(`${engineBunCommand("bun")} `)).toBe(true);
  });
});

describe("whether a message reaches the work under way", () => {
  test("the runtime is read from the recorded command", () => {
    expect(runtimeOfCommand(["dispatch", "--squad=x", "--exec", "--detach", "--runtime=codex"])).toBe("codex");
    expect(runtimeOfCommand(["dispatch", "--runtime", "claude-code", "--exec"])).toBe("claude-code");
    expect(runtimeOfCommand(["dispatch", "--exec=antigravity-cli"])).toBe("antigravity-cli");
    expect(runtimeOfCommand(["dispatch", "--runtime=auto"])).toBeNull();
    expect(runtimeOfCommand(["revise", "proj", "change"])).toBeNull();
    expect(runtimeOfCommand(null)).toBeNull();
    // A dispatch that chose its runtime says it when the run starts.
    const run = temp("nrv-msg-runtime-");
    expect(runtimeOfJob({ command: ["dispatch", "--auto"], run_dir: run })).toBeNull();
    appendRunEvent(run, { type: "run.started", data: { runtime: "codex" } });
    expect(runtimeOfJob({ command: ["dispatch", "--auto"], run_dir: run })).toBe("codex");
    expect(runtimeOfJob({ command: ["dispatch", "--runtime=claude-code"], run_dir: run })).toBe("claude-code");
  });

  test("Claude Code always; Codex and Antigravity when the engine's hook is there; the others not while they work", () => {
    expect(messageDelivery("claude-code").live).toBe(true);
    expect(messageDelivery("codex", { codex: () => true }).live).toBe(true);
    expect(messageDelivery("codex", { codex: () => false })).toMatchObject({ live: false, how: expect.stringContaining("nrv install") });
    expect(messageDelivery("antigravity-cli", { agy: () => true }).live).toBe(true);
    expect(messageDelivery("antigravity-cli", { agy: () => false }).live).toBe(false);
    expect(messageDelivery("kimi-cli")).toMatchObject({ live: false, how: expect.stringContaining("kimi-cli takes no message") });
    expect(messageDelivery(null).live).toBeNull();
  });

  test("Antigravity's hook is ready when the engine's named PreInvocation hook is in agy's file", () => {
    const dir = temp("nrv-msg-agyfile-");
    const file = path.join(dir, "hooks.json");
    expect(agyHookReady(file)).toBe(false);
    fs.writeFileSync(file, JSON.stringify({ "orca-status": {}, "nirvana-os": { PreInvocation: [{ type: "command", command: 'bun "/x/gemini-session-start.ts" --agy', timeout: 10 }] } }));
    expect(agyHookReady(file)).toBe(true);
    fs.writeFileSync(file, JSON.stringify({ "nirvana-os": { PreInvocation: [] } }));
    expect(agyHookReady(file)).toBe(false);
  });

  test("Codex's hook is ready only when the engine's post hook is there and trusted", () => {
    const dir = temp("nrv-msg-codexfile-");
    const hooksFile = path.join(dir, "hooks.json");
    const configFile = path.join(dir, "config.toml");
    const handler = { type: "command", command: 'bun "/x/audit-emit-from-hook.ts" post codex' };
    fs.writeFileSync(hooksFile, JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Bash|apply_patch", hooks: [handler] }] } }));
    expect(codexHookReady(hooksFile, configFile)).toBe(false);
    const key = codexHookStateKey(hooksFile, "PostToolUse", 0, 0);
    const hash = codexHookHash("PostToolUse", "Bash|apply_patch", handler as any);
    // A Windows path holds backslashes, which a TOML basic string escapes, as the engine does when it writes the key.
    fs.writeFileSync(configFile, `[hooks.state."${key.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]\ntrusted_hash = "${hash}"\n`);
    expect(codexHookReady(hooksFile, configFile)).toBe(true);
  });
});

describe("nrv job tell", () => {
  test("tells a running job, with the brief rewritten, and says how the message reaches the work; a job that ended is refused", () => {
    const run = temp("nrv-msg-tell-run-");
    const jobs = path.join(temp("nrv-msg-tell-jobs-"), "jobs.sqlite");
    const db = store(jobs);
    const job = createJob(db, { command: ["dispatch", "--squad=x", "--brief-file=b.md", "--exec", "--detach", "--runtime=claude-code"], cwd: run, pid: process.pid });
    noteJob(db, job.id, { run_dir: run, project: path.basename(run) });
    const briefFile = path.join(run, "new-brief.md");
    fs.writeFileSync(briefFile, "# Goal\nA poster.\n\n# Done when\n- a poster in A3\n");
    const env = cleanEnv({ NIRVANA_JOB_DB: jobs, NIRVANA_MESSAGE: "Make it A3, not A4." });
    const told = spawnSync(process.execPath, [JOB, "tell", job.id, "--brief-file", briefFile, "--via", "desktop", "--json"], { encoding: "utf8", env });
    expect(told.status).toBe(0);
    const out = JSON.parse(told.stdout);
    expect(out.message.text).toBe("Make it A3, not A4.");
    expect(out.message.via).toBe("desktop");
    expect(out.message.brief).toBeTruthy();
    expect(out.delivery).toMatchObject({ runtime: "claude-code", live: true });
    expect(currentBrief(run, "old")).toContain("a poster in A3");
    const plain = spawnSync(process.execPath, [JOB, "tell", job.id, "Also", "a", "PDF."], { encoding: "utf8", env: cleanEnv({ NIRVANA_JOB_DB: jobs }) });
    expect(plain.status).toBe(0);
    expect(plain.stdout).toContain("Claude Code reads it");
    expect(listRunMessages(run).map((m) => m.text)).toEqual(["Make it A3, not A4.", "Also a PDF."]);
    const empty = spawnSync(process.execPath, [JOB, "tell", job.id], { encoding: "utf8", env: cleanEnv({ NIRVANA_JOB_DB: jobs }) });
    expect(empty.status).not.toBe(0);
    const ended = createJob(db, { command: ["dispatch", "x"], cwd: run, pid: 999_999_999 });
    db.run("UPDATE jobs SET status = 'finished', exit_code = 0, ended_at = ? WHERE id = ?", [new Date().toISOString(), ended.id]);
    const late = spawnSync(process.execPath, [JOB, "tell", ended.id, "too", "late"], { encoding: "utf8", env: cleanEnv({ NIRVANA_JOB_DB: jobs }) });
    expect(late.status).not.toBe(0);
    expect(late.stderr).toContain("is not running");
  });

  // A revision records no run folder of its own: every message to one was refused with "is not running".
  test("tells a running revision, in the folder of the run it goes on with", () => {
    const cwd = temp("nrv-msg-revise-");
    const run = path.join(cwd, "outputs", "20261218-page");
    const squad = path.join(run, "squads", "x");
    fs.mkdirSync(squad, { recursive: true });
    fs.writeFileSync(path.join(squad, "session.json"), JSON.stringify({ target_slug: "x", runtime: "claude-code", session_id: "s", workspace: run }));
    appendRunEvent(run, { type: "run.started", job: "job-first", data: { runtime: "claude-code" } });
    const jobs = path.join(temp("nrv-msg-revise-jobs-"), "jobs.sqlite");
    const db = store(jobs);
    const job = createJob(db, { command: ["revise", "20261218-page", "the hero as in the picture"], cwd, pid: process.pid, project: "20261218-page" });
    expect(messageFolderOfJob(job)).toBe(run);
    const told = spawnSync(process.execPath, [JOB, "tell", job.id, "--json"], { encoding: "utf8", env: cleanEnv({ NIRVANA_JOB_DB: jobs, NIRVANA_MESSAGE: "The picture is in refs/hero.png: open it." }) });
    expect(told.stderr).toBe("");
    expect(told.status).toBe(0);
    expect(JSON.parse(told.stdout).delivery).toMatchObject({ runtime: "claude-code", live: true });
    expect(listRunMessages(run).map((m) => m.text)).toEqual(["The picture is in refs/hero.png: open it."]);
  });

  test("a running job with no folder yet is told so, never that it is not running", () => {
    const cwd = temp("nrv-msg-early-");
    const jobs = path.join(temp("nrv-msg-early-jobs-"), "jobs.sqlite");
    const job = createJob(store(jobs), { command: ["dispatch", "--auto", "--exec"], cwd, pid: process.pid });
    expect(messageFolderOfJob(job)).toBeNull();
    const early = spawnSync(process.execPath, [JOB, "tell", job.id, "hello"], { encoding: "utf8", env: cleanEnv({ NIRVANA_JOB_DB: jobs }) });
    expect(early.status).not.toBe(0);
    expect(early.stderr).toContain("has not opened its folder yet");
    expect(early.stderr).not.toContain("is not running");
  });

  test("a revision is judged by what its run was told, then its changes, then what it was told itself", () => {
    const run = temp("nrv-msg-order-");
    const started = new Date("2026-12-18T12:00:00Z");
    sendRunMessage(run, { text: "Blue, not green." }, new Date("2026-12-18T10:00:00Z"));
    sendRunMessage(run, { text: "Follow refs/hero.png." }, new Date("2026-12-18T12:01:00Z"));
    const revised = briefWithRevisions(currentBrief(run, "Goal: a page", { until: started }), ["The hero as in the picture."]);
    const judged = currentBrief(run, revised, { since: started });
    const order = ["Goal: a page", "Blue, not green.", "The hero as in the picture.", "Follow refs/hero.png."].map((text) => judged.indexOf(text));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(judged.split("Blue, not green.").length).toBe(2);
  });
});

#!/usr/bin/env bun
// judge-check.ts — `nrv doctor --judge`: is the quality judge answering on each runtime?
//
//   nrv doctor --judge                     every installed runtime, one short judge call each, in parallel
//   nrv doctor --judge --runtime=codex,claude-code   only these
//   nrv doctor --judge --if-changed        only the runtimes never checked, or checked on another engine
//                                          or runtime version (what runs on its own after an update)
//   --json                                 the result as JSON
//
// What a check is, what it costs and why: harness/lib/judge-check.ts. The last
// result of each runtime is kept in ~/.nirvana/judge-check.json, which plain
// `nrv doctor` reads without spending anything.
//
// Exit codes: 0 every runtime checked answered, or nothing needed a check;
// 1 a runtime's judge did not answer as it should; 2 a usage error.
import { canonicalRuntimeName } from "../lib/runtime-rules.ts";
import { listRuntimes, resolveExecutable, runtimeAvailable, type Runtime } from "../../_shared/lib/host-agent-driver.ts";
import { resolveSetting } from "../../_shared/lib/settings.ts";
import { engineVersion } from "../../_shared/lib/blueprint.ts";
import { changedSince, checkJudge, readRecord, releaseLock, runtimeVersion, takeLock, writeRecord, type JudgeCheck } from "../lib/judge-check.ts";

const args = process.argv.slice(2);
const json = args.includes("--json");
const ifChanged = args.includes("--if-changed");
const only = (args.find((a) => a.startsWith("--runtime="))?.slice("--runtime=".length) ?? "")
  .split(",").map((r) => r.trim()).filter(Boolean).map((r) => canonicalRuntimeName(r) as string);
const unknown = args.filter((a) => a.startsWith("--") && !["--json", "--if-changed", "--judge"].includes(a) && !a.startsWith("--runtime="));
if (unknown.length) {
  console.error(`unknown option ${unknown.join(" ")}\nusage: nrv doctor --judge [--runtime=<name>[,<name>]] [--if-changed] [--json]`);
  process.exit(2);
}

function say(result: object, lines: string[], code: number): never {
  if (json) console.log(JSON.stringify(result, null, 2));
  else for (const l of lines) console.log(l);
  process.exit(code);
}

const engine = engineVersion();
const judgeEnabled = String(resolveSetting("quality_gate.judge_enabled").value ?? "reports");
if (judgeEnabled === "false") {
  say({ engine_version: engine, judge: "off", checks: [], skipped: [] },
    ["The quality judge is off in your settings (quality_gate.judge_enabled false): the gate uses offline rules only, so there is nothing to check."], 0);
}

const installed = listRuntimes().filter((r) => runtimeAvailable(r.name as Runtime));
const notInstalled = only.filter((r) => !installed.some((i) => i.name === r));
const targets = installed.filter((r) => !only.length || only.includes(r.name));
if (!targets.length) {
  say({ engine_version: engine, checks: [], skipped: [], not_installed: notInstalled },
    [only.length ? `None of ${only.join(", ")} is installed here.` : "No runtime is installed: the judge runs on one of them."], only.length ? 2 : 0);
}

const record = readRecord();
const versions = new Map(targets.map((r) => [r.name, runtimeVersion(resolveExecutable(r.cli))]));
const due = targets.filter((r) => !ifChanged || changedSince(record[r.name], engine, versions.get(r.name) ?? ""));
const skipped = targets.filter((r) => !due.includes(r)).map((r) => r.name);
if (!due.length) {
  say({ engine_version: engine, checks: [], skipped, last: skipped.map((r) => record[r]) },
    [`Nothing changed since the last check (${skipped.join(", ")}).`], skipped.some((r) => record[r] && !record[r].ok && record[r].status !== "quota") ? 1 : 0);
}

if (!takeLock()) {
  say({ engine_version: engine, checks: [], skipped: due.map((r) => r.name), busy: true },
    ["Another judge check is running; its result goes to ~/.nirvana/judge-check.json."], 0);
}

let checks: JudgeCheck[] = [];
try {
  if (!json) console.log(`Checking the quality judge on ${due.map((r) => r.name).join(", ")}: one short call each, in parallel (about 30 s)…`);
  // NIRVANA_JUDGE_CHECK_GATE: the tests' stand-in for the gate, so they spend no model call.
  const gate = process.env.NIRVANA_JUDGE_CHECK_GATE || undefined;
  checks = await Promise.all(due.map((r) => checkJudge(r.name, { gate, engineVersion: engine, runtimeVersion: versions.get(r.name) ?? "" })));
  writeRecord(checks);
} finally {
  releaseLock();
}

const failed = checks.filter((c) => !c.ok && c.status !== "quota");
const lines = checks.map((c) => {
  const mark = c.ok ? "✓" : c.status === "quota" ? "⚠" : "✗";
  return `  ${mark} ${c.runtime.padEnd(16)} ${c.ok ? "answers" : c.status.replace(/_/g, " ")} · ${c.reason} · ${c.seconds} s${c.runtime_version ? ` · ${c.runtime_version}` : ""}`;
});
if (skipped.length) lines.push(`  unchanged since the last check: ${skipped.join(", ")}`);
if (failed.length) {
  lines.push("", `The judge did not answer as it should on ${failed.map((c) => c.runtime).join(", ")}: a run there is decided by offline rules that do not read the brief.`,
    "Each run says so in judge_no_verdict; `nrv doctor --judge` checks again.");
}
say({ engine_version: engine, checks, skipped }, lines, failed.length ? 1 : 0);

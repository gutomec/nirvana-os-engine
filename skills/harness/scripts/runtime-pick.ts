#!/usr/bin/env bun
/**
 * runtime-pick.ts — the runtime a dispatch of this brief would run on, by the
 * same rules `nrv dispatch` applies, without running anything.
 *
 * For a host app that shows the runtime before the work starts: `--host` says
 * where the work comes from (the runtime of the person's conversation), as a
 * session marker would. A host app's settings, the brief's own words, the
 * rules and the session host decide in the order of runtime-rules.ts.
 *
 *   nrv runtime-pick "<brief>" [--host <runtime>] [--json]
 *   nrv runtime-pick --brief-file <path> [--host <runtime>] [--json]
 */
import { readFileSync } from "node:fs";
import { EXIT } from "../../_shared/lib/bun-helpers.ts";
import { listRuntimes } from "../../_shared/lib/host-agent-driver.ts";
import { canonicalRuntimeName, resolveRunRuntime } from "../lib/runtime-rules.ts";

const HELP = [
  'nrv runtime-pick "<brief>" [--host <runtime>] [--json]',
  "nrv runtime-pick --brief-file <path> [--host <runtime>] [--json]",
  "",
  "The runtime a dispatch of this brief would run on, and why, without running it.",
  "--host names the runtime the work comes from, as a session would.",
].join("\n");

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(HELP);
  process.exit(EXIT.OK);
}

const valueOf = (name: string): string | undefined => {
  const at = args.indexOf(name);
  if (at >= 0) return args[at + 1];
  return args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
};
const taking = new Set(["--brief-file", "--host"]);
const positional = args.filter((arg, index) => !arg.startsWith("--") && !taking.has(args[index - 1] ?? ""));

const briefFile = valueOf("--brief-file");
let brief: string;
try {
  brief = briefFile ? readFileSync(briefFile, "utf8") : positional.join(" ");
} catch (error) {
  console.error(`cannot read --brief-file: ${(error as Error).message}`);
  process.exit(EXIT.INVALID_ARGS);
}
if (!brief.trim()) {
  console.error(HELP);
  process.exit(EXIT.INVALID_ARGS);
}

const hostName = valueOf("--host")?.trim();
const host = hostName ? canonicalRuntimeName(hostName) : null;
if (host && !listRuntimes().some((runtime) => runtime.name === host)) {
  console.error(`unknown runtime "${hostName}". Valid: ${listRuntimes().map((runtime) => runtime.name).join(", ")}`);
  process.exit(EXIT.INVALID_ARGS);
}

const choice = resolveRunRuntime({
  brief,
  projectRoot: process.cwd(),
  env: host ? { ...process.env, NIRVANA_HOST_RUNTIME: host } : process.env,
});
const answer = {
  runtime: choice.runtime,
  source: choice.source,
  from: choice.source === "default" ? choice.defaultFrom : null,
  rule: choice.rule ? { runtime: choice.rule.runtime, when: choice.rule.rule, key: choice.rule.envKey } : null,
  mention: choice.mention ?? null,
  unavailable: choice.unavailable === true,
  installed: choice.installed,
  app: choice.policy ? { name: choice.policy.app, mode: choice.policy.mode } : null,
};

if (args.includes("--json")) console.log(JSON.stringify(answer));
else {
  const why = answer.rule
    ? `rule ${answer.rule.key}: "${answer.rule.when}"`
    : answer.mention
      ? `named in the brief: "${answer.mention}"`
      : answer.from === "app"
        ? `${answer.app?.name ?? "the host app"}'s settings`
        : answer.from ?? answer.source;
  console.log(`${answer.runtime} (${why})${answer.unavailable ? " — not installed here" : ""}`);
}
process.exit(EXIT.OK);

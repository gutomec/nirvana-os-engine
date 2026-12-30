#!/usr/bin/env bun
// mcp.ts — `nrv mcp`: the engine as an MCP server, for any agent host.
//
//   nrv mcp                                                  serve over stdio (the host starts this)
//   nrv mcp register [--host claude|codex|hermes|muse|all] [--dry-run] [--json]
//                                                            write the server into the hosts installed here
//
// The protocol and the tools are in harness/lib/mcp-server.ts, the host
// configs in harness/lib/mcp-register.ts. Install never registers anything:
// the person's agent runs `nrv mcp register` when the person asks for it.
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { serveStdio } from "../lib/mcp-server.ts";
import { MCP_HOSTS, registerMcp, serverLaunch, type McpHost } from "../lib/mcp-register.ts";

const USAGE = [
  "usage: nrv mcp                    serve the engine over MCP on stdin/stdout (what a host starts)",
  "       nrv mcp register [--host claude|codex|hermes|muse|all] [--dry-run] [--json]",
  "",
  "register writes the server where each installed host reads its MCP servers:",
  "  claude  claude mcp add --scope user nirvana -- <server>",
  "  codex   [mcp_servers.nirvana] in ~/.codex/config.toml, tool_timeout_sec = 120",
  "  hermes  mcp_servers.nirvana in the default profile and in each Nirvana team profile",
  "  muse    muse mcp add nirvana --user -- <server>",
  "It is idempotent, backs up every file it edits and skips a host that is not installed.",
  "OpenBot and Orca run Claude Code or Codex, which read the configs above.",
].join("\n");

const { positional, flags } = parseArgs();
const [cmd] = positional;

if (!cmd || cmd === "serve") {
  await serveStdio();
  process.exit(EXIT.OK);
}

if (cmd === "register") {
  const want = typeof flags.host === "string" ? flags.host : "all";
  if (want !== "all" && !MCP_HOSTS.includes(want as McpHost)) {
    console.error(`mcp register: --host is claude, codex, hermes, muse or all (got "${want}")`);
    process.exit(EXIT.INVALID_ARGS);
  }
  const hosts = want === "all" ? MCP_HOSTS : [want as McpHost];
  const launch = serverLaunch();
  const results = registerMcp(hosts, { dryRun: Boolean(flags["dry-run"]), launch });
  const failed = results.some((r) => r.outcome === "failed");
  if (flags.json) {
    console.log(JSON.stringify({ ok: !failed, server: launch, dry_run: Boolean(flags["dry-run"]), hosts: results }));
  } else {
    console.log(`Server: ${launch.command} ${launch.args.join(" ")}`);
    for (const r of results) {
      console.log(`  ${r.host}: ${r.outcome}${r.detail ? ` (${r.detail})` : ""}`);
      for (const b of r.backups) console.log(`    backup: ${b}`);
    }
    if (results.some((r) => r.outcome === "registered")) {
      console.log("Next: start a new session of each host registered above (Hermes: /reload mcp, or /reload-mcp before v0.23.6); its tools are find, dispatch, skill_search, skill_get, job_wait, job_status, job_cancel, job_list, revise, team_cost, lessons_list, lessons_accept, lessons_reject.");
    }
    if (results.every((r) => r.outcome === "skipped")) console.log("No host was found on this computer. Install Claude Code, Codex, Hermes Agent or Muse Code, then run this again.");
  }
  process.exit(failed ? EXIT.FAILURES : EXIT.OK);
}

console.error(USAGE);
process.exit(cmd === "help" ? EXIT.OK : EXIT.INVALID_ARGS);

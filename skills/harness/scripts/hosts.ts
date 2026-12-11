#!/usr/bin/env bun
// hosts.ts — `nrv hosts`: Nirvana in the personal agents on this computer.
//
//   nrv hosts [list] [--json]                    which are here, and which have Nirvana
//   nrv hosts add <hermes|openclaw> [--json]     the skill and the tools, in that agent's own settings
//   nrv hosts remove <hermes|openclaw> [--json]  taken out again
//
// What each gets, and how, is in harness/lib/hosts.ts.
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { HOSTS, changeHost, hostStatus, type HostId } from "../lib/hosts.ts";
import { MCP_SERVER_NAME, serverLaunch } from "../lib/mcp-register.ts";

const ids = HOSTS.map((host) => host.id).join("|");
const USAGE = [
  "usage: nrv hosts [list] [--json]          the personal agents on this computer, and which have Nirvana",
  `       nrv hosts add <${ids}> [--json]     give one the Nirvana skill and tools`,
  `       nrv hosts remove <${ids}> [--json]  take them out again`,
  "",
  "Whoever can write to an agent that has Nirvana can ask this computer for work.",
  "A file is backed up before it changes.",
].join("\n");

const { positional, flags } = parseArgs();
const [cmd = "list", id] = positional;
const say = (doc: unknown, lines: string[]) => console.log(flags.json ? JSON.stringify(doc) : lines.join("\n"));

if (cmd === "list") {
  const server = serverLaunch();
  const hosts = HOSTS.map((host) => hostStatus(host.id, server));
  const block = { mcpServers: { [MCP_SERVER_NAME]: server } };
  const words = { absent: "not on this computer", off: "here, without Nirvana", partial: "here, with part of Nirvana: add it again", on: "has Nirvana" };
  say({ ok: true, hosts, block }, [
    ...hosts.map((host) => `  ${host.name}: ${words[host.state]}`),
    "Another agent that speaks MCP takes this block:",
    JSON.stringify(block, null, 2),
  ]);
  process.exit(EXIT.OK);
}

if (cmd === "add" || cmd === "remove") {
  if (!HOSTS.some((host) => host.id === id)) {
    console.error(`hosts ${cmd}: which one? ${ids}${id ? ` (got "${id}")` : ""}`);
    process.exit(EXIT.INVALID_ARGS);
  }
  const change = changeHost(id as HostId, cmd);
  const done = cmd === "add" ? (change.changed ? "it has Nirvana now" : "it already had Nirvana") : change.changed ? "Nirvana was taken out" : "it had no Nirvana";
  say(change, [`${change.host.name}: ${change.ok ? done : change.reason}.`, ...(change.next ? [change.next] : []), ...change.backups.map((file) => `  backup: ${file}`)]);
  process.exit(change.ok ? EXIT.OK : EXIT.FAILURES);
}

console.error(USAGE);
process.exit(cmd === "help" ? EXIT.OK : EXIT.INVALID_ARGS);

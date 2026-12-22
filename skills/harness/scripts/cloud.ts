#!/usr/bin/env bun
// cloud.ts — `nrv cloud`: a door for agents that run in their maker's cloud.
//
// Muse, Grok, ChatGPT and Claude reach this Nirvana-OS at an HTTPS address of
// the person's, usually a server's, and hand work to its businesses and
// squads. The door is closed until the person opens it, and lets in only the
// agents they add, each with a key of its own, in the projects they name.
// The rules are in lib/cloud/ (store, signin, works, tools, server, service).
import * as fs from "node:fs";
import * as path from "node:path";
import { randomBytes } from "node:crypto";
import { EXIT } from "../../_shared/lib/bun-helpers.ts";
import { isInvalidProjectRoot } from "../../_shared/lib/project-root.js";
import { activityCsv, AGENT_KINDS, checkAddress, checkBind, cloudDir, DEFAULT_DAILY, DEFAULT_RATE, DOOR_POWERS, KIND_NAMES, loadDoor, nameProjects, newDoor, newKey, parsePowers, parseRate, powersIn, powersOf, PROJECTS_MAX, rateOf, readActivity, saveDoor, sameDigest, signed, type AgentKind, type Door, type DoorAgent, type DoorPower } from "../lib/cloud/store.ts";
import { listen } from "../lib/cloud/server.ts";
import { installService, removeService, serviceStatus } from "../lib/cloud/service.ts";
import { forgetAgent } from "../lib/cloud/inbox.ts";
import { approveWork, jobOf, listWorks, readWork, refuseWork, tidyWorks } from "../lib/cloud/works.ts";

const USAGE = `usage: nrv cloud <command>

A door for agents that run in the cloud (Muse, Grok, ChatGPT, Claude) to hand work to the
Nirvana-OS of this computer, at an HTTPS address of yours.

  open --address https://nirvana.example.com [--port 7788] [--bind <private ip>] [--no-service]
                          save the address and keep the door open, also with nobody signed in
  add <muse|grok|chatgpt|claude|other> --project <folder> [--project <folder>]...
      [--name <name>] [--daily ${DEFAULT_DAILY}] [--budget <usd>] [--ask] [--can <powers>] [--rate ${DEFAULT_RATE}]
                          let one agent in: prints its key once. --daily: works it may start in
                          24 hours. --ask: each work waits for \`nrv cloud approve\`. --can: what it
                          may do besides looking, of ${DOOR_POWERS.join(",")}, or all (the
                          default), or none. --rate: calls a minute, or off for no limit
  set <agent> [--project <folder>]... [--daily <n>] [--budget <usd>|none] [--ask|--no-ask]
      [--can <powers>] [--rate <n>|off]
                          change what an agent may do (--project replaces the list)
  set <agent> --in <project> --can <powers>|default
                          what it may do in one of its projects; default: as in the others
  key <agent>             a new key; the old one and its sign-ins stop at once
  remove <agent>          cut an agent off at once
  status [--json]         the address, the agents and what each may do
  check                   does the address answer from the internet, and is it this door?
  pending                 works that wait for your yes
  approve <id> | refuse <id>
  log [--limit 30] [--agent <agent>] [--export <file.csv|file.jsonl>]
                          what the agents did; --export saves all of it (of one agent with
                          --agent) as CSV or JSON Lines, by the file's name
  close                   stop the door; the agents and their keys stay for the next open
  start                   serve in this terminal (what the service runs)

Guide: https://github.com/gutomec/nirvana-os-engine/blob/main/docs/integrations/cloud-agents.md`;

const argv = process.argv.slice(2);
const [command, ...rest] = argv;

/** Flags that may repeat, and no flag this command does not know. */
function parse(known: Record<string, "text" | "yes">): { words: string[]; text: Record<string, string[]>; yes: Set<string> } {
  const words: string[] = [];
  const text: Record<string, string[]> = {};
  const yes = new Set<string>();
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (!arg.startsWith("--")) { words.push(arg); continue; }
    const [name, joined] = arg.slice(2).split(/=(.*)/s) as [string, string | undefined];
    if (known[name] === "yes" && joined === undefined) yes.add(name);
    else if (known[name] === "text") {
      const value = joined ?? rest[++i];
      if (value === undefined || value === "" || (joined === undefined && value.startsWith("--"))) fail(`--${name} needs a value`);
      (text[name] ??= []).push(value);
    } else fail(`unknown option --${name}. See: nrv cloud --help`);
  }
  return { words, text, yes };
}

function fail(message: string, code: number = EXIT.INVALID_ARGS): never {
  console.error(`nrv cloud: ${message}`);
  process.exit(code);
}

const say = (line = "") => console.log(line);
const dir = cloudDir();

// A work never opens the door wider, nor says yes for the person: what an agent
// in the cloud asked for runs as this user, and text it read could tell it to.
if (process.env.NIRVANA_DISPATCH_DEPTH && !["status", "list", "check", "log", "pending", "help", "--help", "-h", undefined].includes(command)) {
  fail("only the person runs this, in a terminal of theirs: a work that Nirvana-OS runs may not change who comes in.", EXIT.CONFIRMATION_REQUIRED);
}

function needDoor(): Door {
  const door = loadDoor(dir);
  if (!door?.address) fail("the door was never opened here. First: nrv cloud open --address https://nirvana.example.com");
  return door;
}

function needAgent(door: Door, id: string | undefined): DoorAgent {
  if (!id) fail("name the agent, as `nrv cloud status` lists it");
  const agent = door.agents.find(item => item.id === id.toLowerCase());
  if (!agent) fail(`no agent "${id}". There ${door.agents.length ? `are: ${door.agents.map(item => item.id).join(", ")}` : "is none yet: nrv cloud add"}`);
  return agent;
}

function foldersOf(given: string[]): string[] {
  const folders = [...new Set(given.map(item => {
    const asked = path.resolve(item);
    if (!fs.statSync(asked, { throwIfNoEntry: false })?.isDirectory()) fail(`there is no folder ${asked}`);
    const real = fs.realpathSync(asked);
    if (isInvalidProjectRoot(real)) fail(`${real} is not a project: an agent in the cloud works inside one project's folder, never in a home folder or the whole disk. Make one: mkdir ~/projects/my-project && cd ~/projects/my-project && nrv init .`);
    return real;
  }))];
  if (folders.length > PROJECTS_MAX) fail(`at most ${PROJECTS_MAX} projects for an agent`);
  return folders;
}

function dailyOf(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 1000) fail("--daily is a whole number from 1 to 1000");
  return n;
}

function budgetOf(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) fail("--budget is an amount in US$, above 0");
  return n;
}

const isRoot = () => process.getuid?.() === 0;
const rootAllowed = (door: Door | null) => door?.allow_root === true || process.env.NIRVANA_SERVE_ALLOW_ROOT === "1";
const ROOT_WORDS = [
  "it does not open as root: every work an agent asks for would run as root, over the whole server.",
  "Make a user for it, and install Nirvana-OS as that user:",
  "  adduser nirvana && loginctl enable-linger nirvana && su - nirvana",
  "If you truly mean root, say so: nrv cloud open --address https://… --allow-root",
].join("\n");

/** What each agent asks, from the address and the key. */
function steps(door: Door, agent: DoorAgent, key: string): string[] {
  const url = `${door.address}/mcp`;
  const header = `Authorization: Bearer ${key}`;
  switch (agent.kind) {
    case "muse": return [
      `1. In Muse (muse.ai or the app), write: Connect the remote MCP server ${url} as a custom connector called Nirvana.`,
      "2. Press Connect on the card it shows, then Connect again. A page of this door opens: paste the key there.",
      "3. When Muse asks whether it may share with the address, choose to always allow it: allowed once, it stops after the first step.",
    ];
    case "grok": return [
      "1. On grok.com open Settings, Connect Apps, and add an MCP server called Nirvana.",
      `2. Server URL: ${url}`,
      `3. Header: ${header}`,
      "Grok Bot: add a custom connector of the kind Remote HTTPS, with the same address and header.",
    ];
    case "chatgpt": return [
      "1. On chatgpt.com open Plugins, press +, and choose Add custom MCP server. Call it Nirvana.",
      `2. Server URL: ${url}. Leave the OAuth settings as ChatGPT finds them.`,
      "3. Choose OAuth. A page of this door opens: paste the key there.",
    ];
    case "claude": return [
      "1. On claude.ai open Settings, Connectors, and choose Add custom connector. Call it Nirvana.",
      `2. Address: ${url}`,
      "3. Connect. A page of this door opens: paste the key there.",
    ];
    default: return [`Add a remote MCP server (Streamable HTTP) at ${url}`, `with the header ${header}`];
  }
}

/** `--can`, checked; all of it is kept as nothing written, as an agent from before there were powers. */
function powersFrom(value: string): DoorPower[] | undefined {
  let can: DoorPower[] = [];
  try { can = parsePowers(value); } catch (error) { fail((error as Error).message); }
  return can.length === DOOR_POWERS.length ? undefined : can;
}

const POWER_NAMES: Record<DoorPower, string> = { start: "start work", change: "ask for changes", cancel: "stop work", answer: "pass your answers" };
function powerWords(agent: DoorAgent): string {
  const can = powersOf(agent);
  if (can.length === DOOR_POWERS.length) return "may start, change and stop work and pass your answers";
  if (!can.length) return "may only look at its projects, the library and its works (--can none)";
  return `may only ${can.map(power => POWER_NAMES[power]).join(", ")} (--can ${can.join(",")})`;
}

/** What the agent may do in a project with powers of its own. */
function projectPowerWords(agent: DoorAgent, project: DoorAgent["projects"][number]): string {
  const can = powersIn(agent, project);
  if (can.length === DOOR_POWERS.length) return "may start, change and stop work and pass your answers";
  if (!can.length) return "may only look (--can none)";
  return `may only ${can.map(power => POWER_NAMES[power]).join(", ")} (--can ${can.join(",")})`;
}

/** `--rate`, checked; the default is kept as nothing written. */
function rateFrom(value: string): number | "off" | undefined {
  let rate: number | "off" = DEFAULT_RATE;
  try { rate = parseRate(value); } catch (error) { fail((error as Error).message); }
  return rate === DEFAULT_RATE ? undefined : rate;
}

const rateWords = (agent: DoorAgent) => {
  const rate = rateOf(agent);
  return rate === null ? "no limit of calls a minute" : `at most ${rate} calls a minute`;
};

const about = (agent: DoorAgent) => `${powerWords(agent)}; ${rateWords(agent)}; at most ${agent.daily} work${agent.daily === 1 ? "" : "s"} in 24 hours${agent.budget_usd ? `, US$ ${agent.budget_usd} each` : ""}, ${agent.ask ? "each one after your yes (nrv cloud pending)" : "started without asking you first"}`;

function proxyWords(door: Door): string[] {
  const host = new URL(door.address!).hostname;
  const to = `${door.bind}:${door.port}`;
  if (host.endsWith(".ts.net")) return ["Tailscale Funnel carries it. Run once, as the door's user or with sudo:", `  tailscale funnel --bg ${door.port}`];
  if (/\.ngrok(-free)?\.(app|dev|io)$/.test(host)) return ["ngrok carries it, kept running as a service of yours:", `  ngrok http ${to} --url=${door.address}`];
  return [`Point ${host} to this server (a DNS record of type A), and let a web server hold the certificate. With Caddy, /etc/caddy/Caddyfile:`, "", `  ${host} {`, `      reverse_proxy ${to}`, "  }", "", "then: sudo systemctl reload caddy"];
}

/** Whether the address answers, over the internet's own path, and is this door. */
async function answers(door: Door): Promise<{ ok: boolean; why: string }> {
  const nonce = randomBytes(16).toString("hex");
  const at = (origin: string, rest: string, init: RequestInit = {}) => fetch(`${origin}${rest}`, { signal: AbortSignal.timeout(10_000), redirect: "manual", ...init });
  try {
    const local = await at(`http://${door.bind}:${door.port}`, "/health");
    if (!local.ok) return { ok: false, why: `something else answers on ${door.bind}:${door.port}. Choose another port: nrv cloud open --address ${door.address} --port 7789` };
  } catch { return { ok: false, why: `the door is not running on this computer (${door.bind}:${door.port}). See: nrv cloud status` }; }
  try {
    const response = await at(door.address!, `/health?n=${nonce}`, { headers: { "ngrok-skip-browser-warning": "1" } });
    const proof = response.ok ? ((await response.json().catch(() => ({}))) as { proof?: string }).proof : undefined;
    if (!proof || !sameDigest(proof, signed(door, "health", nonce))) return { ok: false, why: `${door.address} answers, but it is not this door (HTTP ${response.status}). The proxy must pass everything of this name to ${door.bind}:${door.port}.` };
    const shut = await at(door.address!, "/mcp", { method: "POST", body: "{}" });
    if (shut.status !== 401) return { ok: false, why: `without a key, ${door.address}/mcp answered ${shut.status} and not 401: something in the way changes the answers.` };
    return { ok: true, why: `${door.address} answers from the internet and is this door. Without a key it lets nobody in.` };
  } catch (error) { return { ok: false, why: `${door.address} does not answer: ${(error as Error).message}` }; }
}

switch (command) {
  case "open": {
    const { text, yes } = parse({ address: "text", port: "text", bind: "text", "no-service": "yes", "allow-root": "yes" });
    const door = loadDoor(dir) ?? newDoor();
    if (yes.has("allow-root")) door.allow_root = true;
    if (isRoot() && !rootAllowed(door)) fail(ROOT_WORDS);
    try {
      const address = text.address?.at(-1);
      if (address) door.address = checkAddress(address);
      if (!door.address) fail("say the address: nrv cloud open --address https://nirvana.example.com");
      if (text.bind) door.bind = checkBind(text.bind.at(-1)!);
    } catch (error) { fail((error as Error).message); }
    if (text.port) {
      const port = Number(text.port.at(-1));
      if (!Number.isInteger(port) || port < 1024 || port > 65535) fail("--port is a number from 1024 to 65535");
      door.port = port;
    }
    saveDoor(door, dir);
    if (yes.has("no-service")) say(`Saved. Keep this running: nrv cloud start`);
    else {
      try {
        const status = installService();
        say("The door is open and stays open on its own.");
        if (status.note) say(`Note: ${status.note}`);
      } catch (error) {
        console.error(`nrv cloud: ${(error as Error).message}`);
        process.exitCode = EXIT.FAILURES;
      }
      // The service takes a moment to listen.
      for (let i = 0; i < 20; i++) { if (await fetch(`http://${door.bind}:${door.port}/health`, { signal: AbortSignal.timeout(500) }).then(r => r.ok, () => false)) break; await Bun.sleep(250); }
      const seen = await answers(door);
      say(seen.ok ? seen.why : `Not reachable yet: ${seen.why}`);
      if (!seen.ok) { say(); for (const line of proxyWords(door)) say(line); say(); say("Then: nrv cloud check"); }
    }
    if (!door.agents.length) say("\nNobody can come in yet. Add an agent: nrv cloud add grok --project ~/projects/my-project");
    break;
  }

  case "add": {
    const { words, text, yes } = parse({ project: "text", name: "text", daily: "text", budget: "text", ask: "yes", can: "text", rate: "text" });
    const door = needDoor();
    const kind = words[0]?.toLowerCase() as AgentKind;
    if (!AGENT_KINDS.includes(kind)) fail(`say which agent: ${AGENT_KINDS.join(", ")}`);
    const id = (text.name?.at(-1) ?? kind).toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) fail("--name is letters, digits and hyphens, at most 31");
    if (door.agents.some(agent => agent.id === id)) fail(`there is already an agent "${id}". Another of the same kind needs a name: --name ${kind}-work. A new key for it: nrv cloud key ${id}`);
    if (!text.project) fail("say where it may work: --project <folder>, once for each project");
    const can = text.can ? powersFrom(text.can.at(-1)!) : undefined;
    const rate = text.rate ? rateFrom(text.rate.at(-1)!) : undefined;
    const { key, kept } = newKey();
    const agent: DoorAgent = {
      id, uid: randomBytes(9).toString("hex"), kind, key: kept, projects: nameProjects(foldersOf(text.project)),
      daily: text.daily ? dailyOf(text.daily.at(-1)!) : DEFAULT_DAILY,
      ...(text.budget ? { budget_usd: budgetOf(text.budget.at(-1)!) } : {}),
      ...(yes.has("ask") ? { ask: true } : {}), ...(can ? { can } : {}), ...(rate !== undefined ? { rate } : {}), created_at: new Date().toISOString(),
    };
    door.agents.push(agent);
    saveDoor(door, dir);
    say(`${KIND_NAMES[kind]} may come in as "${id}": ${about(agent)}.`);
    say(`It works in: ${agent.projects.map(project => `${project.name} (${project.path})`).join(", ")}`);
    say(`\nIts key, shown only now. Keep it like a password:\n\n  ${key}\n`);
    for (const line of steps(door, agent, key)) say(line);
    say(`\nA work runs with what the user ${process.env.USER ?? "of this computer"} can do here. Cut it off at any time: nrv cloud remove ${id}`);
    break;
  }

  case "set": {
    const { words, text, yes } = parse({ project: "text", daily: "text", budget: "text", ask: "yes", "no-ask": "yes", can: "text", rate: "text", in: "text" });
    const door = needDoor();
    const agent = needAgent(door, words[0]);
    if (yes.has("ask") && yes.has("no-ask")) fail("--ask or --no-ask, not both");
    if (text.in && !text.can) fail("--in names the project whose powers --can sets: nrv cloud set <agent> --in <project> --can start,answer");
    if (text.project) {
      // A project kept in the new list keeps what the agent may do in it.
      const before = new Map(agent.projects.map(project => [project.path, project.can]));
      agent.projects = nameProjects(foldersOf(text.project)).map(project => (before.get(project.path) ? { ...project, can: before.get(project.path)! } : project));
    }
    if (text.daily) agent.daily = dailyOf(text.daily.at(-1)!);
    if (text.budget?.at(-1) === "none") delete agent.budget_usd;
    else if (text.budget) agent.budget_usd = budgetOf(text.budget.at(-1)!);
    if (yes.has("ask")) agent.ask = true;
    if (yes.has("no-ask")) delete agent.ask;
    if (text.can && text.in) {
      const asked = text.in.at(-1)!.trim().toLowerCase();
      const project = agent.projects.find(item => item.name.toLowerCase() === asked);
      if (!project) fail(`${agent.id} has no project "${text.in.at(-1)}": ${agent.projects.map(item => item.name).join(", ")}`);
      if (text.can.at(-1)!.trim().toLowerCase() === "default") delete project.can;
      else {
        let can: DoorPower[] = [];
        try { can = parsePowers(text.can.at(-1)!); } catch (error) { fail((error as Error).message); }
        project.can = can;
      }
    } else if (text.can) {
      const can = powersFrom(text.can.at(-1)!);
      if (can) agent.can = can;
      else delete agent.can;
    }
    if (text.rate) {
      const rate = rateFrom(text.rate.at(-1)!);
      if (rate === undefined) delete agent.rate;
      else agent.rate = rate;
    }
    saveDoor(door, dir);
    say(`${agent.id}: ${about(agent)}. It works in: ${agent.projects.map(project => `${project.name}${project.can ? ` (there it ${projectPowerWords(agent, project)})` : ""}`).join(", ")}`);
    break;
  }

  case "key": {
    const { words } = parse({});
    const door = needDoor();
    const agent = needAgent(door, words[0]);
    const { key, kept } = newKey();
    agent.key = kept;
    saveDoor(door, dir);
    say(`The old key of ${agent.id} and every sign-in made with it stopped now. Its new key, shown only now:\n\n  ${key}\n`);
    for (const line of steps(door, agent, key)) say(line);
    break;
  }

  case "remove": {
    const { words } = parse({});
    const door = needDoor();
    const agent = needAgent(door, words[0]);
    door.agents = door.agents.filter(item => item !== agent);
    saveDoor(door, dir);
    forgetAgent(agent.uid, dir);
    const running = listWorks(dir).filter(work => work.agent === agent.uid && jobOf(work)?.status === "running");
    say(`${agent.id} is out: its key and its sign-ins stopped now.`);
    for (const work of running) say(`Its work "${work.title}" goes on. To stop it: nrv job cancel ${work.jobs.at(-1)!.id}`);
    break;
  }

  case "status": case "list": case undefined: {
    const { yes } = parse({ json: "yes" });
    const door = loadDoor(dir);
    const service = serviceStatus();
    const waiting = listWorks(dir).filter(work => work.waiting).length;
    if (yes.has("json")) {
      say(JSON.stringify({ ok: true, address: door?.address ?? null, port: door?.port ?? null, service, waiting, agents: (door?.agents ?? []).map(({ key: _key, uid: _uid, ...agent }) => agent) }));
      break;
    }
    if (!door?.address) { say(USAGE); break; }
    say(`Address   ${door.address}/mcp`);
    say(`Door      ${service.running ? "open" : service.installed ? "installed, not running (see ~/.nirvana/cloud/service.log)" : "no service: it answers only while `nrv cloud start` runs"} (${door.bind}:${door.port})`);
    if (service.note) say(`          ${service.note}`);
    if (!door.agents.length) say("Agents    none: nrv cloud add grok --project <folder>");
    for (const agent of door.agents) {
      say(`\n${agent.id}  ${KIND_NAMES[agent.kind]}, since ${agent.created_at.slice(0, 10)}`);
      say(`  ${about(agent)}`);
      for (const project of agent.projects) say(`  ${project.name}  ${project.path}${project.can ? `  (here it ${projectPowerWords(agent, project)})` : ""}`);
    }
    if (waiting) say(`\n${waiting} work${waiting === 1 ? " waits" : "s wait"} for your yes: nrv cloud pending`);
    break;
  }

  case "check": {
    parse({});
    const door = needDoor();
    const seen = await answers(door);
    say(seen.why);
    if (!seen.ok) { say(); for (const line of proxyWords(door)) say(line); process.exit(EXIT.FAILURES); }
    break;
  }

  case "pending": {
    parse({});
    const waiting = listWorks(dir).filter(work => work.waiting);
    if (!waiting.length) say("Nothing waits for your yes.");
    for (const work of waiting) {
      const { step } = work.waiting!;
      say(`${work.id}  ${work.agent_id} asks ${step.kind === "change" ? "a change to" : "for"} "${work.title}"`);
      say(`  by ${work.target}, in ${work.project}, since ${work.waiting!.since}`);
      for (const line of (step.kind === "change" ? step.change : step.brief).split("\n").slice(0, 40)) say(`  | ${line.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "")}`);
      say(`  nrv cloud approve ${work.id}   or   nrv cloud refuse ${work.id}\n`);
    }
    break;
  }

  case "approve": case "refuse": {
    const { words } = parse({});
    const door = needDoor();
    const work = readWork(words[0] ?? "", dir);
    if (!work?.waiting) fail(work ? `${work.id} is not waiting any more` : "name a work that `nrv cloud pending` lists", EXIT.FAILURES);
    if (command === "approve" && !door.agents.some(agent => agent.uid === work.agent && agent.projects.some(project => project.path === work.project))) fail("its agent was removed, or no longer has this project: nothing was started", EXIT.FAILURES);
    const next = command === "approve" ? approveWork(work, dir) : refuseWork(work, dir);
    if (!next) fail("somebody settled it a moment ago: see nrv cloud pending", EXIT.FAILURES);
    if (next.stopped?.why === "failed") fail(`it could not start: ${next.stopped.detail}`, EXIT.FAILURES);
    say(command === "approve" ? `Started as ${next.jobs.at(-1)!.id}. Follow it: nrv job status ${next.jobs.at(-1)!.id}` : "Refused: nothing runs.");
    break;
  }

  case "log": {
    const { text } = parse({ limit: "text", agent: "text", export: "text" });
    const limit = Math.max(1, Math.min(1000, Number(text.limit?.at(-1)) || 30));
    const who = text.agent?.at(-1)?.trim().toLowerCase();
    const all = readActivity(Number.MAX_SAFE_INTEGER, dir).filter(entry => !who || entry.agent === who);
    const exported = text.export?.at(-1);
    if (exported) {
      const file = path.resolve(exported);
      const lines = /\.jsonl$/i.test(file);
      if (fs.existsSync(file)) fail(`there is a file at ${file} already: name another one`);
      try {
        fs.writeFileSync(file, lines ? all.map(entry => JSON.stringify(entry)).join("\n") + (all.length ? "\n" : "") : activityCsv(all), { mode: 0o600, flag: "wx" });
      } catch (error) { fail(`could not write ${file}: ${(error as Error).message}`, EXIT.FAILURES); }
      say(`${all.length} call${all.length === 1 ? "" : "s"}${who ? ` of ${who}` : ""} saved in ${file}, as ${lines ? "JSON Lines" : "CSV"}.`);
      break;
    }
    const entries = all.slice(-limit);
    if (!entries.length) say(who ? `${who} did nothing yet.` : "No agent did anything yet.");
    for (const entry of entries) say(`${entry.at.slice(0, 19).replace("T", " ")}  ${entry.ok ? " " : "!"} ${entry.agent}  ${entry.what}${entry.detail ? `  ${entry.detail.replace(/[\x00-\x1f\x7f-\x9f]/g, " ")}` : ""}`);
    break;
  }

  case "close": {
    parse({});
    removeService();
    say("The door is closed: no agent in the cloud reaches this computer. The agents and their keys stay for the next `nrv cloud open`.");
    break;
  }

  case "start": {
    const { yes } = parse({ service: "yes" });
    const door = needDoor();
    if (isRoot() && !rootAllowed(door)) fail(ROOT_WORDS);
    tidyWorks(dir);
    let open: ReturnType<typeof listen>;
    try { open = listen(door, { dir }); } catch (error) { fail(`it could not listen on ${door.bind}:${door.port}: ${(error as Error).message}`, EXIT.FAILURES); }
    say(`${new Date().toISOString()} the door is open at ${door.address}/mcp (${door.bind}:${door.port}), ${door.agents.length} agent${door.agents.length === 1 ? "" : "s"}`);
    const stop = () => { void open.server.stop(true); process.exit(EXIT.OK); };
    process.on("SIGTERM", stop);
    process.on("SIGINT", stop);
    if (yes.has("service")) {
      // An update changes the files under this process: it ends when idle, and the service starts the new version.
      const versionFile = path.join(import.meta.dir, "..", "..", "VERSION");
      const version = () => { try { return fs.readFileSync(versionFile, "utf8").trim(); } catch { return ""; } };
      const started = version();
      setInterval(() => { const now = version(); if (now && now !== started && open.door.busy === 0) stop(); }, 60_000);
    }
    await new Promise(() => { /* until a signal */ });
    break;
  }

  case "help": case "--help": case "-h": say(USAGE); break;
  default: fail(`unknown command "${command}".\n\n${USAGE}`);
}

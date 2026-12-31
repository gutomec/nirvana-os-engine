// hosts.ts — `nrv hosts`: Nirvana in the personal agents the person already
// talks to (Hermes Agent, OpenClaw), added and taken out again.
//
// An agent gets two things, both in its own documented way:
//   the skill   when to hand work to Nirvana and how, in the agent's words
//   the tools   the engine's MCP server (mcp-server.ts): find, dispatch, job_wait…
//
//   hermes    the bridge skill's folder in `skills.external_dirs` and
//             `mcp_servers.nirvana`, in ~/.hermes/config.yaml. Taken out: both,
//             plus the audit hooks the installer may have wired.
//   openclaw  the `nirvana` skill where OpenClaw reads personal skills, and the
//             server with `openclaw mcp add`. The skill's folder is shared with
//             other agents, so taking Nirvana out of OpenClaw turns the skill
//             off in OpenClaw's own settings and leaves the folder alone.
//
// Runs only when asked: whoever can write to that agent can then ask this
// computer for work. Another agent that speaks MCP takes the block `nrv hosts`
// prints; one is added here only after it was run for real.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { backupConfig } from "../../_shared/lib/config-backup.ts";
import { hermesBinary, hermesRoot, listHermesProfiles } from "../../_shared/lib/hermes-bots.ts";
import { isNirvanaExternalDir, patchHermesExternalDirs, publishHermesJson, publishHermesYaml, readHermesYaml, withoutNirvana, withoutNirvanaApprovals } from "../../_shared/lib/hermes-config.ts";
import { resolveExecutable, whichSync } from "../../_shared/lib/host-agent-driver.ts";
import { openclawConfigPath } from "../../_shared/lib/openclaw.ts";
import { materializeRuntimeSkillCopy } from "../../_shared/lib/runtime-install.ts";
import { HOST_TOOL_TIMEOUT_S, MCP_SERVER_NAME, registerMcp, serverLaunch, type ServerLaunch } from "./mcp-register.ts";

export type HostId = "hermes" | "openclaw";
export const HOSTS: Array<{ id: HostId; name: string }> = [
  { id: "hermes", name: "Hermes Agent" },
  { id: "openclaw", name: "OpenClaw" },
];

export interface HostStatus {
  id: HostId;
  name: string;
  /** The agent is on this computer. */
  installed: boolean;
  /** It was set up, so there is a config to write to. */
  ready: boolean;
  skill: boolean;
  tools: boolean;
  /** absent: not on this computer; off: no Nirvana in it; partial: one of the two; on: both. */
  state: "absent" | "off" | "partial" | "on";
  /** Where the agent keeps its settings. */
  config: string;
}

export interface HostChange {
  ok: boolean;
  changed: boolean;
  /** Why it could not, in words for the person. Empty when it could. */
  reason: string;
  backups: string[];
  /** What makes a running agent see the change. */
  next: string;
  host: HostStatus;
}

interface Done { changed: boolean; backups: string[] }

/** The server's program is its last argument: Bun's own come before it. */
const skillsRoot = (launch: ServerLaunch) => path.resolve(path.dirname(launch.args.at(-1)!), "..", "..");

/** The engine's server, as this version writes it or as one up to 0.19.78 did, with the program alone. Both work. */
const ourServer = (entry: any, launch: ServerLaunch) =>
  sameServer(entry, launch) || sameServer(entry, { ...launch, args: launch.args.slice(-1) });

const sameServer = (entry: any, launch: ServerLaunch) =>
  Boolean(entry) && entry.command === launch.command && Array.isArray(entry.args) && entry.args.join("\n") === launch.args.join("\n");

function backupsOf(file: string): string[] {
  const dir = path.dirname(file);
  try { return fs.readdirSync(dir).filter((name) => name.startsWith(`${path.basename(file)}.nirvana-backup.`)).map((name) => path.join(dir, name)); }
  catch { return []; }
}

// ── Hermes Agent ─────────────────────────────────────────────────────

function hermesStatus(launch: ServerLaunch): HostStatus {
  const config = path.join(hermesRoot(), "config.yaml");
  const installed = hermesBinary() !== null;
  const ready = installed && fs.existsSync(config);
  let skill = false;
  let tools = false;
  if (ready) {
    try {
      const doc = readHermesYaml(fs.readFileSync(config, "utf8"), config) as any;
      const dirs: unknown[] = Array.isArray(doc?.skills?.external_dirs) ? doc.skills.external_dirs : [];
      skill = dirs.some((dir) => typeof dir === "string" && isNirvanaExternalDir(dir) && fs.existsSync(dir));
      tools = ourServer(doc?.mcp_servers?.[MCP_SERVER_NAME], launch);
    } catch { /* an unreadable config is said when the person asks for a change */ }
  }
  const state = !installed ? "absent" : skill && tools ? "on" : skill || tools ? "partial" : "off";
  return { id: "hermes", name: "Hermes Agent", installed, ready, skill, tools, state, config };
}

function addHermes(launch: ServerLaunch): Done {
  const config = path.join(hermesRoot(), "config.yaml");
  const bridge = path.join(skillsRoot(launch), "_shared", "adapters", "hermes", "skills");
  if (!fs.existsSync(bridge)) throw new Error(`the skill for Hermes is missing from the engine (${bridge}); run \`nrv update\``);
  const before = backupsOf(config);
  const raw = fs.readFileSync(config, "utf8");
  const candidate = patchHermesExternalDirs(raw, config, bridge, "${NIRVANA_PROJECT_SKILLS}");
  if (candidate) publishHermesYaml(config, raw, candidate);
  const [tools] = registerMcp(["hermes"], { launch });
  if (tools.outcome === "failed") throw new Error(tools.detail);
  return { changed: Boolean(candidate) || tools.outcome === "registered", backups: backupsOf(config).filter((file) => !before.includes(file)) };
}

function removeHermes(): Done {
  const done: Done = { changed: false, backups: [] };
  for (const dir of [hermesRoot(), ...listHermesProfiles().map((profile) => profile.dir)]) {
    const config = path.join(dir, "config.yaml");
    if (fs.existsSync(config)) {
      const raw = fs.readFileSync(config, "utf8");
      const candidate = withoutNirvana(raw, config, MCP_SERVER_NAME);
      if (candidate) {
        const before = backupsOf(config);
        publishHermesYaml(config, raw, candidate);
        done.changed = true;
        done.backups.push(...backupsOf(config).filter((file) => !before.includes(file)));
      }
    }
    const allowlist = path.join(dir, "shell-hooks-allowlist.json");
    if (!fs.existsSync(allowlist)) continue;
    const raw = fs.readFileSync(allowlist, "utf8");
    const candidate = withoutNirvanaApprovals(raw, allowlist);
    if (!candidate) continue;
    publishHermesJson(allowlist, raw, candidate);
    done.changed = true;
  }
  return done;
}

// ── OpenClaw ─────────────────────────────────────────────────────────

function openclawBinary(): string | null {
  const named = process.env.NIRVANA_OPENCLAW_BIN;
  if (named) return fs.existsSync(named) ? named : null;
  return whichSync("openclaw");
}

function openclaw(args: string[], timeout = 60_000): { ok: boolean; out: string } {
  const exe = resolveExecutable(openclawBinary()!);
  const run = spawnSync(exe.command, exe.args(args), { encoding: "utf8", shell: exe.shell, windowsHide: true, timeout });
  const ok = run.status === 0;
  return { ok, out: ok ? run.stdout ?? "" : `${run.stdout ?? ""}${run.stderr ?? ""}`.trim() || (run.error ? run.error.message : "") };
}

/** Where OpenClaw reads the person's own skills: the shared folder, unless it was given another state folder. */
function openclawSkill(): string {
  const state = process.env.OPENCLAW_STATE_DIR;
  return path.join(state ? path.join(state, "skills") : path.join(os.homedir(), ".agents", "skills"), "nirvana");
}

/** What OpenClaw's settings say of Nirvana. They may be JSON5 or span several files: then OpenClaw itself is asked. */
function openclawSettings(): { server: any; hidden: boolean } {
  let raw: string;
  try { raw = fs.readFileSync(openclawConfigPath(), "utf8"); } catch { return { server: null, hidden: false }; }
  if (!raw.includes("$include")) {
    try {
      const doc = JSON.parse(raw);
      return { server: doc?.mcp?.servers?.[MCP_SERVER_NAME] ?? null, hidden: doc?.skills?.entries?.nirvana?.enabled === false };
    } catch { /* JSON5 */ }
  }
  let server: any = null;
  const shown = openclaw(["mcp", "show", MCP_SERVER_NAME, "--json"]);
  if (shown.ok) try { server = JSON.parse(shown.out.slice(shown.out.indexOf("{"))); } catch { /* none */ }
  const enabled = openclaw(["config", "get", "skills.entries.nirvana.enabled"]);
  return { server, hidden: enabled.ok && /\bfalse\b/.test(enabled.out) };
}

function openclawStatus(launch: ServerLaunch): HostStatus {
  const installed = openclawBinary() !== null;
  const settings = installed ? openclawSettings() : null;
  const tools = ourServer(settings?.server, launch);
  const skill = Boolean(settings) && !settings!.hidden && fs.existsSync(path.join(openclawSkill(), "SKILL.md"));
  // The engine's install leaves the skill in the shared folder: by itself it is not something the person added.
  const state = !installed ? "absent" : tools && skill ? "on" : tools ? "partial" : "off";
  return { id: "openclaw", name: "OpenClaw", installed, ready: installed, skill, tools, state, config: openclawConfigPath() };
}

/** One of OpenClaw's own commands, its settings copied first. */
function changeOpenclaw(done: Done, args: string[]): void {
  const config = openclawConfigPath();
  if (!done.backups.length && fs.existsSync(config)) done.backups.push(backupConfig(config, `${process.pid}-${Date.now()}`));
  const run = openclaw(args);
  if (!run.ok) throw new Error(`openclaw ${args.slice(0, 2).join(" ")} failed: ${run.out.split("\n").filter(Boolean).slice(-3).join(" ")}`);
  done.changed = true;
}

function addOpenclaw(launch: ServerLaunch): Done {
  const done: Done = { changed: false, backups: [] };
  const settings = openclawSettings();
  if (!sameServer(settings.server, launch)) {
    if (settings.server) changeOpenclaw(done, ["mcp", "unset", MCP_SERVER_NAME]);
    changeOpenclaw(done, ["mcp", "add", MCP_SERVER_NAME, "--command", launch.command, ...launch.args.flatMap((arg) => ["--arg", arg]), "--timeout", String(HOST_TOOL_TIMEOUT_S), "--no-probe"]);
  }
  if (settings.hidden) changeOpenclaw(done, ["config", "unset", "skills.entries.nirvana.enabled"]);
  const link = openclawSkill();
  if (!fs.existsSync(path.join(link, "SKILL.md"))) {
    const target = path.join(skillsRoot(launch), "nirvana");
    fs.mkdirSync(path.dirname(link), { recursive: true });
    // A link to an engine that is gone.
    if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) fs.unlinkSync(link);
    if (process.platform === "win32") materializeRuntimeSkillCopy(target, link);
    else fs.symlinkSync(target, link);
    done.changed = true;
  }
  if (done.changed) openclaw(["mcp", "reload"], 30_000);
  return done;
}

function removeOpenclaw(): Done {
  const done: Done = { changed: false, backups: [] };
  const settings = openclawSettings();
  if (settings.server) changeOpenclaw(done, ["mcp", "unset", MCP_SERVER_NAME]);
  if (!settings.hidden) changeOpenclaw(done, ["config", "set", "skills.entries.nirvana.enabled", "false"]);
  if (done.changed) openclaw(["mcp", "reload"], 30_000);
  return done;
}

// ── both ─────────────────────────────────────────────────────────────

const NEXT: Record<HostId, string> = {
  hermes: "A running Hermes sees it in a new session, or with /reload mcp (/reload-mcp before v0.23.6).",
  openclaw: "A running OpenClaw sees it on its next answer.",
};

export function hostStatus(id: HostId, launch = serverLaunch()): HostStatus {
  return id === "hermes" ? hermesStatus(launch) : openclawStatus(launch);
}

export function changeHost(id: HostId, to: "add" | "remove", launch = serverLaunch()): HostChange {
  const before = hostStatus(id, launch);
  const refused = (reason: string): HostChange => ({ ok: false, changed: false, reason, backups: [], next: "", host: hostStatus(id, launch) });
  if (!before.installed) return refused(`it is not on this computer (no \`${id}\` command)`);
  if (!before.ready) return refused(`it was not set up yet: run \`${id} setup\` first`);
  try {
    const done = id === "hermes" ? (to === "add" ? addHermes(launch) : removeHermes()) : to === "add" ? addOpenclaw(launch) : removeOpenclaw();
    return { ok: true, changed: done.changed, reason: "", backups: done.backups, next: done.changed ? NEXT[id] : "", host: hostStatus(id, launch) };
  } catch (error) {
    return refused((error as Error).message);
  }
}

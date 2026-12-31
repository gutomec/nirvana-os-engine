// service.ts — keeps the cloud door open with nobody signed in: a systemd user
// service on Linux, a LaunchAgent on macOS. Nothing here needs root, and a work
// the door started outlives a restart of it.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { LINGER_DIR, systemKind, tickEnvironment } from "../schedule-system.ts";
import { cloudDir } from "./store.ts";
import { ENGINE_BUN_ARGS } from "../../../_shared/lib/engine-bun.js";

export const UNIT = "nirvana-cloud.service";
export const LABEL = "sh.squads.nirvana.cloud";
const SCRIPT = path.join(import.meta.dir, "..", "..", "scripts", "cloud.ts");

type Run = (command: string, args: string[]) => { status: number | null; stdout: string; stderr: string };
const run: Run = (command, args) => {
  const r = spawnSync(command, args, { encoding: "utf8", windowsHide: true, timeout: 30_000 });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
};

export interface ServiceCommand { bun: string; args: string[]; env: Record<string, string>; log: string }

export const serviceCommand = (env: NodeJS.ProcessEnv = process.env): ServiceCommand => ({
  bun: process.execPath, args: [...ENGINE_BUN_ARGS, SCRIPT, "start", "--service"],
  env: { ...tickEnvironment(env), ...(env.NIRVANA_CLOUD_DIR ? { NIRVANA_CLOUD_DIR: env.NIRVANA_CLOUD_DIR } : {}) },
  log: path.join(cloudDir(env), "service.log"),
});

const quoted = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

export function systemdUnit(command: ServiceCommand): string {
  return [
    "[Unit]", "Description=Nirvana-OS door for cloud agents (nrv cloud)", "After=network-online.target", "",
    "[Service]",
    `ExecStart=${[command.bun, ...command.args].map(item => quoted(item).replace(/\$/g, "$$$$")).join(" ")}`,
    ...Object.entries(command.env).map(([name, value]) => `Environment=${quoted(`${name}=${value}`)}`),
    "Restart=always", "RestartSec=5",
    "# The works it started go on when the door restarts.", "KillMode=process",
    "# A work asked for from the cloud cannot become root with sudo.", "NoNewPrivileges=yes", "UMask=0077",
    `StandardOutput=append:${command.log.replace(/%/g, "%%")}`, `StandardError=append:${command.log.replace(/%/g, "%%")}`, "",
    "[Install]", "WantedBy=default.target", "",
  ].join("\n");
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function launchAgent(command: ServiceCommand): string {
  const strings = (items: string[]) => items.map(item => `\t\t<string>${xml(item)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${strings([command.bun, ...command.args])}
\t</array>
\t<key>EnvironmentVariables</key>
\t<dict>
${Object.entries(command.env).map(([name, value]) => `\t\t<key>${xml(name)}</key>\n\t\t<string>${xml(value)}</string>`).join("\n")}
\t</dict>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>KeepAlive</key>
\t<true/>
\t<key>AbandonProcessGroup</key>
\t<true/>
\t<key>Umask</key>
\t<integer>63</integer>
\t<key>StandardOutPath</key>
\t<string>${xml(command.log)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(command.log)}</string>
</dict>
</plist>
`;
}

export interface ServiceStatus { kind: "systemd" | "launchd" | "none"; installed: boolean; running: boolean; note?: string }

export interface ServicePlace {
  kind: "systemd" | "launchd" | "none";
  exec: Run;
  file: string;
  lingerDir: string;
  user: string;
  uid: number;
  /** systemd runs this computer, whether or not it has a session for this user. */
  systemd?: boolean;
}

export function servicePlace(): ServicePlace {
  const uid = process.getuid?.() ?? 0;
  // After `su` the variable is missing while the user's manager runs: its folder says so.
  if (process.platform === "linux" && !process.env.XDG_RUNTIME_DIR && fs.existsSync(`/run/user/${uid}/bus`)) process.env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
  const system = systemKind();
  const kind = system === "systemd" || system === "launchd" ? system : "none";
  const config = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const file = kind === "launchd" ? path.join(os.homedir(), "Library", "LaunchAgents", `${LABEL}.plist`) : path.join(config, "systemd", "user", UNIT);
  return { kind, exec: run, file, lingerDir: LINGER_DIR, user: os.userInfo().username, uid, systemd: fs.existsSync("/run/systemd/system") };
}

const NO_SERVICE = "this system has no user services the door knows (systemd or launchd): keep `nrv cloud start` running with what you already use for that";
const NO_MANAGER = (user: string) => `systemd has no session for ${user} yet, as after \`su\`. Run once, as an administrator: sudo loginctl enable-linger ${user}. Then try again; signing in with ssh as ${user} also works`;

/** What to say when no service can be kept here. */
const noService = (place: ServicePlace) => (place.systemd ? NO_MANAGER(place.user) : NO_SERVICE);

export function serviceStatus(place: ServicePlace = servicePlace()): ServiceStatus {
  const { kind, exec, file } = place;
  if (kind === "none") return { kind, installed: false, running: false, note: noService(place) };
  const installed = fs.existsSync(file);
  if (kind === "launchd") return { kind, installed, running: installed && /\bstate = running\b/.test(exec("launchctl", ["print", `gui/${place.uid}/${LABEL}`]).stdout) };
  const running = installed && exec("systemctl", ["--user", "is-active", UNIT]).stdout.trim() === "active";
  const lingers = fs.existsSync(path.join(place.lingerDir, place.user));
  return { kind, installed, running, ...(installed && !lingers ? { note: `it stops when ${place.user} signs out. Run once: sudo loginctl enable-linger ${place.user}` } : {}) };
}

/** Puts the service in place and starts it, again when it was there. Throws with the system's own words. */
export function installService(command: ServiceCommand = serviceCommand(), place: ServicePlace = servicePlace()): ServiceStatus {
  const { kind, exec, file } = place;
  if (kind === "none") throw new Error(noService(place));
  const must = (what: string, r: ReturnType<Run>) => { if (r.status !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout).trim() || "it gave no reason"}`); };
  fs.mkdirSync(path.dirname(command.log), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (kind === "launchd") {
    const target = `gui/${place.uid}/${LABEL}`;
    if (exec("launchctl", ["print", target]).status === 0) exec("launchctl", ["bootout", target]);
    fs.writeFileSync(file, launchAgent(command), "utf8");
    must("launchctl could not load the door", exec("launchctl", ["bootstrap", `gui/${place.uid}`, file]));
    return serviceStatus(place);
  }
  fs.writeFileSync(file, systemdUnit(command), "utf8");
  must("systemctl could not read the service", exec("systemctl", ["--user", "daemon-reload"]));
  must("systemctl could not start the door", exec("systemctl", ["--user", "enable", UNIT]));
  must("systemctl could not start the door", exec("systemctl", ["--user", "restart", UNIT]));
  // So it stays with nobody signed in. Where the system refuses, the status says what to run; never through sudo.
  if (!fs.existsSync(path.join(place.lingerDir, place.user))) exec("loginctl", ["enable-linger", place.user]);
  return serviceStatus(place);
}

/** Stops it and takes it away. What is not there is no error. */
export function removeService(place: ServicePlace = servicePlace()): ServiceStatus {
  const { kind, exec, file } = place;
  if (kind === "launchd") { fs.rmSync(file, { force: true }); exec("launchctl", ["bootout", `gui/${place.uid}/${LABEL}`]); }
  if (kind === "systemd") {
    if (fs.existsSync(file)) exec("systemctl", ["--user", "disable", "--now", UNIT]);
    fs.rmSync(file, { force: true });
    exec("systemctl", ["--user", "daemon-reload"]);
  }
  return serviceStatus(place);
}

// schedule-system.ts — the computer's own timer, which starts `nrv schedule tick` once a minute.
//
// A schedule has to come due with no app open and no terminal running, so the
// operating system's scheduler calls the tick: a LaunchAgent on macOS, a
// systemd user timer on Linux (a crontab line where systemd has no user
// manager), and a Task Scheduler task on Windows. A systemd user timer
// outlives the person's last session only with lingering on, which install
// tries to turn on and the status reports. There is one entry for all
// schedules; it is written when the first schedule becomes active and removed
// when none is left. The tick itself decides what is due.
//
// NIRVANA_SCHEDULE_SYSTEM picks the timer (launchd, systemd, cron, schtasks)
// or turns it off (off: an open app ticks instead). Under `bun test` it is
// off unless a test names one, so no test ever touches the person's computer.
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type SystemKind = "launchd" | "systemd" | "cron" | "schtasks" | "off";

export interface SystemStatus {
  kind: SystemKind;
  /** The entry is there and the system has it. */
  installed: boolean;
  /** Where the entry is written: a file, a crontab, a task name. */
  where: string | null;
  /** Why it is off or could not be checked. */
  note?: string;
  /**
   * systemd only: whether the person's user manager outlives their last session. Without it the timer stops
   * when they sign out, and fires again only at their next sign-in.
   */
  lingering?: boolean;
}

/** What the entry runs, and with which environment. */
export interface TickCommand {
  /** bun itself. */
  bun: string;
  /** Its arguments: the engine's own, schedule.ts and `tick`. */
  args: string[];
  /** Variables the tick needs and a system timer would not give it (PATH, where Nirvana's folders are). */
  env: Record<string, string>;
  /** Where the tick's lines go. */
  log: string;
}

export const LAUNCHD_LABEL = "sh.squads.nirvana-os.schedule";
export const SYSTEMD_UNIT = "nirvana-os-schedule";
export const CRON_MARK = "# nirvana-os schedule tick";
export const TASK_NAME = "\\Nirvana-OS\\Schedule tick";

/** The variables a timer passes on: the person's PATH (their runtimes' CLIs) and the folders Nirvana was told to use. */
const PASSED_ON = ["PATH", "LANG", "LC_ALL", "NIRVANA_HOME", "NIRVANA_SKILLS_DIR", "NIRVANA_JOB_DB", "SQUADS_DIR", "BUSINESSES_DIR", "BOTS_DIR", "MIND_CLONES_DIR", "NIRVANA_DEPS_DIR"];

export function tickEnvironment(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  return Object.fromEntries(PASSED_ON.filter(name => env[name]).map(name => [name, env[name]!]));
}

type Run = (command: string, args: string[], input?: string) => { status: number | null; stdout: string; stderr: string };

const run: Run = (command, args, input) => {
  const r = spawnSync(command, args, { encoding: "utf8", input, windowsHide: true, timeout: 30_000 });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? (r.error?.message ?? "") };
};

/** Which timer this computer uses. */
export function systemKind(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exec: Run = run): SystemKind {
  const asked = (env.NIRVANA_SCHEDULE_SYSTEM ?? "").trim().toLowerCase();
  if (["launchd", "systemd", "cron", "schtasks", "off"].includes(asked)) return asked as SystemKind;
  if (env.NODE_ENV === "test") return "off";
  if (platform === "darwin") return "launchd";
  if (platform === "win32") return "schtasks";
  if (exec("systemctl", ["--user", "show-environment"]).status === 0) return "systemd";
  if (exec("crontab", ["-l"]).status !== null) return "cron";
  return "off";
}

const xml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// ── the entries, as text ────────────────────────────────────────────────

export function launchdPlist(tick: TickCommand): string {
  const env = Object.entries(tick.env).map(([k, v]) => `\t\t<key>${xml(k)}</key>\n\t\t<string>${xml(v)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>Label</key>
\t<string>${LAUNCHD_LABEL}</string>
\t<key>ProgramArguments</key>
\t<array>
${[tick.bun, ...tick.args].map((word) => `\t\t<string>${xml(word)}</string>`).join("\n")}
\t</array>
\t<key>StartInterval</key>
\t<integer>60</integer>
\t<key>RunAtLoad</key>
\t<true/>
\t<key>ProcessType</key>
\t<string>Standard</string>
\t<key>AbandonProcessGroup</key>
\t<true/>
\t<key>EnvironmentVariables</key>
\t<dict>
${env}
\t</dict>
\t<key>StandardOutPath</key>
\t<string>${xml(tick.log)}</string>
\t<key>StandardErrorPath</key>
\t<string>${xml(tick.log)}</string>
</dict>
</plist>
`;
}

/** systemd quotes a value with spaces in double quotes, and a % as %%. */
const unitWord = (text: string) => `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/%/g, "%%")}"`;

export function systemdUnits(tick: TickCommand): { service: string; timer: string } {
  const env = Object.entries(tick.env).map(([k, v]) => `Environment=${unitWord(`${k}=${v}`)}`).join("\n");
  return {
    service: `[Unit]
Description=Nirvana-OS: start the scheduled work that is due

[Service]
Type=oneshot
ExecStart=${[tick.bun, ...tick.args].map(unitWord).join(" ")}
${env}
StandardOutput=append:${tick.log}
StandardError=append:${tick.log}
# The work a tick starts goes on after the tick ends.
KillMode=process
`,
    timer: `[Unit]
Description=Nirvana-OS: look for scheduled work every minute

[Timer]
OnCalendar=*-*-* *:*:00
AccuracySec=1s
Persistent=true

[Install]
WantedBy=timers.target
`,
  };
}

const shellWord = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

export function cronLine(tick: TickCommand): string {
  const env = Object.entries(tick.env).map(([k, v]) => `${k}=${shellWord(v)}`).join(" ");
  return `* * * * * ${env ? `${env} ` : ""}${[tick.bun, ...tick.args].map(shellWord).join(" ")} >> ${shellWord(tick.log)} 2>&1 ${CRON_MARK}`;
}

/**
 * A Task Scheduler task, as the XML `schtasks /Create /XML` reads. conhost runs bun headless, so no console
 * window opens every minute; the task runs only while the person is signed in, with their own rights.
 */
export function taskXml(tick: TickCommand, now: Date = new Date()): string {
  const start = new Date(now.getTime() - (now.getTime() % 60_000)).toISOString().replace(/\.\d+Z$/, "");
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>Nirvana-OS: start the scheduled work that is due.</Description>
  </RegistrationInfo>
  <Triggers>
    <TimeTrigger>
      <StartBoundary>${start}</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT1M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT10M</ExecutionTimeLimit>
    <Hidden>true</Hidden>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>conhost.exe</Command>
      <Arguments>${xml(`--headless ${[tick.bun, ...tick.args].map((word) => `"${word}"`).join(" ")}`)}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

// ── installing, checking, removing ──────────────────────────────────────

const launchdFile = () => path.join(os.homedir(), "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
const systemdDir = () => path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "systemd", "user");
const uid = () => (typeof process.getuid === "function" ? process.getuid() : 0);
const userName = () => os.userInfo().username;

/** Where logind marks each user whose manager stays up with no session: one empty file per user name. */
export const LINGER_DIR = "/var/lib/systemd/linger";

/** Read from logind's own file, which works with no session open, where `loginctl show-user` fails. */
const lingers = (dir: string) => fs.existsSync(path.join(dir, userName()));

const lingerNote = () =>
  `the timer runs only while ${userName()} is signed in: it stops with the last session. Run once: sudo loginctl enable-linger ${userName()}`;

/** Write a file only when its text changes; true when it did. */
function writeIfChanged(file: string, text: string): boolean {
  try { if (fs.readFileSync(file, "utf8") === text) return false; } catch { /* not there yet */ }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, "utf8");
  return true;
}

export function systemStatus(kind: SystemKind = systemKind(), exec: Run = run, lingerDir: string = LINGER_DIR): SystemStatus {
  switch (kind) {
    case "off":
      return { kind, installed: false, where: null, note: "no system timer: schedules come due while an app that ticks is open, or with nrv schedule tick" };
    case "launchd":
      return { kind, installed: fs.existsSync(launchdFile()) && exec("launchctl", ["print", `gui/${uid()}/${LAUNCHD_LABEL}`]).status === 0, where: launchdFile() };
    case "systemd": {
      const timer = path.join(systemdDir(), `${SYSTEMD_UNIT}.timer`);
      const installed = fs.existsSync(timer) && exec("systemctl", ["--user", "is-enabled", `${SYSTEMD_UNIT}.timer`]).status === 0;
      const lingering = lingers(lingerDir);
      return { kind, installed, where: timer, lingering, ...(lingering ? {} : { note: lingerNote() }) };
    }
    case "cron": {
      const listed = exec("crontab", ["-l"]);
      return { kind, installed: listed.status === 0 && listed.stdout.includes(CRON_MARK), where: "crontab" };
    }
    case "schtasks":
      return { kind, installed: exec("schtasks", ["/Query", "/TN", TASK_NAME]).status === 0, where: TASK_NAME };
  }
}

/** Put the timer in place (again, when what it runs changed). Throws with the system's own words when it refuses. */
export function installSystem(tick: TickCommand, kind: SystemKind = systemKind(), exec: Run = run, lingerDir: string = LINGER_DIR): SystemStatus {
  const fail = (what: string, r: { stdout: string; stderr: string }) => {
    throw new Error(`${what}: ${(r.stderr || r.stdout).trim() || "it gave no reason"}`);
  };
  if (kind !== "off") fs.mkdirSync(path.dirname(tick.log), { recursive: true });
  switch (kind) {
    case "off":
      break;
    case "launchd": {
      const file = launchdFile();
      const changed = writeIfChanged(file, launchdPlist(tick));
      const target = `gui/${uid()}/${LAUNCHD_LABEL}`;
      const loaded = exec("launchctl", ["print", target]).status === 0;
      if (changed || !loaded) {
        if (loaded) exec("launchctl", ["bootout", target]);
        const r = exec("launchctl", ["bootstrap", `gui/${uid()}`, file]);
        if (r.status !== 0) fail("launchctl could not load the schedule timer", r);
      }
      break;
    }
    case "systemd": {
      const units = systemdUnits(tick);
      writeIfChanged(path.join(systemdDir(), `${SYSTEMD_UNIT}.service`), units.service);
      writeIfChanged(path.join(systemdDir(), `${SYSTEMD_UNIT}.timer`), units.timer);
      exec("systemctl", ["--user", "daemon-reload"]);
      const r = exec("systemctl", ["--user", "enable", "--now", `${SYSTEMD_UNIT}.timer`]);
      if (r.status !== 0) fail("systemctl could not start the schedule timer", r);
      // Keep the user manager up after the last session, so the timer fires with nobody signed in. This works
      // as root and where the server's policy allows it; a refusal is not an error, and the status says what
      // is missing. Never through sudo.
      if (!lingers(lingerDir)) exec("loginctl", ["enable-linger", userName()]);
      break;
    }
    case "cron": {
      const listed = exec("crontab", ["-l"]);
      const kept = (listed.status === 0 ? listed.stdout : "").split("\n").filter(line => line && !line.includes(CRON_MARK));
      const r = exec("crontab", ["-"], [...kept, cronLine(tick), ""].join("\n"));
      if (r.status !== 0) fail("crontab could not take the schedule line", r);
      break;
    }
    case "schtasks": {
      // schtasks reads its XML as UTF-16.
      const file = path.join(path.dirname(tick.log), "schedule-task.xml");
      fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(taskXml(tick), "utf16le")]));
      const r = exec("schtasks", ["/Create", "/TN", TASK_NAME, "/XML", file, "/F"]);
      if (r.status !== 0) fail("Task Scheduler could not take the schedule task", r);
      break;
    }
  }
  return systemStatus(kind, exec, lingerDir);
}

/**
 * Take the timer away. Nothing that is not there is an error. `agentFile` is where the LaunchAgent is written
 * (a test names one of its own).
 */
export function removeSystem(kind: SystemKind = systemKind(), exec: Run = run, agentFile: string = launchdFile()): SystemStatus {
  switch (kind) {
    case "off":
      break;
    case "launchd":
      // The file goes first. The tick that finds no schedule left runs inside the agent, and the bootout ends it:
      // a file left behind would be loaded again at the next login.
      fs.rmSync(agentFile, { force: true });
      exec("launchctl", ["bootout", `gui/${uid()}/${LAUNCHD_LABEL}`]);
      break;
    case "systemd":
      exec("systemctl", ["--user", "disable", "--now", `${SYSTEMD_UNIT}.timer`]);
      for (const ext of ["timer", "service"]) fs.rmSync(path.join(systemdDir(), `${SYSTEMD_UNIT}.${ext}`), { force: true });
      exec("systemctl", ["--user", "daemon-reload"]);
      break;
    case "cron": {
      const listed = exec("crontab", ["-l"]);
      if (listed.status === 0 && listed.stdout.includes(CRON_MARK)) {
        exec("crontab", ["-"], `${listed.stdout.split("\n").filter(line => line && !line.includes(CRON_MARK)).join("\n")}\n`);
      }
      break;
    }
    case "schtasks":
      exec("schtasks", ["/Delete", "/TN", TASK_NAME, "/F"]);
      break;
  }
  return systemStatus(kind, exec);
}

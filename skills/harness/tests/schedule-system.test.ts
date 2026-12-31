// schedule-system.test.ts — 0.19.12: the computer's own timer for `nrv schedule tick`;
// 0.19.23: a systemd timer that needs lingering to fire with nobody signed in.
//
// The entries are text, checked here as text; the commands that load them are
// a stand-in that records them. Under `bun test` the timer is off unless a test
// names one, so nothing here, or anywhere in the suite, loads anything into the
// person's launchd, systemd, crontab or Task Scheduler.
import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CRON_MARK, cronLine, installSystem, LAUNCHD_LABEL, launchdPlist, removeSystem, systemdUnits, systemKind, systemStatus, taskXml, tickEnvironment,
  type TickCommand,
} from "../lib/schedule-system.ts";

const TICK: TickCommand = {
  bun: "/Users/ana/.bun/bin/bun",
  args: ["--config=/Users/ana/.nirvana/skills/_shared/boot/bunfig.toml", "/Users/ana/.nirvana/skills/harness/scripts/schedule.ts", "tick"],
  env: { PATH: "/Users/ana/.local/bin:/usr/bin", NIRVANA_HOME: "/Users/ana & co" },
  log: "/Users/ana/.nirvana/state/schedule.log",
};

describe("which timer", () => {
  test("follows the system, a setting, and is off under bun test", () => {
    const never = () => ({ status: 1, stdout: "", stderr: "" });
    expect(systemKind({ NODE_ENV: "test" }, "darwin", never)).toBe("off");
    expect(systemKind({ NODE_ENV: "test", NIRVANA_SCHEDULE_SYSTEM: "launchd" }, "linux", never)).toBe("launchd");
    expect(systemKind({}, "darwin", never)).toBe("launchd");
    expect(systemKind({}, "win32", never)).toBe("schtasks");
    expect(systemKind({ NIRVANA_SCHEDULE_SYSTEM: "off" }, "darwin", never)).toBe("off");
    expect(systemKind({}, "linux", (cmd) => ({ status: cmd === "systemctl" ? 0 : 1, stdout: "", stderr: "" }))).toBe("systemd");
    expect(systemKind({}, "linux", (cmd) => ({ status: cmd === "crontab" ? 1 : null, stdout: "", stderr: "" }))).toBe("cron");
    expect(systemKind({}, "linux", () => ({ status: null, stdout: "", stderr: "" }))).toBe("off");
    expect(systemKind()).toBe("off");
  });

  test("passes on the PATH and Nirvana's folders, nothing else", () => {
    expect(tickEnvironment({ PATH: "/bin", NIRVANA_HOME: "/h", NIRVANA_JOB_ID: "job-x", ANTHROPIC_API_KEY: "secret", BOTS_DIR: "/b" }))
      .toEqual({ PATH: "/bin", NIRVANA_HOME: "/h", BOTS_DIR: "/b" });
  });
});

describe("the entries", () => {
  test("launchd: every minute and at load, its children left alone, the environment escaped", () => {
    const plist = launchdPlist(TICK);
    expect(plist).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(plist).toContain("<string>/Users/ana/.bun/bin/bun</string>\n\t\t<string>--config=/Users/ana/.nirvana/skills/_shared/boot/bunfig.toml</string>\n\t\t<string>/Users/ana/.nirvana/skills/harness/scripts/schedule.ts</string>\n\t\t<string>tick</string>");
    expect(plist).toContain("<key>StartInterval</key>\n\t<integer>60</integer>");
    expect(plist).toContain("<key>AbandonProcessGroup</key>\n\t<true/>");
    expect(plist).toContain("<string>/Users/ana &amp; co</string>");
    expect(plist).not.toContain("Background");
  });

  test("systemd: a oneshot service whose work outlives it, and a persistent timer on each minute", () => {
    const { service, timer } = systemdUnits(TICK);
    expect(service).toContain('ExecStart="/Users/ana/.bun/bin/bun" "--config=/Users/ana/.nirvana/skills/_shared/boot/bunfig.toml" "/Users/ana/.nirvana/skills/harness/scripts/schedule.ts" "tick"');
    expect(service).toContain("KillMode=process");
    expect(service).toContain('Environment="NIRVANA_HOME=/Users/ana & co"');
    expect(timer).toContain("OnCalendar=*-*-* *:*:00");
    expect(timer).toContain("Persistent=true");
  });

  test("cron: one marked line, quoted for the shell", () => {
    const line = cronLine({ ...TICK, env: { PATH: "/usr/bin", NIRVANA_HOME: "/home/o'neil" } });
    expect(line.startsWith("* * * * * PATH='/usr/bin' NIRVANA_HOME='/home/o'\\''neil' '/Users/ana/.bun/bin/bun'")).toBe(true);
    expect(line.endsWith(CRON_MARK)).toBe(true);
  });

  test("Task Scheduler: every minute, headless, only while the person is signed in, with their rights", () => {
    const task = taskXml(TICK, new Date("2026-12-04T13:00:27.500Z"));
    expect(task).toContain("<StartBoundary>2026-12-04T13:00:00</StartBoundary>");
    expect(task).toContain("<Interval>PT1M</Interval>");
    expect(task).toContain("<Command>conhost.exe</Command>");
    expect(task).toContain("<Arguments>--headless &quot;/Users/ana/.bun/bin/bun&quot; &quot;--config=/Users/ana/.nirvana/skills/_shared/boot/bunfig.toml&quot; &quot;/Users/ana/.nirvana/skills/harness/scripts/schedule.ts&quot; &quot;tick&quot;</Arguments>");
    expect(task).toContain("<LogonType>InteractiveToken</LogonType>");
    expect(task).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
  });
});

describe("installing", () => {
  test("off touches nothing", () => {
    const calls: string[] = [];
    const exec = (cmd: string) => { calls.push(cmd); return { status: 0, stdout: "", stderr: "" }; };
    expect(installSystem(TICK, "off", exec)).toMatchObject({ kind: "off", installed: false });
    expect(removeSystem("off", exec)).toMatchObject({ kind: "off", installed: false });
    expect(systemStatus("off", exec).note).toContain("nrv schedule tick");
    expect(calls).toEqual([]);
  });

  test("cron keeps the person's own lines and replaces only its own", () => {
    let table = "0 3 * * * /usr/local/bin/backup\n* * * * * old " + CRON_MARK + "\n";
    const exec = (cmd: string, args: string[], input?: string) => {
      if (cmd === "crontab" && args[0] === "-l") return { status: 0, stdout: table, stderr: "" };
      if (cmd === "crontab" && args[0] === "-") { table = input ?? ""; return { status: 0, stdout: "", stderr: "" }; }
      return { status: 1, stdout: "", stderr: "" };
    };
    const tick = { ...TICK, log: `${process.env.TMPDIR ?? "/tmp"}/nrv-schedule-test/schedule.log` };
    expect(installSystem(tick, "cron", exec).installed).toBe(true);
    expect(table.split("\n").filter(Boolean)).toEqual(["0 3 * * * /usr/local/bin/backup", cronLine(tick)]);
    expect(removeSystem("cron", exec).installed).toBe(false);
    expect(table).toBe("0 3 * * * /usr/local/bin/backup\n");
  });

  test("launchd: the file goes before the bootout, which ends a tick that removes its own agent", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-schedule-agent-"));
    const file = path.join(dir, `${LAUNCHD_LABEL}.plist`);
    fs.writeFileSync(file, launchdPlist(TICK));
    const exec = (cmd: string, args: string[]) => {
      // The tick runs inside the agent: launchd ends it here, and nothing after this line runs.
      if (cmd === "launchctl" && args[0] === "bootout") throw new Error("ended by launchd");
      return { status: 1, stdout: "", stderr: "" };
    };
    try {
      expect(() => removeSystem("launchd", exec, file)).toThrow("ended by launchd");
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a refusal comes back in the system's own words", () => {
    const exec = (cmd: string, args: string[]) => ({ status: args[0] === "-l" ? 0 : 1, stdout: "", stderr: cmd === "crontab" ? "crontab: not allowed" : "" });
    const tick = { ...TICK, log: `${process.env.TMPDIR ?? "/tmp"}/nrv-schedule-test/schedule.log` };
    expect(() => installSystem(tick, "cron", exec)).toThrow("crontab could not take the schedule line: crontab: not allowed");
  });
});

describe("systemd lingering", () => {
  const tick = { ...TICK, log: `${process.env.TMPDIR ?? "/tmp"}/nrv-schedule-test/schedule.log` };
  const user = os.userInfo().username;
  const withLingerDir = (body: (dir: string) => void) => {
    // The unit files go to a folder of the test's own, never the person's ~/.config.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-linger-"));
    const xdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = path.join(dir, "config");
    try { body(dir); } finally {
      if (xdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = xdg;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  test("off: the status says so and names the command", () => withLingerDir(dir => {
    const status = systemStatus("systemd", () => ({ status: 1, stdout: "", stderr: "" }), dir);
    expect(status.lingering).toBe(false);
    expect(status.note).toContain(`sudo loginctl enable-linger ${user}`);
  }));

  test("install tries loginctl enable-linger, and a refusal is not an error", () => withLingerDir(dir => {
    const calls: string[] = [];
    const exec = (cmd: string, args: string[]) => {
      calls.push(`${cmd} ${args.join(" ")}`);
      if (cmd === "loginctl") return { status: 1, stdout: "", stderr: "Could not enable linger: Access denied" };
      return { status: 0, stdout: "", stderr: "" };
    };
    const status = installSystem(tick, "systemd", exec, dir);
    expect(calls).toContain(`loginctl enable-linger ${user}`);
    expect(calls.some(c => c.startsWith("sudo"))).toBe(false);
    expect(status.lingering).toBe(false);
    expect(status.note).toContain("enable-linger");
  }));

  test("on: nothing is tried and no note", () => withLingerDir(dir => {
    fs.writeFileSync(path.join(dir, user), "");
    const calls: string[] = [];
    const exec = (cmd: string, args: string[]) => { calls.push(`${cmd} ${args.join(" ")}`); return { status: 0, stdout: "", stderr: "" }; };
    const status = installSystem(tick, "systemd", exec, dir);
    expect(calls.some(c => c.startsWith("loginctl"))).toBe(false);
    expect(status.lingering).toBe(true);
    expect(status.note).toBeUndefined();
  }));
});

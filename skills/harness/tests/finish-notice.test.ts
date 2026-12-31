// finish-notice.test.ts — the command each platform runs for the end-of-run
// notice, and when the notice stays off. Nothing here spawns it.
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { finishNoticeCommand, finishNoticeEnabled } from "../lib/finish-notice.ts";
import { suppressed } from "../lib/os-notify.ts";
import { ensureNoticeApp, NOTICE_APP_SOURCE, NOTICE_BUNDLE_ID, osascriptArgs } from "../lib/mac-notice.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const TITLE = 'Nirvana-OS: 20261113-site"; rm -rf $HOME delivered';
const BODY = "C:\\Users\\Ana Souza\\outputs\\20261113-site\\deliverables";

describe("finishNoticeCommand", () => {
  test("macOS: Nirvana's own app gets the title, the body and the folder a click opens, all as arguments", () => {
    const command = finishNoticeCommand("darwin", TITLE, BODY, "/work/deliverables")!;
    expect(command.cmd).toBe(process.execPath);
    expect(command.args.slice(0, ENGINE_BUN_ARGS.length)).toEqual(ENGINE_BUN_ARGS);
    expect(path.basename(command.args[ENGINE_BUN_ARGS.length])).toBe("mac-notice.ts");
    expect(command.args.slice(ENGINE_BUN_ARGS.length + 1)).toEqual([TITLE, BODY, "/work/deliverables"]);
    expect(finishNoticeCommand("darwin", TITLE, BODY)!.args.slice(ENGINE_BUN_ARGS.length + 1)).toEqual([TITLE, BODY]);
  });

  test("macOS: the old way reads the title and the body from argv, never from the script", () => {
    const args = osascriptArgs(TITLE, BODY);
    expect(args.slice(-2)).toEqual([TITLE, BODY]);
    const script = args.slice(0, -2);
    expect(script.filter((arg) => arg === "-e").length).toBe(3);
    expect(script.join(" ")).not.toContain("rm -rf");
    expect(script).toContain("display notification (item 2 of argv) with title (item 1 of argv)");
  });

  test("Windows: PowerShell reads both from the environment, never from the command", () => {
    const command = finishNoticeCommand("win32", TITLE, BODY)!;
    expect(command.cmd).toBe("powershell.exe");
    expect(command.env).toEqual({ NIRVANA_NOTICE_TITLE: TITLE, NIRVANA_NOTICE_BODY: BODY });
    expect(command.args.slice(0, 5)).toEqual(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command"]);
    const script = command.args[5];
    expect(script).toContain("System.Windows.Forms.NotifyIcon");
    expect(script).toContain("$env:NIRVANA_NOTICE_TITLE");
    expect(script).not.toContain("rm -rf");
    expect(script).not.toContain("Ana Souza");
  });

  test("Linux: notify-send takes both as arguments after --", () => {
    expect(finishNoticeCommand("linux", TITLE, BODY)).toEqual({ cmd: "notify-send", args: ["--", TITLE, BODY] });
  });

  test("a platform with no notifier gets no command", () => {
    expect(finishNoticeCommand("freebsd", TITLE, BODY)).toBeNull();
  });

  test("control characters and length are bounded", () => {
    const command = finishNoticeCommand("linux", "a\nb\u0007c", "x".repeat(500))!;
    expect(command.args[1]).toBe("a b c");
    expect(command.args[2].length).toBe(240);
  });
});

describe("the notice app of macOS", () => {
  test("a click shows the folder in Finder and never opens it as a document or a program", () => {
    expect(NOTICE_APP_SOURCE).toContain("selectFileInFileViewerRootedAtPath");
    expect(NOTICE_APP_SOURCE).not.toMatch(/openURL|openFile|launchApplication/);
  });

  test("it ends on its own: once none of its notices is left, and after 12 hours in any case", () => {
    const idleAt = (minutes: number, left: number) => {
      const said = { ended: false, opened: [] as string[] };
      // `count` is text, as macOS's script language gives a 64-bit number.
      const notice = { userInfo: { folder: "/work" }, actualDeliveryDate: { compare: () => 0 } };
      const center = { deliveredNotifications: Object.assign(Array.from({ length: left }, () => notice), { count: String(left) }), removeDeliveredNotification: () => {} };
      const $ = Object.assign(() => null, {
        NSUserDefaults: { standardUserDefaults: {} }, NirvanaNotice: { alloc: { init: {} } },
        NSUserNotificationCenter: { defaultUserNotificationCenter: center },
        NSWorkspace: { sharedWorkspace: { selectFileInFileViewerRootedAtPath: () => { said.opened.push("folder"); } } },
        NSProcessInfo: { processInfo: { processIdentifier: 1, arguments: ["applet"] } },
        NSBundle: { mainBundle: { bundleIdentifier: "x" } }, NSRunningApplication: { runningApplicationsWithBundleIdentifier: () => [] },
        NSApplication: { sharedApplication: { terminate: () => { said.ended = true; } } },
      });
      const ObjC = { import: () => {}, registerSubclass: () => {}, unwrap: (x: unknown) => x, deepUnwrap: (x: unknown) => x };
      let now = 0;
      const { run, idle } = new Function("ObjC", "$", "Date", `${NOTICE_APP_SOURCE}; return { run, idle };`)(ObjC, $, { now: () => now });
      run();
      now = minutes * 60_000;
      idle();
      return said;
    };
    expect(idleAt(0.01, 0)).toEqual({ ended: false, opened: [] });
    expect(idleAt(1, 0)).toEqual({ ended: true, opened: [] });
    // Started by a click on a notice of an app that had closed: the newest one's folder, once.
    expect(idleAt(0.1, 2)).toEqual({ ended: false, opened: ["folder"] });
    expect(idleAt(60, 2).ended).toBe(false);
    expect(idleAt(13 * 60, 2).ended).toBe(true);
  });

  test.skipIf(process.platform !== "darwin")("is built once, signed, under Nirvana's own name, and built again only when it changes", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-notice-"));
    try {
      const app = ensureNoticeApp(dir)!;
      expect(app).toBe(path.join(dir, "Nirvana.app"));
      const plist = JSON.parse(spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path.join(app, "Contents", "Info.plist")], { encoding: "utf8" }).stdout);
      expect(plist).toMatchObject({ CFBundleIdentifier: NOTICE_BUNDLE_ID, CFBundleName: "Nirvana", LSUIElement: true, OSAAppletStayOpen: true });
      expect(spawnSync("/usr/bin/codesign", ["--verify", "--strict", app]).status).toBe(0);
      expect(fs.readdirSync(dir).sort()).toEqual(["Nirvana.app", "built-from"]);
      const made = fs.statSync(app).ino;
      expect(ensureNoticeApp(dir)).toBe(app);
      expect(fs.statSync(app).ino).toBe(made);
      fs.writeFileSync(path.join(dir, "built-from"), "another version");
      ensureNoticeApp(dir);
      expect(fs.statSync(app).ino).not.toBe(made);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 30_000);
});

describe("finishNoticeEnabled", () => {
  const layers = { NIRVANA_HOME: "/nonexistent-nirvana-home", NIRVANA_PROJECT_ROOT: "/nonexistent-nirvana-project" };
  test("on by default", () => {
    expect(finishNoticeEnabled({ ...layers })).toBe(true);
  });
  test("off when notify.on_finish is off", () => {
    expect(finishNoticeEnabled({ ...layers, NIRVANA_NOTIFY_ON_FINISH: "off" })).toBe(false);
  });
  test("off for a nested dispatch", () => {
    expect(finishNoticeEnabled({ ...layers, NIRVANA_DISPATCH_DEPTH: "1" })).toBe(false);
  });
  test("off under a test run, whose spawned dispatches may carry no NIRVANA_ variable", () => {
    expect(finishNoticeEnabled({ ...layers, NODE_ENV: "test" })).toBe(false);
  });
  test("off with NIRVANA_NO_DESKTOP_NOTIFY, as every other notice", () => {
    expect(finishNoticeEnabled({ ...layers, NIRVANA_NO_DESKTOP_NOTIFY: "1" })).toBe(false);
  });
  test("the other notices stay off under a test run too, with no variable of their own", () => {
    expect(suppressed({ NODE_ENV: "test" })).toBe(true);
    expect(suppressed({ NIRVANA_NO_DESKTOP_NOTIFY: "1" })).toBe(true);
    expect(suppressed({})).toBe(false);
  });
  test("the test preload switches it off for the suite", () => {
    expect(process.env.NIRVANA_NOTIFY_ON_FINISH).toBe("off");
    expect(finishNoticeEnabled()).toBe(false);
  });
});

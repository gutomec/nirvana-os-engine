// mac-notice.ts — a notice on macOS, from a small app of Nirvana's own.
//
// `osascript -e 'display notification …'` shows a notice that belongs to Script Editor, so a click on it opens that
// program. This one belongs to Nirvana, and a click opens the folder of the work in Finder. The app is built on the
// machine, once, with what every Mac has (osacompile, sips, plutil, codesign), in the engine's own state folder.
//
// macOS asks the person once whether Nirvana may show notices, so the first one also goes the old way: none is lost
// while they read the question. Whether a notice was really shown cannot be asked here: macOS 27 says no of the ones
// on the screen too (`presented`), and the newer API answers on another thread, which ends a script's app.
//
// Run as a program: `bun mac-notice.ts <title> <body> [folder]`. The text reaches the app as arguments, never as script.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

const SELF = fileURLToPath(import.meta.url);
const ICON = path.join(path.dirname(SELF), "..", "assets", "notice-icon.png");
export const NOTICE_BUNDLE_ID = "sh.squads.nirvana.notices";

/** The old way: the text is read from argv. */
const OSASCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];
export const osascriptArgs = (title: string, body: string): string[] => [...OSASCRIPT.flatMap(line => ["-e", line]), title, body];

/** The app. macOS hands a click to an app that is already open; the click that has to start the app never reaches its
 *  script. So the app stays, unseen, while one of its notices is still in Notification Center (12 hours at most), one
 *  at a time, and a start with no notice to show is a click on an app that had closed: it opens the newest one's folder. */
export const NOTICE_APP_SOURCE = `ObjC.import("AppKit");
const kept = $.NSUserDefaults.standardUserDefaults;
const startedAt = Date.now();
let late = false;
const open = notice => {
  const info = ObjC.deepUnwrap(notice.userInfo) || {};
  if (info.folder) $.NSWorkspace.sharedWorkspace.selectFileInFileViewerRootedAtPath($(), $(info.folder));
  center.removeDeliveredNotification(notice);
};
ObjC.registerSubclass({
  name: "NirvanaNotice",
  protocols: ["NSUserNotificationCenterDelegate"],
  methods: {
    "userNotificationCenter:didActivateNotification:": { types: ["void", ["id", "id"]], implementation: (c, notice) => { late = false; open(notice); } },
    "userNotificationCenter:shouldPresentNotification:": { types: ["bool", ["id", "id"]], implementation: () => true },
  },
});
const delegate = $.NirvanaNotice.alloc.init;
const center = $.NSUserNotificationCenter.defaultUserNotificationCenter;
center.delegate = delegate;
const inCenter = () => ObjC.unwrap(center.deliveredNotifications).sort((a, b) => a.actualDeliveryDate.compare(b.actualDeliveryDate));
function run() {
  const me = $.NSProcessInfo.processInfo.processIdentifier;
  for (const other of ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier($.NSBundle.mainBundle.bundleIdentifier))) {
    if (other.processIdentifier !== me) other.terminate;
  }
  const args = ObjC.deepUnwrap($.NSProcessInfo.processInfo.arguments);
  const at = args.indexOf("--notice");
  if (at < 0) { late = true; return; }
  const [title, body, folder] = args.slice(at + 1);
  const notice = $.NSUserNotification.alloc.init;
  notice.title = title;
  notice.informativeText = body;
  if (folder) notice.userInfo = $({ folder: folder });
  center.deliverNotification(notice);
  if (kept.boolForKey("asked")) return;
  kept.setBoolForKey(true, "asked");
  $.NSTask.launchedTaskWithLaunchPathArguments("/usr/bin/osascript", $(${JSON.stringify(OSASCRIPT.flatMap(line => ["-e", line]))}.concat([title, body])));
}
function idle() {
  const age = Date.now() - startedAt;
  if (age < 2000) return 2;
  if (late) { late = false; const all = inCenter(); if (all.length) open(all[all.length - 1]); }
  if (age > 12 * 3600000 || (age > 20000 && !Number(center.deliveredNotifications.count))) $.NSApplication.sharedApplication.terminate($());
  return 10;
}
`;

export const noticeAppDir = (env: NodeJS.ProcessEnv = process.env): string =>
  path.join(env.NIRVANA_HOME || os.homedir(), ".nirvana", "state", "notice");

function run(cmd: string, args: string[]): boolean {
  return spawnSync(cmd, args, { stdio: "ignore", timeout: 20_000 }).status === 0;
}

/** The app's path, built when it is missing or this file changed; null when this Mac cannot build it. */
export function ensureNoticeApp(dir: string): string | null {
  const app = path.join(dir, "Nirvana.app");
  const stampFile = path.join(dir, "built-from");
  const icon = fs.existsSync(ICON) ? fs.readFileSync(ICON) : null;
  const stamp = createHash("sha256").update(NOTICE_BUNDLE_ID).update(NOTICE_APP_SOURCE).update(icon ?? "").digest("hex");
  try { if (fs.existsSync(app) && fs.readFileSync(stampFile, "utf8") === stamp) return app; } catch { /* built again below */ }
  let work: string | null = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    work = fs.mkdtempSync(path.join(dir, "build-"));
    const made = path.join(work, "Nirvana.app");
    const source = path.join(work, "notice.js");
    const plist = path.join(made, "Contents", "Info.plist");
    fs.writeFileSync(source, NOTICE_APP_SOURCE, "utf8");
    if (!run("/usr/bin/osacompile", ["-l", "JavaScript", "-s", "-o", made, source])) return null;
    for (const [key, type, value] of [["CFBundleIdentifier", "-string", NOTICE_BUNDLE_ID], ["CFBundleName", "-string", "Nirvana"], ["LSUIElement", "-bool", "true"]] as const) {
      if (!run("/usr/bin/plutil", ["-replace", key, type, value, plist])) return null;
    }
    // The icon is an ornament: without it the app keeps the system's own.
    if (icon && run("/usr/bin/sips", ["-s", "format", "icns", ICON, "--out", path.join(made, "Contents", "Resources", "applet.icns")])) {
      run("/usr/bin/plutil", ["-remove", "CFBundleIconName", plist]);
      fs.rmSync(path.join(made, "Contents", "Resources", "Assets.car"), { force: true });
    }
    if (!run("/usr/bin/codesign", ["--force", "-s", "-", made])) return null;
    fs.rmSync(app, { recursive: true, force: true });
    fs.renameSync(made, app);
    fs.writeFileSync(stampFile, stamp, "utf8");
    return app;
  } catch {
    return null;
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  }
}

/** The command that shows the notice. Building the app takes a second the first time, so it runs outside the caller. */
export function macNoticeCommand(title: string, body: string, folder?: string): { cmd: string; args: string[] } {
  return { cmd: process.execPath, args: [...ENGINE_BUN_ARGS, SELF, title, body, ...(folder ? [folder] : [])] };
}

if (import.meta.main) {
  const [title = "", body = "", folder = ""] = process.argv.slice(2);
  const opens = folder && path.isAbsolute(folder) && fs.existsSync(folder) ? [folder] : [];
  const app = ensureNoticeApp(noticeAppDir());
  // `-n`: a run of its own, so the arguments always reach it. `-g`: the person's window stays in front.
  if (!app || !run("/usr/bin/open", ["-n", "-g", app, "--args", "--notice", title, body, ...opens])) run("/usr/bin/osascript", osascriptArgs(title, body));
}

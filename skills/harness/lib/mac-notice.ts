// mac-notice.ts — a notice on macOS, from a small app of Nirvana's own.
//
// `osascript -e 'display notification …'` shows a notice that belongs to Script Editor, so a click on it opens that
// program. This one belongs to Nirvana, and a click opens the folder of the work in Finder. The app is built on the
// machine, once, with what every Mac has (osacompile, sips, plutil, codesign), in the engine's own state folder.
//
// macOS asks the person once whether Nirvana may show notices. Until the answer, the first ones also go the old way,
// so none is lost; after a few, silence is taken for a no.
//
// Run as a program: `bun mac-notice.ts <title> <body> [folder]`. The text reaches the app as arguments, never as script.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SELF = fileURLToPath(import.meta.url);
const ICON = path.join(path.dirname(SELF), "..", "assets", "notice-icon.png");
export const NOTICE_BUNDLE_ID = "sh.squads.nirvana.notice";

/** The old way: the text is read from argv. */
const OSASCRIPT = ["on run argv", "display notification (item 2 of argv) with title (item 1 of argv)", "end run"];
export const osascriptArgs = (title: string, body: string): string[] => [...OSASCRIPT.flatMap(line => ["-e", line]), title, body];

/** The app. A click starts it again, with no arguments, and macOS hands it the notice that was clicked. */
export const NOTICE_APP_SOURCE = `ObjC.import("AppKit");
const FIRST_NOTICES = 5;
const center = $.NSUserNotificationCenter.defaultUserNotificationCenter;
const kept = $.NSUserDefaults.standardUserDefaults;
const wait = seconds => $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(seconds));
ObjC.registerSubclass({
  name: "NirvanaNotice",
  protocols: ["NSUserNotificationCenterDelegate"],
  methods: {
    "userNotificationCenter:didActivateNotification:": { types: ["void", ["id", "id"]], implementation: (c, notice) => {
      const info = ObjC.deepUnwrap(notice.userInfo) || {};
      if (info.folder) $.NSWorkspace.sharedWorkspace.selectFileInFileViewerRootedAtPath($(), $(info.folder));
      c.removeDeliveredNotification(notice);
    } },
    "userNotificationCenter:shouldPresentNotification:": { types: ["bool", ["id", "id"]], implementation: () => true },
  },
});
const delegate = $.NirvanaNotice.alloc.init;
function run() {
  center.delegate = delegate;
  const args = ObjC.deepUnwrap($.NSProcessInfo.processInfo.arguments);
  const at = args.indexOf("--notice");
  if (at < 0) { wait(2); return; }
  const [title, body, folder] = args.slice(at + 1);
  const notice = $.NSUserNotification.alloc.init;
  notice.title = title;
  notice.informativeText = body;
  if (folder) notice.userInfo = $({ folder: folder });
  center.deliverNotification(notice);
  for (let i = 0; i < 6 && !shown(title); i++) wait(0.5);
  if (shown(title)) { kept.setBoolForKey(true, "shown"); return; }
  const tries = Number(kept.integerForKey("unseen"));
  if (kept.boolForKey("shown") || tries >= FIRST_NOTICES) return;
  kept.setIntegerForKey(tries + 1, "unseen");
  center.removeDeliveredNotification(notice);
  $.NSTask.launchedTaskWithLaunchPathArguments("/usr/bin/osascript", $(${JSON.stringify(OSASCRIPT.flatMap(line => ["-e", line]))}.concat([title, body])));
}
function shown(title) {
  const all = center.deliveredNotifications;
  for (let i = 0; i < all.count; i++) {
    const one = all.objectAtIndex(i);
    if (ObjC.unwrap(one.title) === title && one.presented) return true;
  }
  return false;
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
  const stamp = createHash("sha256").update(NOTICE_APP_SOURCE).update(icon ?? "").digest("hex");
  try { if (fs.existsSync(app) && fs.readFileSync(stampFile, "utf8") === stamp) return app; } catch { /* built again below */ }
  let work: string | null = null;
  try {
    fs.mkdirSync(dir, { recursive: true });
    work = fs.mkdtempSync(path.join(dir, "build-"));
    const made = path.join(work, "Nirvana.app");
    const source = path.join(work, "notice.js");
    const plist = path.join(made, "Contents", "Info.plist");
    fs.writeFileSync(source, NOTICE_APP_SOURCE, "utf8");
    if (!run("/usr/bin/osacompile", ["-l", "JavaScript", "-o", made, source])) return null;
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
  return { cmd: process.execPath, args: [SELF, title, body, ...(folder ? [folder] : [])] };
}

if (import.meta.main) {
  const [title = "", body = "", folder = ""] = process.argv.slice(2);
  const opens = folder && path.isAbsolute(folder) && fs.existsSync(folder) ? [folder] : [];
  const app = ensureNoticeApp(noticeAppDir());
  // `-n`: a run of its own, so the arguments always reach it. `-g`: the person's window stays in front.
  if (!app || !run("/usr/bin/open", ["-n", "-g", app, "--args", "--notice", title, body, ...opens])) run("/usr/bin/osascript", osascriptArgs(title, body));
}

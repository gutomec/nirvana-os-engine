// page-shots.ts — pictures of an HTML deliverable as a browser shows it, for
// the quality judge to look at.
//
// Read as text, a page says what it contains and never how it looks: a title
// over a picture, a button outside the screen, a blank section. The judge gets
// the pictures by path (media-ref.ts) beside the page, only where the person's
// choice of judgment includes looking (quality_gate.judge_enabled: visual or
// true, or --look on the run).
//
// They are the engine's own files, kept in a folder the caller names, never
// among the deliverables. No browser on the machine: no pictures, and the
// reason why, which whoever asked is told.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { findChrome } from "../../_shared/lib/find-chrome.ts";

/** A computer and a phone. A tall page is cut into pictures of `height`, from
 *  the top, at most `max`: one picture of a whole long page is too small to read. */
export const SHOTS: ReadonlyArray<{ name: string; width: number; height: number; max: number }> = [
  { name: "desktop", width: 1440, height: 1800, max: 3 },
  { name: "phone", width: 390, height: 1500, max: 2 },
];
/** Pages pictured in one judgment, in the order given; the rest are read as text. */
export const SHOT_PAGES_MAX = 12;
const PAGE_TIMEOUT_MS = 15_000;

export interface PageShots {
  /** The pictures of each page, top to bottom, the computer's first. */
  shots: Map<string, string[]>;
  /** Why some page, or every page, has no picture. */
  missing?: string;
}

/** Takes the pictures of `pages` into `outDir`. Never throws: a page that could
 *  not be pictured is left out and `missing` says why. */
export async function shootPages(pages: readonly string[], outDir: string): Promise<PageShots> {
  const shots = new Map<string, string[]>();
  if (!pages.length) return { shots };
  const executable = findChrome();
  if (!executable) return { shots, missing: "no Chromium-family browser on this machine" };
  let missing = pages.length > SHOT_PAGES_MAX ? `only the first ${SHOT_PAGES_MAX} of ${pages.length} pages were pictured` : "";
  let browser: Browser | null = null;
  try {
    fs.mkdirSync(outDir, { recursive: true });
    browser = await openBrowser(executable);
    for (const file of pages.slice(0, SHOT_PAGES_MAX)) {
      try { shots.set(file, await shootPage(browser, file, outDir)); }
      catch (error) { missing ||= `${path.basename(file)} could not be rendered (${(error as Error).message.split("\n")[0]})`; }
    }
  } catch (error) {
    missing ||= `the browser could not start (${(error as Error).message.split("\n")[0]})`;
  } finally {
    await browser?.close();
  }
  return { shots, ...(missing ? { missing } : {}) };
}

// ── the browser ─────────────────────────────────────────────────────────────
//
// The machine's own browser, with no window and a profile of its own, spoken to
// over its debugging socket. No package is needed: puppeteer-core is in the
// shared store only of those who installed a squad that asks for it.

interface Browser {
  send: (method: string, params?: object, session?: string) => Promise<any>;
  /** The next event of that name in that session, or nothing within the time. */
  event: (name: string, session: string, withinMs: number) => Promise<void>;
  close: () => Promise<void>;
}

const within = <T>(work: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took more than ${ms / 1000} s`)), ms); })]).finally(() => clearTimeout(timer));
};

async function openBrowser(executable: string): Promise<Browser> {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-shots-profile-"));
  const child = spawn(executable, ["--headless=new", "--remote-debugging-port=0", `--user-data-dir=${profile}`, "--no-first-run", "--no-default-browser-check", "--hide-scrollbars", "--mute-audio", "--disable-extensions",
    // The pages need no saved password: the person's keychain is never asked for, nor its window shown.
    "--use-mock-keychain", "--password-store=basic",
    // Nothing is fetched for the browser itself: its component updates leave folders of their own in the system's temporary one.
    "--disable-component-update", "--disable-background-networking",
    // A container has no user namespace for the sandbox; the pages are the run's own files.
    ...(process.platform === "linux" ? ["--no-sandbox", "--disable-dev-shm-usage"] : []), "about:blank"], { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
  const gone = new Promise<void>((resolve) => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  const end = async () => {
    await Promise.race([gone, new Promise((r) => setTimeout(r, 3_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
    await Promise.race([gone, new Promise((r) => setTimeout(r, 1_000))]);
    // Its child processes write in the profile until they end, a moment after it.
    for (let attempt = 0; attempt < 20; attempt++) {
      try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ }
      await new Promise((r) => setTimeout(r, 50));
      if (!fs.existsSync(profile)) return;
    }
  };
  try {
    const address = await within(new Promise<string>((resolve, reject) => {
      let said = "";
      child.stderr!.on("data", (chunk) => { said += chunk; const found = /DevTools listening on (ws:\/\/\S+)/.exec(said); if (found) resolve(found[1]); });
      child.once("error", reject);
      child.once("exit", (code) => reject(new Error(`it ended with code ${code}`)));
    }), PAGE_TIMEOUT_MS, "starting");
    const socket = new WebSocket(address);
    await within(new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = () => reject(new Error("its socket did not open")); }), PAGE_TIMEOUT_MS, "connecting");
    const asked = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const waiting: Array<{ name: string; session: string; resolve: () => void }> = [];
    let id = 0;
    socket.onmessage = (message) => {
      const m = JSON.parse(String(message.data));
      const call = asked.get(m.id);
      if (call) { asked.delete(m.id); if (m.error) call.reject(new Error(m.error.message)); else call.resolve(m.result); return; }
      for (const w of waiting.filter((x) => x.name === m.method && x.session === m.sessionId)) { waiting.splice(waiting.indexOf(w), 1); w.resolve(); }
    };
    socket.onclose = () => { for (const call of asked.values()) call.reject(new Error("the browser closed")); asked.clear(); };
    const send: Browser["send"] = (method, params = {}, session) => within(new Promise((resolve, reject) => {
      asked.set(++id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params, ...(session ? { sessionId: session } : {}) }));
    }), PAGE_TIMEOUT_MS * 2, method);
    return {
      send,
      event: (name, session, ms) => within(new Promise<void>((resolve) => { waiting.push({ name, session, resolve }); }), ms, name).catch(() => {}),
      close: async () => { await send("Browser.close").catch(() => {}); socket.close(); await end(); },
    };
  } catch (error) { child.kill("SIGKILL"); await end(); throw error; }
}

/**
 * Shows what only appears once it is scrolled to, and answers the page's height. Each step waits for the page to
 * draw (two frames, then a moment), since an observer of what is in view is told only then; at the end it stays at
 * the bottom until the height has not changed for a moment, since what shows there may add more below.
 */
const SCROLL = `(async () => {
  const height = () => document.documentElement.scrollHeight;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const drawn = () => Promise.race([new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))), wait(300)]).then(() => wait(80));
  let n = 0;
  for (let y = 0; y < height() && n < 60; y += innerHeight, n++) { scrollTo(0, y); await drawn(); }
  for (let last = -1, since = performance.now(); n < 90; n++) {
    scrollTo(0, height());
    await drawn();
    const now = height();
    if (now !== last) { last = now; since = performance.now(); }
    else if (performance.now() - since >= 700) break;
  }
  scrollTo(0, 0);
  if (document.fonts) await Promise.race([document.fonts.ready, wait(2000)]);
  await wait(250);
  return height();
})()`;

async function shootPage(browser: Browser, file: string, outDir: string): Promise<string[]> {
  const absolute = path.resolve(file);
  const stem = `${path.basename(file).replace(/[^\w.-]+/g, "-").slice(0, 60)}-${createHash("sha256").update(absolute).digest("hex").slice(0, 8)}`;
  const taken: string[] = [];
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  try {
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method: string, params?: object) => browser.send(method, params, sessionId);
    await page("Page.enable");
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    for (const shot of SHOTS) {
      await page("Emulation.setDeviceMetricsOverride", { width: shot.width, height: 900, deviceScaleFactor: 1, mobile: shot.name === "phone" });
      const loaded = browser.event("Page.loadEventFired", sessionId, PAGE_TIMEOUT_MS);
      await page("Page.navigate", { url: pathToFileURL(absolute).href });
      await loaded;
      const { result } = await page("Runtime.evaluate", { expression: SCROLL, awaitPromise: true, returnByValue: true });
      const total = Math.max(1, Number(result?.value) || shot.height);
      for (let n = 0; n < shot.max && n * shot.height < total; n++) {
        const target = path.join(outDir, `${stem}-${shot.name}-${n + 1}.png`);
        const { data } = await page("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: n * shot.height, width: shot.width, height: Math.min(shot.height, total - n * shot.height), scale: 1 } });
        fs.writeFileSync(target, Buffer.from(data, "base64"));
        taken.push(target);
      }
    }
  } finally {
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
  }
  return taken;
}

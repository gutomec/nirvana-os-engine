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
//
// The same visit measures what a program tells better than a judge: whether
// the page fits a phone, which of its pictures did not load, which links lead
// nowhere, whether its own code stopped. No model is called for it, so a
// judgment that only reads the text gets the measurements too.
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findChrome } from "../../_shared/lib/find-chrome.ts";

/** A computer and a phone. A tall page is cut into pictures of `height`, from
 *  the top to its end: one picture of a whole long page is too small to read,
 *  and a judge that sees only the top of a page judges a page nobody delivered.
 *  There is no limit of pictures or of pages; who judges shares them among
 *  sessions. */
export const SHOTS: ReadonlyArray<{ name: string; width: number; height: number }> = [
  { name: "desktop", width: 1440, height: 1800 },
  { name: "phone", width: 390, height: 1500 },
];
/** Widths a page is measured at: the narrowest phone in use, the most common one and a large one. */
export const PHONE_WIDTHS: readonly number[] = [320, 360, 412];
const PAGE_TIMEOUT_MS = 15_000;
/** A page a server of this computer serves: what a build made that does not open as a file. */
export const LOCAL_PAGE = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

export interface PageShots {
  /** The pictures of each page, top to bottom, the computer's first. */
  shots: Map<string, string[]>;
  /** What was measured on each page, a line each. */
  measured?: Map<string, string[]>;
  /** Why some page, or every page, has no picture. */
  missing?: string;
}

/** Takes the pictures of `pages` into `outDir` and measures them; with
 *  `pictures: false` it only measures. Never throws: a page that could not be
 *  opened is left out and `missing` says why. */
export async function shootPages(pages: readonly string[], outDir: string, { pictures = true }: { pictures?: boolean } = {}): Promise<PageShots> {
  const shots = new Map<string, string[]>();
  const measured = new Map<string, string[]>();
  if (!pages.length) return { shots, measured };
  const executable = findChrome();
  if (!executable) return { shots, measured, missing: "no Chromium-family browser on this machine" };
  let missing = "";
  let browser: Browser | null = null;
  try {
    fs.mkdirSync(outDir, { recursive: true });
    browser = await openBrowser(executable);
    for (const file of pages) {
      try {
        const visit = await visitPage(browser, file, pictures ? outDir : null);
        if (pictures) shots.set(file, visit.taken);
        measured.set(file, visit.measured);
      } catch (error) { missing ||= `${path.basename(file)} could not be rendered (${(error as Error).message.split("\n")[0]})`; }
    }
  } catch (error) {
    missing ||= `the browser could not start (${(error as Error).message.split("\n")[0]})`;
  } finally {
    await browser?.close();
  }
  return { shots, measured, ...(missing ? { missing } : {}) };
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
  /** The errors a page's own code stopped with, so far. */
  errors: (session: string) => string[];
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
    const thrown = new Map<string, string[]>();
    let id = 0;
    socket.onmessage = (message) => {
      const m = JSON.parse(String(message.data));
      const call = asked.get(m.id);
      if (call) { asked.delete(m.id); if (m.error) call.reject(new Error(m.error.message)); else call.resolve(m.result); return; }
      if (m.method === "Runtime.exceptionThrown") {
        const what = m.params?.exceptionDetails;
        thrown.set(m.sessionId, [...(thrown.get(m.sessionId) ?? []), String(what?.exception?.description ?? what?.text ?? "").split("\n")[0]]);
      }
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
      errors: (session) => thrown.get(session) ?? [],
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
  // The page as it opened is walked to its end; what it adds as it is walked, for 90 steps more.
  const opened = height();
  let n = 0;
  for (let y = 0; y < height() && n < 60; y += innerHeight) { scrollTo(0, y); await drawn(); if (y > opened) n++; }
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

/** What a page tells of itself once everything on it was scrolled to. */
interface Facts { pictures: string[]; anchors: string[]; files: string[] }
const FACTS = `(() => {
  const written = (e, name) => (e.getAttribute(name) || "").trim();
  const local = (href) => href && !/^([a-z][a-z0-9+.-]*:|\\/|#)/i.test(href);
  const target = (hash) => { const id = decodeURIComponent(hash.slice(1)); return !id || id === "top" || /^[!/]/.test(id) || document.getElementById(id) || document.getElementsByName(id).length; };
  const links = [...document.querySelectorAll("a[href]")].map((a) => written(a, "href"));
  return {
    pictures: [...document.images].filter((i) => i.complete && !i.naturalWidth && (local(written(i, "src")) || /^(file|data):/i.test(i.currentSrc))).map((i) => written(i, "src").slice(0, 80) || i.alt),
    anchors: links.filter((h) => { try { return h.startsWith("#") && !target(h); } catch { return false; } }),
    files: [...links, ...[...document.querySelectorAll("link[rel~=stylesheet][href]")].map((e) => written(e, "href")), ...[...document.querySelectorAll("script[src], video[src], audio[src], source[src]")].map((e) => written(e, "src"))].filter(local).map((h) => new URL(h, document.baseURI).href),
  };
})()`;
/** How much wider than the screen the page is, and what makes it so: the outermost elements that pass the edge outside anything that scrolls or cuts on its own. */
const SIDEWAYS = `(async () => {
  await new Promise((r) => setTimeout(r, 200));
  const root = document.documentElement;
  const over = Math.round(root.scrollWidth - root.clientWidth);
  if (over <= 1) return { over: 0, cut: false, by: [] };
  const holds = (e) => { for (let p = e.parentElement; p && p !== document.body && p !== root; p = p.parentElement) if (getComputedStyle(p).overflowX !== "visible") return true; return false; };
  const past = [...document.body.querySelectorAll("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.right > root.clientWidth + 1 && !holds(e); });
  const outer = past.filter((e) => !past.includes(e.parentElement));
  const name = (e) => "<" + e.tagName.toLowerCase() + (e.id ? "#" + e.id : e.classList.length ? "." + e.classList[0] : "") + ">" + ((e.textContent || "").trim() ? ' "' + e.textContent.trim().replace(/\\s+/g, " ").slice(0, 40) + '"' : "");
  return { over, cut: [root, document.body].some((e) => /hidden|clip/.test(getComputedStyle(e).overflowX)), by: outer.slice(0, 3).map(name) };
})()`;
/** Errors that come from the page being opened as a file, with no server behind it. */
const FROM_A_FILE = /fetch|import|module|origin|network|security|serviceworker|xmlhttprequest/i;

const some = (list: readonly string[], max = 5): string => `${[...new Set(list)].slice(0, max).join(", ")}${new Set(list).size > max ? ` and ${new Set(list).size - max} more` : ""}`;

/** The measurements as lines a judge reads: what was looked for and is fine is said too. */
function measuredLinesOf(facts: Facts, sideways: Array<{ width: number; over: number; cut: boolean; by: string[] }>, errors: readonly string[], served: boolean): string[] {
  const wide = sideways.filter((s) => s.over > 0);
  const gone = facts.files.filter((href) => { try { return !fs.existsSync(fileURLToPath(href.replace(/[?#].*$/, ""))); } catch { return false; } }).map((href) => decodeURIComponent(href.split("/").at(-1)!));
  const own = errors.filter((e) => e && (served || !FROM_A_FILE.test(e)));
  return [
    ...(wide.length ? wide.map((s) => `At ${s.width} px wide the page is ${s.over} px wider than the screen${s.cut ? ", and what passes the edge is cut off" : ", and scrolls sideways"}${s.by.length ? `: ${s.by.join(", ")}` : ""}.`) : [`At ${PHONE_WIDTHS.join(", ")} px wide nothing passes the edge of the screen.`]),
    facts.pictures.length ? `Pictures of the delivery that did not load: ${some(facts.pictures)}.` : "Every picture of the delivery on the page loaded.",
    facts.anchors.length || gone.length ? `Links and files the page points at that are not there: ${some([...facts.anchors, ...gone])}.` : served ? "Every link inside the page leads to a place on it." : "Every link inside the page and every file it points at is there.",
    ...(own.length ? [`The page's own code stopped with an error: ${some(own, 3)}.`] : []),
  ];
}

/** Opens one page, takes its pictures when there is a folder for them, and measures it. */
async function visitPage(browser: Browser, file: string, outDir: string | null): Promise<{ taken: string[]; measured: string[] }> {
  const served = LOCAL_PAGE.test(file);
  const absolute = served ? file : path.resolve(file);
  const stem = `${path.basename(file).replace(/[^\w.-]+/g, "-").slice(0, 60)}-${createHash("sha256").update(absolute).digest("hex").slice(0, 8)}`;
  const taken: string[] = [];
  const { targetId } = await browser.send("Target.createTarget", { url: "about:blank" });
  try {
    const { sessionId } = await browser.send("Target.attachToTarget", { targetId, flatten: true });
    const page = (method: string, params?: object) => browser.send(method, params, sessionId);
    await page("Page.enable");
    await page("Runtime.enable");
    await page("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    for (const shot of outDir ? SHOTS : SHOTS.slice(-1)) {
      await page("Emulation.setDeviceMetricsOverride", { width: shot.width, height: 900, deviceScaleFactor: 1, mobile: shot.name === "phone" });
      const loaded = browser.event("Page.loadEventFired", sessionId, PAGE_TIMEOUT_MS);
      await page("Page.navigate", { url: served ? file : pathToFileURL(absolute).href });
      await loaded;
      const { result } = await page("Runtime.evaluate", { expression: SCROLL, awaitPromise: true, returnByValue: true });
      if (!outDir) continue;
      const total = Math.max(1, Number(result?.value) || shot.height);
      for (let n = 0; n * shot.height < total; n++) {
        const target = path.join(outDir, `${stem}-${shot.name}-${n + 1}.png`);
        const { data } = await page("Page.captureScreenshot", { format: "png", captureBeyondViewport: true,
          clip: { x: 0, y: n * shot.height, width: shot.width, height: Math.min(shot.height, total - n * shot.height), scale: 1 } });
        fs.writeFileSync(target, Buffer.from(data, "base64"));
        taken.push(target);
      }
    }
    const ask = async <T,>(expression: string): Promise<T> => (await page("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value as T;
    const facts = await ask<Facts>(FACTS);
    const sideways: Array<{ width: number; over: number; cut: boolean; by: string[] }> = [];
    for (const width of PHONE_WIDTHS) {
      await page("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      sideways.push({ width, ...await ask<{ over: number; cut: boolean; by: string[] }>(SIDEWAYS) });
    }
    return { taken, measured: measuredLinesOf(facts, sideways, browser.errors(sessionId), served) };
  } finally {
    await browser.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

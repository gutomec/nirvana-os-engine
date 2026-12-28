// page-reader.ts — a public web page as text on a computer with no Chrome.
//
// `nrv browser` drives a Google Chrome. A server usually has none, so a worker
// there could not read a page its scripts build. For that case alone the engine
// has a reader: obscura (Apache-2.0), one program that runs a page's scripts and
// needs no browser, no screen and no key. It reads; it does not click, fill or
// sign in.
//
// What holds here, whatever the page or the worker asks:
//   the program   one version, from its own release, with the sum of each
//                 system's file written below; another sum is not installed.
//                 The build without "stealth", and no option that hides it.
//   its name      it says it is Nirvana-OS, not a person's browser.
//   addresses     http and https alone, and never this computer or its network:
//                 checked here by name and by what the name resolves to, and by
//                 the program again at each connection, redirects included.
//   its settings  none of the worker's environment, so no key reaches it, and a
//                 folder of its own that goes away after each page.
//
// A PDF is fetched here instead, to the very address that was checked, and read
// with what the system has for it: Poppler's pdftotext, or PDFKit on a Mac. With
// neither, or when its pages are pictures, the worker is given the file.
import { createHash } from "node:crypto";
import { lookup } from "node:dns/promises";
import * as fs from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { BlockList, isIP } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { nirvanaHome } from "./deps-home.ts";

export const READER = {
  version: "0.3.0",
  from: "https://github.com/h4ckf0r0day/obscura/releases/download/v0.3.0",
  /** Each system's file and its SHA-256, as the release publishes them. */
  files: {
    "darwin-arm64": { file: "obscura-aarch64-macos.tar.gz", sha256: "74a613f48712f0d2668599d71819db5087e86e23617b4f4c4fbb498d71d606c8", mb: 68 },
    "darwin-x64": { file: "obscura-x86_64-macos.tar.gz", sha256: "5f3f756a7c8f576179527db4f748bc995a9e1239851e52d192dde985e17b35ec", mb: 71 },
    "linux-arm64": { file: "obscura-aarch64-linux.tar.gz", sha256: "36175040350220dcb4b73624b5b056aa975b6fcb4a455f1e58ace0bcf7366082", mb: 71 },
    "linux-x64": { file: "obscura-x86_64-linux.tar.gz", sha256: "ec768f4ebe0148c32985e62114397a86974691e9f0364d14b24057aab4df1bdd", mb: 73 },
    "win32-x64": { file: "obscura-x86_64-windows.zip", sha256: "953de759aef7839876a03423cd905d64ad79a334be28bce4bc1cec642acea579", mb: 73 },
  } as Record<string, { file: string; sha256: string; mb: number }>,
};

const USER_AGENT = "Nirvana-OS page reader";
const PAGE_MS = 60_000;
const PDF_MAX = 50 * 1024 * 1024;
const REDIRECTS = 5;
const DOWNLOAD_MS = 10 * 60_000;

/** `file`: a PDF whose words could not be read here, kept for the worker's own tools. */
export interface Page { title: string; url: string; text: string; links: { text: string; url: string }[]; file?: string }

const readersDir = () => path.join(nirvanaHome(), "agent-browser", "reader");

/** Where the reader's program is, or null when it is not here yet. */
export function readerProgram(): string | null {
  const file = path.join(readersDir(), READER.version, process.platform === "win32" ? "obscura.exe" : "obscura");
  return fs.existsSync(file) ? file : null;
}

/** Brings the reader here, on its first use: the pinned file, its sum checked before anything is opened. */
export async function installReader(opts: { target?: string; download?: (url: string) => Promise<Uint8Array> } = {}): Promise<string> {
  const target = opts.target ?? `${process.platform}-${process.arch}`;
  const pinned = READER.files[target];
  if (!pinned) throw new Error(`there is no page reader for this system (${target})`);
  const download = opts.download ?? (async (url: string) => {
    const answer = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_MS) });
    if (!answer.ok) throw new Error(`the page reader did not download: HTTP ${answer.status}`);
    return new Uint8Array(await answer.arrayBuffer());
  });
  const bytes = await download(`${READER.from}/${pinned.file}`);
  const sum = createHash("sha256").update(bytes).digest("hex");
  if (sum !== pinned.sha256) throw new Error(`the page reader that came is not the pinned one (sha256 ${sum}); nothing was installed`);

  fs.mkdirSync(readersDir(), { recursive: true });
  const making = fs.mkdtempSync(path.join(readersDir(), ".new-"));
  try {
    const packed = path.join(making, pinned.file);
    fs.writeFileSync(packed, bytes);
    const program = process.platform === "win32" ? "obscura.exe" : "obscura";
    // Windows has its own tar, which opens a zip; another one first on PATH may not.
    const tar = process.platform === "win32" ? path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") : "tar";
    // All but the program for many pages at once, which nothing here runs: on Windows the libraries come beside it.
    const opened = spawnSync(tar, ["-xf", packed, "-C", making, "--exclude", "obscura-worker*"], { encoding: "utf8", windowsHide: true });
    if (opened.status !== 0) throw new Error(`the page reader did not unpack: ${(opened.stderr || opened.error?.message || "").trim().slice(0, 200)}`);
    fs.rmSync(packed);
    const starts = spawnSync(path.join(making, program), ["--version"], { encoding: "utf8", env: cleanEnv(making), timeout: 20_000, windowsHide: true });
    if (starts.status !== 0) throw new Error(`the page reader does not start here${process.platform === "linux" ? " (it needs glibc 2.35 or later: Ubuntu 22.04, Debian 12)" : ""}: ${(starts.stderr || starts.error?.message || "").trim().slice(0, 200)}`);
    const place = path.join(readersDir(), READER.version);
    // Another worker may have brought it meanwhile: its copy is the same file.
    if (!readerProgram()) {
      fs.rmSync(place, { recursive: true, force: true });
      fs.renameSync(making, place);
    }
    for (const old of fs.readdirSync(readersDir())) if (/^\d/.test(old) && old !== READER.version) fs.rmSync(path.join(readersDir(), old), { recursive: true, force: true });
    return readerProgram()!;
  } finally {
    fs.rmSync(making, { recursive: true, force: true });
  }
}

/** The settings the program runs with: what a program needs to start, and nothing of the worker's. */
function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, TMPDIR: home, TEMP: home, TMP: home, USERPROFILE: home };
  if (process.platform === "win32") env.SystemRoot = process.env.SystemRoot || "C:\\Windows";
  return env;
}

// This computer, its networks and what no public page is served from.
const NEAR = new BlockList();
for (const [net, bits] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 4], ["240.0.0.0", 4]] as const) NEAR.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [["::", 127], ["64:ff9b::", 96], ["fc00::", 7], ["fe80::", 10], ["ff00::", 8]] as const) NEAR.addSubnet(net, bits, "ipv6");

function isNear(ip: string): boolean {
  if (isIP(ip) === 4) return NEAR.check(ip, "ipv4");
  // An IPv4 address written inside an IPv6 one (::ffff:127.0.0.1, or ::ffff:7f00:1 as a URL writes it).
  const mapped = /^::ffff:(?:(\d+\.\d+\.\d+\.\d+)|([0-9a-f]{1,4}):([0-9a-f]{1,4}))$/i.exec(ip);
  if (mapped) {
    const [high, low] = [parseInt(mapped[2] ?? "0", 16), parseInt(mapped[3] ?? "0", 16)];
    return NEAR.check(mapped[1] ?? [high >> 8, high & 255, low >> 8, low & 255].join("."), "ipv4");
  }
  return NEAR.check(ip, "ipv6");
}

const NEAR_WORDS = "that address is of this computer or its network; only public pages are read";

type Resolve = (host: string) => Promise<string[]>;
const resolveHost: Resolve = async (host) => (await lookup(host, { all: true })).map((entry) => entry.address);

/** Why an address is not read, in words for the worker; null when it may be. */
export async function refusal(address: string, resolve: Resolve = resolveHost): Promise<string | null> {
  let url: URL;
  try { url = new URL(address); } catch { return `"${address}" is not a web address: give it whole, with https://`; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "only http and https pages are read; for a file of this computer use your own file tools";
  if (url.username || url.password) return "an address with a name or a password in it is not read";
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (isIP(host)) return isNear(host) ? NEAR_WORDS : null;
  if (!host.includes(".") || /\.(localhost|local|lan|home|internal|intranet|corp)$/i.test(host)) return NEAR_WORDS;
  try {
    return (await resolve(host)).some(isNear) ? NEAR_WORDS : null;
  } catch {
    return `no site answers by the name ${host}`;
  }
}

// What is asked of the page once it settled. The text is what a person sees; the links are the web's, each once.
const LOOK = `(() => {
  const seen = new Set();
  const links = [...document.links]
    .map((a) => ({ text: (a.innerText || "").trim().replace(/\\s+/g, " "), url: a.href }))
    .filter((a) => /^https?:/.test(a.url) && !seen.has(a.url) && seen.add(a.url));
  return JSON.stringify({ title: document.title, url: location.href, text: document.body ? document.body.innerText : "", links });
})()`;

type Get = (url: URL, options: https.RequestOptions, done: (answer: http.IncomingMessage) => void) => http.ClientRequest;
const get: Get = (url, options, done) => (url.protocol === "https:" ? https : http).get(url, options, done);

/** A public PDF's bytes, or null when what is there is not one. Each redirect is checked as the first address was. */
async function fetchPdf(address: string, opts: { resolve?: Resolve; get?: Get; timeoutMs?: number }): Promise<{ url: string; bytes: Buffer } | null> {
  const resolve = opts.resolve ?? resolveHost;
  const signal = AbortSignal.timeout(opts.timeoutMs ?? PAGE_MS);
  let at = address;
  for (let hop = 0; hop <= REDIRECTS; hop++) {
    const no = await refusal(at, resolve);
    if (no) throw new Error(no);
    // The name is looked up once more here, checked again, and the connection goes to these addresses and no other.
    const lookup = (host: string, options: { all?: boolean }, done: (error: Error | null, found?: unknown, family?: number) => void) =>
      void resolve(host).then(
        (ips) => (ips.some(isNear) ? done(new Error(NEAR_WORDS)) : options.all ? done(null, ips.map((ip) => ({ address: ip, family: isIP(ip) }))) : done(null, ips[0], isIP(ips[0]!))),
        (error: Error) => done(error),
      );
    const answer = await new Promise<http.IncomingMessage>((ok, fail) => {
      (opts.get ?? get)(new URL(at), { headers: { "user-agent": USER_AGENT, accept: "application/pdf" }, lookup: lookup as https.RequestOptions["lookup"], signal }, ok).on("error", fail);
    });
    const status = answer.statusCode ?? 0;
    if (status >= 300 && status < 400 && answer.headers.location) {
      answer.destroy();
      at = new URL(answer.headers.location, at).href;
      continue;
    }
    if (status !== 200) {
      answer.destroy();
      throw new Error(`the page did not open: HTTP ${status}`);
    }
    const parts: Buffer[] = [];
    let size = 0;
    let known = false;
    for await (const part of answer as AsyncIterable<Buffer>) {
      parts.push(part);
      size += part.length;
      // A PDF says it is one within its first KB; anything else is a page, and is left for the reader.
      if (!known && size >= 1024) {
        if (!isPdf(Buffer.concat(parts))) return null;
        known = true;
      }
      if (size > PDF_MAX) throw new Error(`that PDF has more than ${PDF_MAX / 1024 / 1024} MB, which is not read here`);
    }
    const bytes = Buffer.concat(parts);
    return isPdf(bytes) ? { url: at, bytes } : null;
  }
  throw new Error("that address leads from one to another without end");
}

const isPdf = (bytes: Buffer) => bytes.subarray(0, 1024).includes("%PDF-");

/** PDFKit's words of a file, on a Mac without Poppler. */
const MAC_PDF = `function run(argv) { ObjC.import("PDFKit"); const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0])); return !doc || doc.isNil() ? "" : ObjC.unwrap(doc.string) || ""; }`;

/** The words of a PDF; "" when it has none that can be read here. */
function pdfText(file: string): string {
  const poppler = Bun.which("pdftotext");
  const [program, args] = poppler ? [poppler, ["-layout", "-enc", "UTF-8", file, "-"]] : process.platform === "darwin" ? ["/usr/bin/osascript", ["-l", "JavaScript", "-e", MAC_PDF, file]] : [null, []];
  if (!program) return "";
  const ran = spawnSync(program, args as string[], { encoding: "utf8", env: cleanEnv(path.dirname(file)), timeout: PAGE_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  return ran.status === 0 ? ran.stdout.replace(/\f/g, "\n\n").trim() : "";
}

/** Reads one public PDF; null when what is there is not one. `keep`: the folder a PDF with no words that can be read is left in. */
export async function readPdf(address: string, opts: { keep: string; resolve?: Resolve; get?: Get; timeoutMs?: number; words?: (file: string) => string }): Promise<Page | null> {
  const found = await fetchPdf(address, opts);
  if (!found) return null;
  let named = new URL(found.url).pathname.split("/").at(-1) ?? "";
  try { named = decodeURIComponent(named); } catch { /* not written as an address should be: kept as it is */ }
  named = named.replace(/[^\p{L}\p{N}._-]+/gu, "-").replace(/^[.-]+/, "").replace(/\.pdf$/i, "").slice(0, 80) || "document";
  fs.mkdirSync(opts.keep, { recursive: true });
  const folder = fs.mkdtempSync(path.join(opts.keep, "pdf-"));
  const file = path.join(folder, `${named}.pdf`);
  fs.writeFileSync(file, found.bytes);
  const text = (opts.words ?? pdfText)(file);
  if (text) fs.rmSync(folder, { recursive: true, force: true });
  return { title: `${named}.pdf`, url: found.url, text, links: [], ...(text ? {} : { file }) };
}

/** What the reader answers for a PDF, which it opens as if it were text. */
export class IsPdf extends Error {}

/** Reads one public page. Throws with the reason, in words, when it is refused or does not open. */
export async function readPage(address: string, opts: { program: string; resolve?: Resolve; timeoutMs?: number }): Promise<Page> {
  const no = await refusal(address, opts.resolve);
  if (no) throw new Error(no);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-page-"));
  const limit = opts.timeoutMs ?? PAGE_MS;
  try {
    const ran = await new Promise<{ code: number | null; out: string; err: string; late: boolean }>((resolve, reject) => {
      const child = spawn(opts.program, ["fetch", new URL(address).href, "--quiet", "--timeout", "30", "--user-agent", USER_AGENT, "--eval", LOOK], {
        cwd: home, env: cleanEnv(home), stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
      });
      let out = "", err = "", late = false;
      child.stdout.setEncoding("utf8").on("data", (part: string) => { out += part; });
      child.stderr.setEncoding("utf8").on("data", (part: string) => { err += part; });
      const timer = setTimeout(() => { late = true; child.kill("SIGKILL"); }, limit);
      child.on("error", (error) => { clearTimeout(timer); reject(error); });
      child.on("close", (code) => { clearTimeout(timer); resolve({ code, out, err, late }); });
    });
    if (ran.late) throw new Error(`the page did not open in ${Math.round(limit / 1000)} s`);
    if (ran.code !== 0) {
      if (/private\/internal|private network/i.test(ran.err)) throw new Error("the page leads to this computer or its network; only public pages are read");
      throw new Error(`the page did not open: ${ran.err.trim().split("\n")[0]!.replace(/^Error: Failed to navigate to \S+ /, "").replace(/(Network error: )+/g, "").slice(0, 240) || `exit ${ran.code}`}`);
    }
    let page: Page;
    try { page = JSON.parse(ran.out.trim().split("\n").at(-1)!); } catch { throw new Error("the page opened and gave nothing that can be read"); }
    if (page.text.trimStart().startsWith("%PDF-")) throw new IsPdf("that address is a PDF, not a page");
    return page;
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

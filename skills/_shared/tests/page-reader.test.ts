// page-reader.test.ts — a public page as text on a computer with no Chrome: what
// is installed, which addresses are refused, and what the program is given.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { IsPdf, READER, installReader, pdfFolder, readPage, readerProgram, refusal, savePdf } from "../lib/page-reader.ts";

const somewhere = async () => ["93.184.215.14"];
let home = "", before: string | undefined;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-reader-"));
  before = process.env.NIRVANA_HOME;
  process.env.NIRVANA_HOME = home;
});
afterEach(() => {
  if (before === undefined) delete process.env.NIRVANA_HOME; else process.env.NIRVANA_HOME = before;
  delete READER.files.test;
  fs.rmSync(home, { recursive: true, force: true });
});

/** A program in the reader's place: `answer` is the shell that runs after its arguments and settings were written down. */
function program(answer: string): string {
  const file = path.join(home, "fake");
  fs.writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "${home}/args"\n/usr/bin/env > "${home}/env"\npwd > "${home}/cwd"\n${answer}\n`, { mode: 0o755 });
  return file;
}

describe("which addresses are read", () => {
  test("public pages, by http and https", async () => {
    for (const url of ["https://example.com/a?b=1", "http://example.com", "http://8.8.8.8/", "http://[2606:4700::6810:85e5]/"]) expect(await refusal(url, somewhere), url).toBeNull();
  });

  test("never a file, this computer or its network, however it is written", async () => {
    for (const url of ["file:///etc/passwd", "javascript:alert(1)", "data:text/html,x", "ftp://example.com", "example.com", "http://user:key@example.com"]) expect(await refusal(url, somewhere), url).not.toBeNull();
    for (const url of ["http://localhost:3000", "http://127.0.0.1", "http://2130706433/", "http://0x7f.1/", "http://0.0.0.0", "http://10.1.2.3", "http://172.20.0.1", "http://192.168.0.1", "http://100.100.1.1",
      "http://169.254.169.254/latest/meta-data", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://[::ffff:10.0.0.1]/", "http://[64:ff9b::7f00:1]/", "http://[fd00::1]/", "http://[fe80::1]/", "http://nas", "http://nas.local", "http://a.localhost", "http://localhost./"]) {
      expect(await refusal(url, somewhere), url).toContain("this computer or its network");
    }
  });

  test("a public name that leads here is refused too, by any of its addresses", async () => {
    expect(await refusal("http://rebind.example.com", async () => ["93.184.215.14", "127.0.0.1"])).toContain("this computer or its network");
    expect(await refusal("http://rebind.example.com", async () => ["::ffff:192.168.0.9"])).toContain("this computer or its network");
    expect(await refusal("http://gone.example.com", async () => { throw new Error("ENOTFOUND"); })).toContain("no site answers");
  });
});

describe.skipIf(process.platform === "win32")("the program", () => {
  test("another file than the pinned one is not installed", async () => {
    await expect(installReader({ target: "linux-x64", download: async () => new TextEncoder().encode("something else") })).rejects.toThrow("not the pinned one");
    expect(readerProgram()).toBeNull();
    expect(fs.existsSync(path.join(home, ".nirvana", "agent-browser", "reader"))).toBe(false);
    await expect(installReader({ target: "plan9-mips" })).rejects.toThrow("no page reader for this system");
  });

  test("the pinned one goes to its version's folder, alone, and an older one leaves", async () => {
    const made = path.join(home, "made");
    fs.mkdirSync(made);
    for (const name of ["obscura", "obscura-worker"]) fs.writeFileSync(path.join(made, name), "#!/bin/sh\necho obscura 0\n", { mode: 0o755 });
    expect(spawnSync("tar", ["-czf", path.join(home, "p.tar.gz"), "-C", made, "obscura", "obscura-worker"]).status).toBe(0);
    const bytes = fs.readFileSync(path.join(home, "p.tar.gz"));
    READER.files.test = { file: "obscura-test.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex"), mb: 1 };
    fs.mkdirSync(path.join(home, ".nirvana", "agent-browser", "reader", "0.0.1"), { recursive: true });
    const asked: string[] = [];
    const put = await installReader({ target: "test", download: async (url) => { asked.push(url); return bytes; } });
    expect(asked).toEqual([`${READER.from}/obscura-test.tar.gz`]);
    expect(put).toBe(readerProgram()!);
    expect(fs.readdirSync(path.join(home, ".nirvana", "agent-browser", "reader"))).toEqual([READER.version]);
    expect(fs.readdirSync(path.dirname(put))).toEqual(["obscura"]);
  });

  test("one that does not start here is not kept, and says what it needs", async () => {
    const made = path.join(home, "made");
    fs.mkdirSync(made);
    fs.writeFileSync(path.join(made, "obscura"), "#!/bin/sh\necho 'GLIBC_2.35 not found' >&2; exit 1\n", { mode: 0o755 });
    spawnSync("tar", ["-czf", path.join(home, "p.tar.gz"), "-C", made, "obscura"]);
    const bytes = fs.readFileSync(path.join(home, "p.tar.gz"));
    READER.files.test = { file: "x.tar.gz", sha256: createHash("sha256").update(bytes).digest("hex"), mb: 1 };
    await expect(installReader({ target: "test", download: async () => bytes })).rejects.toThrow("GLIBC_2.35 not found");
    expect(readerProgram()).toBeNull();
    expect(fs.readdirSync(path.join(home, ".nirvana", "agent-browser", "reader"))).toEqual([]);
  });
});

describe.skipIf(process.platform === "win32")("reading a page", () => {
  const PAGE = { title: "A page", url: "https://example.com/", text: "Its words", links: [{ text: "More", url: "https://example.com/more" }] };

  test("gives what the page says; the program gets its real name, none of the worker's keys, and a folder that goes away", async () => {
    process.env.NRV_TEST_SECRET = "sk-not-for-pages";
    process.env.OBSCURA_ALLOW_PRIVATE_NETWORK = "1";
    try {
      expect(await readPage("https://example.com", { program: program(`echo '${JSON.stringify(PAGE)}'`), resolve: somewhere })).toEqual(PAGE);
    } finally {
      delete process.env.NRV_TEST_SECRET;
      delete process.env.OBSCURA_ALLOW_PRIVATE_NETWORK;
    }
    const args = fs.readFileSync(path.join(home, "args"), "utf8");
    expect(args).toStartWith("fetch\nhttps://example.com/\n");
    expect(args).toContain("--user-agent\nNirvana-OS page reader\n");
    expect(args).not.toMatch(/stealth|allow-private|proxy|identity/);
    const env = fs.readFileSync(path.join(home, "env"), "utf8");
    expect(env).not.toMatch(/sk-not-for-pages|OBSCURA_|NIRVANA/);
    expect(fs.existsSync(fs.readFileSync(path.join(home, "cwd"), "utf8").trim())).toBe(false);
  });

  test("a refused address never starts it", async () => {
    await expect(readPage("file:///etc/passwd", { program: program("echo '{}'"), resolve: somewhere })).rejects.toThrow("only http and https");
    await expect(readPage("http://127.0.0.1:8080", { program: program("echo '{}'"), resolve: somewhere })).rejects.toThrow("only public pages");
    expect(fs.existsSync(path.join(home, "args"))).toBe(false);
  });

  test("says in words why a page did not open", async () => {
    const read = (answer: string, timeoutMs?: number) => readPage("https://example.com", { program: program(answer), resolve: somewhere, timeoutMs });
    await expect(read("echo 'Error: Failed to navigate to https://example.com/: Network error: Network error: net::ERR_X: HTTP 404' >&2; exit 1")).rejects.toThrow("the page did not open: net::ERR_X: HTTP 404");
    await expect(read("echo 'Request blocked: Access to private/internal IP address 10.0.0.1 is not allowed' >&2; exit 1")).rejects.toThrow("leads to this computer or its network");
    await expect(read(`echo '${JSON.stringify({ ...PAGE, text: "%PDF-1.4 x" })}'`)).rejects.toBeInstanceOf(IsPdf);
    await expect(read("echo nothing")).rejects.toThrow("nothing that can be read");
    await expect(read("exec sleep 20", 300)).rejects.toThrow("did not open in");
  });
});

describe("a PDF", () => {
  const PDF = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(3000, "x")]);
  let site: http.Server, port = 0, asked: string[] = [];
  beforeEach(async () => {
    asked = [];
    site = http.createServer((req, res) => {
      asked.push(`${req.headers.host}${req.url} ${req.headers["user-agent"]}`);
      if (req.url === "/moved") return void res.writeHead(302, { location: "/files/Annual%20Report%20(1).pdf" }).end();
      if (req.url === "/inside") return void res.writeHead(302, { location: "http://192.168.0.1/plan.pdf" }).end();
      if (req.url === "/round") return void res.writeHead(302, { location: "/round" }).end();
      if (req.url === "/gone.pdf") return void res.writeHead(404).end();
      res.writeHead(200).end(req.url === "/page.pdf" ? `<html>${"a page ".repeat(400)}</html>` : PDF);
    });
    await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
    port = (site.address() as { port: number }).port;
  });
  afterEach(() => void site.close());

  /** The site above in the place of the address the name leads to, once that address was asked for and given. */
  const get = (url: URL, options: http.RequestOptions, done: (answer: http.IncomingMessage) => void) =>
    http.get({ host: "127.0.0.1", port, path: url.pathname, headers: { ...options.headers, host: url.host }, signal: options.signal }, done);
  /** The same, told what the connection's own look at the name answers. */
  const seen: unknown[] = [];
  const looking = (url: URL, options: http.RequestOptions, done: (answer: http.IncomingMessage) => void) => {
    const req = http.get({ host: url.hostname, port, path: url.pathname, headers: options.headers, signal: options.signal,
      lookup: ((host: string, how: object, answer: (...found: unknown[]) => void) => (options.lookup as (...a: unknown[]) => void)(host, how, (...found: unknown[]) => { seen.push(found[0] ? (found[0] as Error).message : found[1]); answer(...found); })) as never }, done);
    return req;
  };
  const keep = () => path.join(home, "kept");
  test("is fetched under Nirvana's name, through its redirects, and saved whole: its path is given, never its words", async () => {
    const page = (await savePdf("https://example.com/moved", { keep: keep(), resolve: somewhere, get }))!;
    expect(page).toEqual({ title: "Annual Report (1).pdf", url: "https://example.com/files/Annual%20Report%20(1).pdf", text: "", links: [], file: page.file, bytes: PDF.length });
    expect(path.basename(page.file!)).toMatch(/^annual-report-1-[0-9a-f]{8}\.pdf$/);
    expect(fs.readFileSync(page.file!).equals(PDF)).toBe(true);
    expect(asked[0]).toBe("example.com/moved Nirvana-OS page reader");
    // The same one again is the same file, and none of it goes to the project's git.
    await savePdf("https://example.com/moved", { keep: keep(), resolve: somewhere, get });
    expect(fs.readdirSync(keep()).sort()).toEqual([".gitignore", path.basename(page.file!)]);
    expect(fs.readFileSync(path.join(keep(), ".gitignore"), "utf8")).toBe("*\n");
  });

  test("goes with the project's attachments, and to the run's own folder outside a project", () => {
    expect(pdfFolder("/run/files", "/work/site")).toBe(path.join("/work/site", ".nirvana", "attachments"));
    expect(pdfFolder("/run/files", null)).toBe("/run/files");
  });

  test("what is not one is left for the page reader, and what does not open says why", async () => {
    const read = (url: string) => savePdf(url, { keep: keep(), resolve: somewhere, get });
    expect(await read("https://example.com/page.pdf")).toBeNull();
    await expect(read("https://example.com/gone.pdf")).rejects.toThrow("HTTP 404");
    await expect(read("https://example.com/round")).rejects.toThrow("without end");
    expect(fs.existsSync(keep())).toBe(false);
  });

  test("never leads here: not by the address, a redirect, or a name that changes once it was checked", async () => {
    const read = (url: string, resolve = somewhere, by: typeof get = get) => savePdf(url, { keep: keep(), resolve, get: by });
    await expect(read("http://127.0.0.1/a.pdf")).rejects.toThrow("only public pages");
    expect(asked).toEqual([]);
    await expect(read("https://example.com/inside")).rejects.toThrow("only public pages");
    expect(asked).toHaveLength(1);
    let turns = 0;
    await expect(read("http://turn.example.com/a.pdf", async () => (++turns > 1 ? ["127.0.0.1"] : ["93.184.215.14"]), looking)).rejects.toThrow();
    expect([turns, seen.at(-1)]).toEqual([2, "that address is of this computer or its network; only public pages are read"]);
    expect(asked).toHaveLength(1);
  });
});

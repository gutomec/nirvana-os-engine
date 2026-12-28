// visual-checks.test.ts — a dispatched agent looks once at a page it made
// (nrv look) and renders its work no other way unless the setting is on. A squad's
// verify step had a Grok worker take 110+ screenshots per viewport profile and
// read them all; the user reviews a page in seconds and asks for changes.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { findChrome } from "../../_shared/lib/find-chrome.ts";

const DRIVER = path.resolve(import.meta.dir, "..", "lib", "host-agent-driver.ts");
// The directive reads the user's global config (<NIRVANA_HOME|~>/.nirvana/config.yaml):
// a machine whose owner turned visual checks on would fail "off by default".
// Every case resolves it in a fresh process with an empty home.
const EMPTY_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-visual-"));
afterAll(() => fs.rmSync(EMPTY_HOME, { recursive: true, force: true }));

/** The directive as a fresh process resolves it under `env`, with no user config. */
function directiveUnder(env: Record<string, string>): string {
  const r = spawnSync(process.execPath, ["-e", `import { AUTONOMOUS_DIRECTIVE } from ${JSON.stringify(DRIVER)}; process.stdout.write(AUTONOMOUS_DIRECTIVE);`], {
    encoding: "utf8",
    env: { ...process.env, NIRVANA_VISUAL_CHECKS: "", NIRVANA_PROFILE: "", NIRVANA_HOME: EMPTY_HOME, ...env },
  });
  expect(r.status).toBe(0);
  return r.stdout;
}

describe("visual self-checks", () => {
  test("off by default: one look at a page, a video or a sound they made, and no other, a squad's verify step included", () => {
    const directive = directiveUnder({});
    expect(directive).toContain("LOOK ONCE AT A PAGE, A VIDEO OR A SOUND YOU MADE: `nrv look <file>`");
    expect(directive).toContain("NO OTHER VISUAL SELF-CHECKS");
    expect(directive).toContain("whatever a squad step or the brief says");
    expect(directive).toContain("clicking through a GUI app");
  });

  // Looking at the whole is the judge's, once, at the end: no profile has the worker do more than its one look.
  test.each(["max", "balanced", "economy"])("the %s profile keeps them off", (profile) => {
    expect(directiveUnder({ NIRVANA_PROFILE: profile })).toContain("NO OTHER VISUAL SELF-CHECKS");
  });

  test("an explicit setting beats the profile, both ways", () => {
    expect(directiveUnder({ NIRVANA_PROFILE: "balanced", NIRVANA_VISUAL_CHECKS: "1" })).not.toContain("VISUAL SELF-CHECKS");
    expect(directiveUnder({ NIRVANA_PROFILE: "max", NIRVANA_VISUAL_CHECKS: "0" })).toContain("NO OTHER VISUAL SELF-CHECKS");
  });
});

const LOOK = path.resolve(import.meta.dir, "..", "scripts", "look.ts");
const look = (args: string[], env: Record<string, string> = {}) => Bun.spawn([process.execPath, LOOK, ...args], { stdout: "pipe", stderr: "pipe", env: { ...process.env, TMPDIR: EMPTY_HOME, TEMP: EMPTY_HOME, TMP: EMPTY_HOME, NIRVANA_LOOK_DIR: "", ...env } });

describe("nrv look", () => {
  test("only a page of this computer: another file, a missing one and a site are refused", async () => {
    const text = path.join(EMPTY_HOME, "notes.md");
    fs.writeFileSync(text, "# notes");
    for (const wrong of [text, path.join(EMPTY_HOME, "gone.html"), "https://example.com/", "http://localhost.example.com/"]) {
      const run = look([wrong]);
      expect(await run.exited).toBe(4);
      expect(await new Response(run.stderr).text()).toContain("not an HTML file, a video or a sound here, nor a page of this computer");
    }
  });

  test.skipIf(!findChrome())("a file and a page a local server serves: the pictures by path, in the run's folder, and what was measured", async () => {
    const file = path.join(EMPTY_HOME, "index.html");
    fs.writeFileSync(file, `<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><div style="width:700px">Wide</div><a href="#nowhere">x</a>`);
    // A build's page: its script is a module, which a browser does not load from a file.
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request) => new URL(request.url).pathname === "/app.js"
      ? new Response("document.body.innerHTML = '<div style=\"height:2500px\">Built</div>'", { headers: { "content-type": "text/javascript" } })
      : new Response(`<!doctype html><meta name="viewport" content="width=device-width"><body style="margin:0"><script type="module" src="/app.js"></script>`, { headers: { "content-type": "text/html" } }) });
    try {
      const folder = path.join(EMPTY_HOME, "run-pictures");
      const run = look([file, `http://127.0.0.1:${server.port}/`, "--format=json"], { NIRVANA_LOOK_DIR: folder });
      expect(await run.exited).toBe(0);
      const [made, served] = JSON.parse(await new Response(run.stdout).text()).pages;
      expect(made.pictures.some((p: string) => p.includes("-desktop-")) && made.pictures.some((p: string) => p.includes("-phone-"))).toBe(true);
      expect(made.pictures.every((p: string) => path.dirname(p) === folder)).toBe(true);
      expect(made.pictures.every((p: string) => fs.statSync(p).size > 0)).toBe(true);
      expect(made.measured.join("\n")).toContain("wider than the screen");
      expect(made.measured.join("\n")).toContain("#nowhere");
      // Its script ran: the page is as tall as what it wrote (two pictures on each screen).
      expect(served.pictures.length).toBe(4);
      expect(served.measured.join("\n")).toContain("Every link inside the page leads to a place on it.");
    } finally { server.stop(true); }
  }, 60_000);

  test.skipIf(!findChrome())("outside a run the pictures stay for a day, and the next look removes the old ones", async () => {
    const file = path.join(EMPTY_HOME, "one.html");
    fs.writeFileSync(file, "<h1>One</h1>");
    const old = path.join(EMPTY_HOME, "nrv-look-old"), fresh = path.join(EMPTY_HOME, "nrv-look-fresh");
    for (const dir of [old, fresh]) fs.mkdirSync(dir);
    fs.utimesSync(old, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
    const run = look([file]);
    expect(await run.exited).toBe(0);
    expect(await new Response(run.stdout).text()).toContain("open each picture, top to bottom");
    expect([fs.existsSync(old), fs.existsSync(fresh)]).toEqual([false, true]);
    expect(fs.readdirSync(EMPTY_HOME).filter((n) => n.startsWith("nrv-look-")).length).toBe(2);
  }, 60_000);
});

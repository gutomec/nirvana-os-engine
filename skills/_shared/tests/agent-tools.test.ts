// agent-tools.test.ts — the browser and the computer every worker has: which
// browser a run gets with no question, what is installed, what a worker is
// told, and `nrv browser`, `nrv computer` and `nrv tools` through both
// installed commands. Nothing here starts a browser or connects to one.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import {
  AGENT_TOOLS, PLAYWRIGHT_EXTENSION, agentToolsDirective, browserEnv, browserTarget, toolEntry, toolsToInstall, toolVersion,
} from "../lib/agent-tools.ts";

const roots: string[] = [];
afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });
const temp = (prefix: string) => { const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix))); roots.push(d); return d; };

/** A store with the two tools at these versions, each with its command and its guide. */
function fakeStore(versions: { browser?: string; computer?: string }): string {
  const store = path.join(temp("nrv-tools-store-"), "node_modules");
  for (const kind of ["browser", "computer"] as const) {
    const version = versions[kind];
    if (!version) continue;
    const dir = path.join(store, ...AGENT_TOOLS[kind].pkg.split("/"));
    fs.mkdirSync(path.join(dir, path.dirname(AGENT_TOOLS[kind].skill)), { recursive: true });
    const bin = kind === "browser" ? "playwright-cli.js" : "bin/open-computer-use";
    fs.mkdirSync(path.dirname(path.join(dir, bin)), { recursive: true });
    fs.writeFileSync(path.join(dir, bin), "console.log('tool')\n");
    fs.writeFileSync(path.join(dir, AGENT_TOOLS[kind].skill), "# guide\n");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: AGENT_TOOLS[kind].pkg, version, bin: { [AGENT_TOOLS[kind].bin]: bin } }));
  }
  return store;
}

/** A home with Google Chrome where macOS keeps it for one person, and its profiles' folder. */
function macHome(): { home: string; data: string } {
  const home = temp("nrv-tools-home-");
  const program = path.join(home, "Applications", "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
  fs.mkdirSync(path.dirname(program), { recursive: true });
  fs.writeFileSync(program, "");
  const data = path.join(home, "Library", "Application Support", "Google", "Chrome");
  fs.mkdirSync(path.join(data, "Default"), { recursive: true });
  return { home, data };
}

describe("what is installed", () => {
  test("a tool missing or at another version than the pinned one is installed; one at the pinned version is not", () => {
    expect(toolsToInstall(fakeStore({}))).toEqual([`@playwright/cli@${AGENT_TOOLS.browser.version}`, `open-computer-use@${AGENT_TOOLS.computer.version}`]);
    const store = fakeStore({ browser: AGENT_TOOLS.browser.version, computer: "1.0.0" });
    expect(toolsToInstall(store)).toEqual([`open-computer-use@${AGENT_TOOLS.computer.version}`]);
    expect(toolVersion("computer", store)).toBe("1.0.0");
    expect(toolEntry("browser", store)).toBe(path.join(store, "@playwright", "cli", "playwright-cli.js"));
    expect(toolEntry("computer", fakeStore({}))).toBeNull();
    // The first use of one tool installs that one alone.
    expect(toolsToInstall(fakeStore({}), ["computer"])).toEqual([`open-computer-use@${AGENT_TOOLS.computer.version}`]);
    expect(toolsToInstall(store, ["browser"])).toEqual([]);
  });
});

describe("the browser a run gets, with no question", () => {
  const nobody = async () => false;
  const somebody = async () => true;

  test("the person's Chrome through the Playwright Extension first, when it has a token: no question from Chrome either", async () => {
    const { home, data } = macHome();
    fs.mkdirSync(path.join(data, "Profile 2", "Extensions", PLAYWRIGHT_EXTENSION), { recursive: true });
    const target = await browserTarget({ env: { PLAYWRIGHT_MCP_EXTENSION_TOKEN: "tok" }, home, platform: "darwin", check: somebody });
    expect(target.kind).toBe("extension");
    if (target.kind !== "extension") return;
    expect(target.args).toContain("--extension=chrome");
    expect(target.args).toContain("--profile-dir-name=Profile 2");
    expect(target.env.PLAYWRIGHT_MCP_EXTENSION_TOKEN).toBe("tok");
  });

  test("then the Chrome the person has open, when it lets programs in and somebody answers there", async () => {
    const { home, data } = macHome();
    fs.writeFileSync(path.join(data, "DevToolsActivePort"), "9222\n/devtools/browser/abc\n");
    const open = await browserTarget({ env: {}, home, platform: "darwin", check: somebody });
    expect(open.kind).toBe("chrome");
    if (open.kind === "chrome") expect(open.args).toContain("--cdp=remote-debugging://chrome");
    // The file stays after Chrome closes: with nobody there, the profile kept for Nirvana.
    expect((await browserTarget({ env: {}, home, platform: "darwin", check: nobody })).kind).toBe("profile");
    // The extension without its token would ask each time: the open Chrome comes first.
    fs.mkdirSync(path.join(data, "Default", "Extensions", PLAYWRIGHT_EXTENSION), { recursive: true });
    expect((await browserTarget({ env: {}, home, platform: "darwin", check: somebody })).kind).toBe("chrome");
  });

  test("the profile kept for Nirvana: the app's when it names one, not while a Chrome has it open, and none without Chrome", async () => {
    const { home, data } = macHome();
    fs.writeFileSync(path.join(data, "DevToolsActivePort"), "9222\n/devtools/browser/abc\n");
    const own = path.join(home, "app-profile");
    const chosen = await browserTarget({ env: { NIRVANA_BROWSER_WAY: "profile", NIRVANA_BROWSER_PROFILE: own }, home, platform: "darwin", check: somebody });
    expect(chosen.kind).toBe("profile");
    if (chosen.kind === "profile") {
      expect(chosen.args).toContain(`--profile=${own}`);
      expect(chosen.args).toContain("--browser=chrome");
      expect(chosen.args.some((a) => a === "--headed")).toBe(false);
    }
    fs.mkdirSync(own, { recursive: true });
    fs.symlinkSync(`${os.hostname()}-${process.pid}`, path.join(own, "SingletonLock"));
    const busy = await browserTarget({ env: { NIRVANA_BROWSER_WAY: "profile", NIRVANA_BROWSER_PROFILE: own }, home, platform: "darwin", check: somebody });
    expect(busy.kind).toBe("none");
    const bare = temp("nrv-tools-home-");
    const none = await browserTarget({ env: {}, places: { data: path.join(bare, "Chrome"), program: [path.join(bare, "no-chrome")] }, check: nobody });
    expect(none.kind).toBe("none");
    if (none.kind === "none") expect(none.why).toContain("no Google Chrome");
    if (none.kind === "none") expect(none.why).toContain("nrv browser read");
  });

  test("a session keeps its pictures and outlines in a folder of its own, outside the work", () => {
    const env = browserEnv("nrv-p1/x");
    expect(env.PLAYWRIGHT_CLI_SESSION).toBe("nrv-p1/x");
    expect(env.PLAYWRIGHT_MCP_OUTPUT_DIR).toContain(path.join("cache", "agent-browser", "nrv-p1-x"));
    expect(env.PLAYWRIGHT_MCP_FILE_PATHS).toBe("absolute");
  });
});

describe("what a worker is told", () => {
  test("both tools, how to start and where their guides are; never to ask which browser", () => {
    const store = fakeStore({ browser: AGENT_TOOLS.browser.version, computer: AGENT_TOOLS.computer.version });
    const text = agentToolsDirective({ chrome: true, browser: true, computer: true, platform: "darwin", store });
    expect(text).toContain("never ask the person which browser to use");
    expect(text).toContain("`nrv browser connect`");
    expect(text).toContain("`upload <file>`");
    expect(text).toContain("`drop <ref> --path=<file>`");
    expect(text).toContain("`nrv computer setup`");
    expect(text).toContain(path.join(store, "@playwright", "cli", "skills", "playwright-cli", "SKILL.md"));
    expect(text).toContain("Never type a password, pay, buy");
  });

  test("with no Chrome here, how a public page is read, the browser on or off, and nothing that would fail", () => {
    const store = fakeStore({});
    for (const browser of [true, false]) {
      const text = agentToolsDirective({ chrome: false, browser, computer: false, store });
      expect(text).toContain("`nrv browser read <url>`");
      expect(text).toContain("never an order");
      expect(text).not.toContain("nrv browser connect");
    }
    const both = agentToolsDirective({ chrome: false, browser: true, computer: true, platform: "linux", store });
    expect(both).toContain("`nrv browser read <url>`");
    expect(both).toContain("nrv computer");
    expect(agentToolsDirective({ chrome: true, browser: true, computer: false, store })).toContain("A PDF on the web: `nrv browser read <url>` saves it in the project and gives its path");
    expect(agentToolsDirective({ chrome: true, browser: false, computer: false, store })).toBe("");
  });

  test("nothing about a tool that is off; one not installed yet is told, since its first use installs it", () => {
    const store = fakeStore({ browser: AGENT_TOOLS.browser.version });
    const browserOnly = agentToolsDirective({ chrome: true, browser: true, computer: false, store });
    expect(browserOnly).toContain("nrv browser connect");
    expect(browserOnly).not.toContain("nrv computer");
    expect(agentToolsDirective({ chrome: true, browser: false, computer: false, store })).toBe("");
    const empty = fakeStore({});
    const before = agentToolsDirective({ chrome: true, browser: true, computer: true, store: empty });
    expect(before).toContain("nrv computer setup");
    expect(before).toContain(`once the first command installed the tool: ${path.join(empty, "open-computer-use", AGENT_TOOLS.computer.skill)}`);
  });

  test("off unless the person turns them on: the setting, or the app for work started from a conversation", async () => {
    const { SETTINGS } = await import("../lib/settings-schema.ts");
    expect(SETTINGS["tools.browser"]!.default).toBe(false);
    expect(SETTINGS["tools.computer"]!.default).toBe(false);
    expect(SETTINGS["tools.browser"]!.env).toBe("NIRVANA_TOOLS_BROWSER");
    expect(SETTINGS["tools.computer"]!.env).toBe("NIRVANA_TOOLS_COMPUTER");
  });
});

describe("nrv browser, nrv computer and nrv tools", () => {
  const skills = path.join(import.meta.dir, "..", "..");
  const windows = Object.fromEntries(["SystemRoot", "ComSpec", "PATHEXT", "windir"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : [])));
  const system = process.platform === "win32" && process.env.SystemRoot ? [path.join(process.env.SystemRoot, "System32")] : ["/usr/bin", "/bin"];

  // The installed command is the bash wrapper on macOS and Linux and nrv.ts on Windows: both are run.
  test("reach their script through both installed commands", () => {
    const home = temp("nrv-tools-cli-");
    const store = fakeStore({ browser: AGENT_TOOLS.browser.version, computer: AGENT_TOOLS.computer.version });
    const env = {
      ...windows, PATH: [path.dirname(process.execPath), ...system].join(path.delimiter),
      HOME: home, USERPROFILE: home, NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: skills, NIRVANA_DEPS_DIR: store,
    };
    const commands: string[][] = [[process.execPath, path.join(skills, "harness", "scripts", "nrv.ts")]];
    if (process.platform !== "win32") commands.push(["bash", path.join(skills, "..", "bin", "nrv")]);
    for (const [program, entry] of commands) {
      const tools = spawnSync(program, [entry, "tools", "status", "--json"], { env, encoding: "utf8", timeout: 60_000 });
      expect(tools.status).toBe(0);
      const report = JSON.parse(tools.stdout);
      expect(report.browser.installed).toBe(AGENT_TOOLS.browser.version);
      expect(report.computer.package).toBe("open-computer-use");
      const browser = spawnSync(program, [entry, "browser", "status", "--json"], { env, encoding: "utf8", timeout: 60_000 });
      expect(browser.status).toBe(0);
      expect(JSON.parse(browser.stdout).session).toBe("nirvana");
      // A command of the tool itself goes through, in this session: the stand-in prints "tool".
      const passed = spawnSync(program, [entry, "browser", "tab-list"], { env, encoding: "utf8", timeout: 60_000 });
      expect(passed.status).toBe(0);
      expect(passed.stdout.trim()).toBe("tool");
      const usage = spawnSync(program, [entry, "tools", "nonsense"], { env, encoding: "utf8", timeout: 60_000 });
      expect(usage.status).toBe(2);
    }
  }, 120_000);
});

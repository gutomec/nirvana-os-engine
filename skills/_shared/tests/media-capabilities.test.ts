// media-capabilities.test.ts — what this machine can make besides text,
// detected offline (lib/media-capabilities.ts), and the MCP server listing it
// reads (host-mcp.js listMcpServers). Every input is a fixture: env, home,
// platform and the PATH lookup are injected, so nothing here reads the owner's
// configuration or calls anything.
import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createRequire } from "node:module";
import { classifyMcp, declaresMediaNeeds, detectMediaCapabilities, mediaSection, playwrightDirs, renderMediaCapabilities } from "../lib/media-capabilities.ts";
import { ownToolsDirective } from "../lib/runtime-abilities.ts";

const require = createRequire(import.meta.url);
const { listMcpServers } = require("../lib/host-mcp.js");

const roots: string[] = [];
afterEach(() => { while (roots.length) fs.rmSync(roots.pop()!, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-media-")); roots.push(d); return d; };
const none = () => null;

describe("listMcpServers", () => {
  test("names every server of the Claude Code JSON (top level and this project) and the Codex TOML", () => {
    const home = tmp();
    const cwd = path.join(home, "proj");
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({
      mcpServers: { higgsfield: { url: "x" } },
      projects: { [cwd]: { mcpServers: { "eleven-tts": {} } }, "/elsewhere": { mcpServers: { other: {} } } },
    }));
    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), '[mcp_servers.fal-video]\ncommand = "x"\n[mcp_servers.fal-video.env]\nA = "b"\n[mcp_servers."my image"]\n');
    const servers = listMcpServers({ cwd, home });
    expect(servers.map((s: { name: string }) => s.name).sort()).toEqual(["eleven-tts", "fal-video", "higgsfield", "my image"]);
    expect(servers.find((s: { name: string }) => s.name === "fal-video").configured_in).toEqual(["codex (~/.codex/config.toml)"]);
  });

  test("a missing or broken file is skipped", () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, ".claude.json"), "{ not json");
    expect(listMcpServers({ home })).toEqual([]);
  });
});

describe("classifyMcp", () => {
  test("the medium a name says wins over the vendor; names that say nothing are not media", () => {
    expect(classifyMcp("fal-video")).toEqual(["video"]);
    expect(classifyMcp("fal")).toEqual(["image", "video"]);
    expect(classifyMcp("higgsfield")).toEqual(["image", "video"]);
    expect(classifyMcp("ElevenLabs")).toEqual(["tts"]);
    expect(classifyMcp("heygen")).toEqual(["video"]);
    expect(classifyMcp("imagegen")).toEqual(["image"]);
    expect(classifyMcp("github")).toEqual([]);
    expect(classifyMcp("falcon")).toEqual([]);
  });
});

describe("detectMediaCapabilities", () => {
  test("API keys name their provider and the variable, never the value", () => {
    const caps = detectMediaCapabilities({ env: { OPENAI_API_KEY: "sk-secret", GOOGLE_API_KEY: "g-secret", RUNWAY_API_KEY: " " }, home: tmp(), platform: "linux", which: none });
    expect(caps.image).toEqual([{ id: "gpt-image", via: "env", detail: "OPENAI_API_KEY" }, { id: "imagen", via: "env", detail: "GOOGLE_API_KEY" }]);
    expect(caps.video).toEqual([{ id: "veo", via: "env", detail: "GOOGLE_API_KEY" }]);
    expect(caps.tts).toEqual([{ id: "openai", via: "env", detail: "OPENAI_API_KEY" }, { id: "gemini-tts", via: "env", detail: "GOOGLE_API_KEY" }]);
    expect(JSON.stringify(caps) + mediaSection(caps) + renderMediaCapabilities(caps)).not.toContain("secret");
  });

  test("programs on PATH: say counts only on macOS, hyperframes is a video provider", () => {
    const onPath = new Set(["ffmpeg", "say", "hyperframes", "piper", "whisper-cli"]);
    const which = (b: string) => onPath.has(b) ? `/usr/bin/${b}` : null;
    const mac = detectMediaCapabilities({ env: {}, home: tmp(), platform: "darwin", which });
    expect(mac.tools).toMatchObject({ ffmpeg: true, ffprobe: false, hyperframes: true, say: true, piper: true, whisper_cpp: true, edge_tts: false, playwright_browsers: false });
    expect(mac.tts.map((p) => p.id)).toEqual(["say", "piper"]);
    expect(mac.video.map((p) => p.id)).toEqual(["hyperframes"]);
    const win = detectMediaCapabilities({ env: {}, home: tmp(), platform: "win32", which });
    expect(win.tools.say).toBe(false);
    expect(win.tts.map((p) => p.id)).toEqual(["piper"]);
  });

  test("a saved Google AI Studio browser session is a voice provider; an empty profile is not", () => {
    const home = tmp();
    const profile = path.join(home, ".nirvana", "cache", "aistudio-profile");
    fs.mkdirSync(path.join(profile, "Default"), { recursive: true });
    expect(detectMediaCapabilities({ env: {}, home, platform: "linux", which: none }).tts).toEqual([]);
    fs.mkdirSync(path.join(profile, "Default", "Network"), { recursive: true });
    fs.writeFileSync(path.join(profile, "Default", "Network", "Cookies"), "");
    expect(detectMediaCapabilities({ env: {}, home, platform: "win32", which: none }).tts)
      .toEqual([{ id: "aistudio", via: "browser", detail: "Google AI Studio session, gemini-3.8-flash-tts" }]);
  });

  test("Playwright browsers are found in the engine cache or the platform default", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, ".nirvana", "cache", "playwright", "chromium-1200"), { recursive: true });
    expect(detectMediaCapabilities({ env: {}, home, platform: "linux", which: none }).tools.playwright_browsers).toBe(true);
    expect(playwrightDirs({ LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a", "win32", "E")).toContain(path.join("C:\\Users\\a\\AppData\\Local", "ms-playwright"));
    expect(playwrightDirs({}, "/h", "darwin", "E")).toEqual(["E", path.join("/h", "Library", "Caches", "ms-playwright")]);
  });

  test("MCP servers land in the kind their name says", () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ mcpServers: { higgsfield: {}, github: {} } }));
    const caps = detectMediaCapabilities({ env: {}, home, platform: "linux", which: none });
    expect(caps.image).toEqual([{ id: "higgsfield", via: "mcp", detail: "claude-code (~/.claude.json)" }]);
    expect(caps.video.map((p) => p.id)).toEqual(["higgsfield"]);
    expect(caps.tts).toEqual([]);
  });
});

describe("the worker's section", () => {
  test("one line per kind, none when empty, the tools, and the rule", () => {
    const text = mediaSection({ image: [{ id: "gpt-image", via: "env", detail: "OPENAI_API_KEY" }], video: [], tts: [], tools: { ffmpeg: true, playwright_browsers: true, say: false } });
    expect(text.split("\n")).toEqual([
      "## Media available",
      "image: gpt-image (env: OPENAI_API_KEY)",
      "video: none",
      "tts: none",
      "tools: ffmpeg, playwright browsers",
      "Use only what is listed here. When the user asked for media that is not listed, do not fake it (no placeholder or stand-in presented as the real thing): research how the user can enable it (web search), explain it in the delivery under \"What to enable\", and deliver the rest.",
    ]);
  });
});

describe("what each runtime makes with tools of its own", () => {
  const nothing = { image: [], video: [], tts: [], tools: {} };

  test("the worker's own come first, then those of the runtimes it may call", () => {
    const onCodex = mediaSection(nothing, { runtime: "codex", callable: ["codex", "grok-cli"] }).split("\n");
    expect(onCodex[1]).toBe('image: this program\'s own generator (runtime: makes and edits images; always this one, unless the brief asks for another); grok-cli (ask it: nrv exec --runtime=grok-cli --work --piece "<name>" --detach "<request>")');
    expect(onCodex[2]).toBe('video: grok-cli (ask it: nrv exec --runtime=grok-cli --work --piece "<name>" --detach "<request>")');
    expect(mediaSection(nothing, { runtime: "claude-code", callable: [] }).split("\n").slice(1, 4)).toEqual(["image: none", "video: none", "tts: none"]);
  });

  test("a worker is told them, and one whose runtime has none is told how to draw all the same", () => {
    expect(ownToolsDirective("codex")).toContain("with a generator of its own it makes and edits images");
    expect(ownToolsDirective("grok-cli")).toContain("makes and edits images and makes videos from one or more images");
    expect(ownToolsDirective("claude-code")).toContain("no image, video or speech tool of its own");
    for (const runtime of ["codex", "claude-code", "pi"]) expect(ownToolsDirective(runtime)).toContain("Your tool list has the last word");
  });

  test("its own generator first, found in its own lists: no tool or model is named, and a server's tool of the same name is not it", () => {
    for (const runtime of ["codex", "antigravity-cli", "grok-cli", "muse-code"]) {
      const told = ownToolsDirective(runtime);
      expect(told).toContain("Always this program's own generator");
      expect(told).toContain("A tool of an MCP server is not it, even under a name that fits");
      expect(told).toContain("Use any other only when the brief asks for it");
      expect(told).not.toMatch(/generate_image|image_gen|gpt-image|gemini-|nano/i);
    }
    expect(ownToolsDirective("claude-code")).not.toContain("own generator");
  });

  test("every worker is told that the internet and the shell are its own, whatever its runtime", () => {
    for (const runtime of ["codex", "claude-code", "antigravity-cli", "grok-cli", "muse-code", "pi", "kimi-cli", "opencode"]) {
      const told = ownToolsDirective(runtime);
      expect(told).toStartWith("THE INTERNET AND THE SHELL ARE YOURS, ALWAYS");
      expect(told).toContain("search it and open the sources before you write");
      expect(told).toContain("not the user's own browser or screen");
    }
  });

  test("nrv media lists them", () => {
    expect(renderMediaCapabilities(nothing)).toContain("antigravity-cli  makes and edits images");
  });
});

describe("declaresMediaNeeds", () => {
  const squad = (dir: string, lines: string[]) => fs.writeFileSync(path.join(dir, "squad.yaml"), ["name: s", "version: 1.0.0", ...lines, ""].join("\n"));

  test("a squad needs media by media:, by a capability's tools_required, or by its dependencies.yaml", () => {
    const a = tmp(); squad(a, ["media: [tts]"]);
    const b = tmp(); squad(b, ["capabilities:", "  - id: x.y.z", "    tools_required: [read, image_generation]"]);
    const c = tmp(); squad(c, ["capabilities:", "  - id: x.y.z", "    tools_required: [read, write]"]);
    fs.writeFileSync(path.join(c, "dependencies.yaml"), "system:\n  - name: ffmpeg\n    purpose: render the video\n");
    const d = tmp(); squad(d, ["capabilities:", "  - id: x.y.z", "    tools_required: [read, write, web_search]"]);
    expect([a, b, c, d].map((dir) => declaresMediaNeeds("squad", dir))).toEqual([true, true, true, false]);
  });

  test("a business needs media only by media:", () => {
    const a = tmp(); fs.writeFileSync(path.join(a, "business.yaml"), "name: b\nmedia: [image]\n");
    const b = tmp(); fs.writeFileSync(path.join(b, "business.yaml"), "name: b\ndescription: makes video ads\n");
    expect(declaresMediaNeeds("business", a)).toBe(true);
    expect(declaresMediaNeeds("business", b)).toBe(false);
  });
});

describe("nrv media", () => {
  test("--format=json prints the detection; the text form names each kind", () => {
    const home = tmp();
    const script = path.join(import.meta.dir, "..", "..", "harness", "scripts", "media.ts");
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    Object.assign(env, { HOME: home, NIRVANA_HOME: home, USERPROFILE: home, FAL_KEY: "fal-secret" });
    const json = Bun.spawnSync([process.execPath, script, "--format=json"], { cwd: home, env });
    expect(json.exitCode).toBe(0);
    const caps = JSON.parse(json.stdout.toString());
    expect(Object.keys(caps)).toEqual(["image", "video", "tts", "tools", "runtimes"]);
    expect(caps.runtimes.codex[0]).toEqual({ kind: "image", does: "makes and edits images" });
    expect(caps.image).toContainEqual({ id: "fal", via: "env", detail: "FAL_KEY" });
    const text = Bun.spawnSync([process.execPath, script], { cwd: home, env }).stdout.toString();
    expect(text).toContain("image  ");
    expect(text).not.toContain("fal-secret");
  });
});

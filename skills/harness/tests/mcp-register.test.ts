// mcp-register.test.ts — 0.19.0: `nrv mcp register` writes the server where
// each installed host reads it, idempotently, with a backup of every file it
// edits, and never touches a host that is not installed. Muse Code joined in
// 0.19.17, through its own `muse mcp add` like Claude Code.
//
// Every host is a fixture under a temp home: a stand-in `claude` that keeps
// its user-scope servers in <home>/.claude.json as the real one does, a Codex
// home (CODEX_HOME), and a Hermes home (NIRVANA_HERMES_HOME) with a stand-in
// `hermes` command. The person's real ~/.claude, ~/.codex and ~/.hermes are
// never read or written: HOME, CODEX_HOME, the Hermes home and every binary
// are pointed at the fixture, and CLAUDE_CONFIG_DIR is removed.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { codexWithServer } from "../lib/mcp-register.ts";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";
import { writeFakeCli, IS_WINDOWS } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const MCP = path.join(SKILLS, "harness", "scripts", "mcp.ts");

// The stand-in claude: `mcp add --scope user <name> -- <command> <args...>` and
// `mcp remove --scope user <name>`, kept in <HOME>/.claude.json.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const a = Bun.argv.slice(2);
const file = path.join(process.env.HOME, ".claude.json");
const doc = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
fs.appendFileSync(path.join(process.env.HOME, "claude-calls.jsonl"), JSON.stringify(a) + "\n");
if (a[0] === "mcp" && a[1] === "add") {
  const sep = a.indexOf("--");
  const name = a[sep - 1];
  doc.mcpServers = { ...(doc.mcpServers ?? {}), [name]: { type: "stdio", command: a[sep + 1], args: a.slice(sep + 2), env: {} } };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  process.exit(0);
}
if (a[0] === "mcp" && a[1] === "remove") {
  delete doc.mcpServers?.[a[a.length - 1]];
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  process.exit(0);
}
process.exit(1);
`;

// The stand-in muse: `mcp add <name> --user -- <command> <args...>` (refused
// when the name exists, as muse 1.4.25 does) and `mcp remove <name> --user`,
// kept in $XDG_CONFIG_HOME/muse/settings.json under mcpServers.
const FAKE_MUSE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const a = Bun.argv.slice(2);
const file = path.join(process.env.XDG_CONFIG_HOME, "muse", "settings.json");
const doc = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : { schema_version: 1 };
fs.appendFileSync(path.join(process.env.HOME, "muse-calls.jsonl"), JSON.stringify(a) + "\n");
fs.mkdirSync(path.dirname(file), { recursive: true });
if (a[0] === "mcp" && a[1] === "add") {
  const sep = a.indexOf("--");
  if (doc.mcpServers?.[a[2]]) { console.error("already exists"); process.exit(1); }
  doc.mcpServers = { ...(doc.mcpServers ?? {}), [a[2]]: { type: "stdio", command: a[sep + 1], args: a.slice(sep + 2) } };
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  process.exit(0);
}
if (a[0] === "mcp" && a[1] === "remove") {
  delete doc.mcpServers?.[a[2]];
  fs.writeFileSync(file, JSON.stringify(doc, null, 2));
  process.exit(0);
}
process.exit(1);
`;

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

const exe = (dir: string, name: string) => path.join(dir, IS_WINDOWS ? `${name}.cmd` : name);

function fixture() {
  const root = makeTempRoot("nrv-mcp-register-"); roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const codex = path.join(home, ".codex");
  const hermes = path.join(home, ".hermes");
  fs.mkdirSync(codex, { recursive: true });
  fs.mkdirSync(path.join(hermes, "profiles"), { recursive: true });
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  writeFakeCli(bin, "hermes", "process.exit(0);\n");
  writeFakeCli(bin, "muse", FAKE_MUSE);
  const xdg = path.join(home, ".config");
  fs.mkdirSync(path.join(xdg, "muse"), { recursive: true });
  fs.writeFileSync(path.join(xdg, "muse", "settings.json"), JSON.stringify({ schema_version: 1, contributor_mode_enabled: false, mcpServers: { other: { type: "stdio", command: "y", args: [] } } }), "utf8");
  fs.writeFileSync(path.join(home, ".claude.json"), JSON.stringify({ theme: "dark", mcpServers: { other: { command: "x", args: [] } } }), "utf8");
  fs.writeFileSync(path.join(codex, "config.toml"), 'model = "gpt-5"\n\n# my servers\n[mcp_servers.docs]\ncommand = "docs-mcp"\nargs = ["--port", "1"]\n', "utf8");
  fs.writeFileSync(path.join(hermes, "config.yaml"), "# the owner's Hermes\nmodel:\n  default: some-model\nmcp_servers:\n  files:\n    command: files-mcp\n", "utf8");
  const member = path.join(hermes, "profiles", "crew-writer");
  const plain = path.join(hermes, "profiles", "plain");
  for (const d of [member, plain]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(member, "SOUL.md"), "Soul.\n\n<!-- nirvana-os:team:v1 crew -->\nWriter.\n<!-- /nirvana-os:team -->\n", "utf8");
  fs.writeFileSync(path.join(member, "config.yaml"), "agent:\n  max_turns: 60\n", "utf8");
  fs.writeFileSync(path.join(plain, "SOUL.md"), "Just me.\n", "utf8");
  fs.writeFileSync(path.join(plain, "config.yaml"), "agent:\n  max_turns: 10\n", "utf8");
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(NIRVANA_|HERMES_|CODEX_|CLAUDE_CONFIG_DIR|XDG_CONFIG_HOME|MUSE_)/.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: codex, NIRVANA_HERMES_HOME: hermes, NIRVANA_HERMES_BIN: exe(bin, "hermes"),
    NIRVANA_CLAUDE_BIN: exe(bin, "claude"), NIRVANA_MUSE_BIN: exe(bin, "muse"), XDG_CONFIG_HOME: xdg, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_HOME: path.join(home, ".nirvana"), NIRVANA_NO_UPDATE_CHECK: "1",
  });
  return { root, home, codex, hermes, member, plain, xdg, env };
}

function register(fx: ReturnType<typeof fixture>, args: string[] = [], extra: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [MCP, "register", "--json", ...args], { env: { ...fx.env, ...extra }, encoding: "utf8", timeout: 60_000 });
  let doc: any = null;
  try { doc = JSON.parse(r.stdout.trim().split("\n").pop()!); } catch { /* asserted below */ }
  return { status: r.status, doc, out: r.stdout + r.stderr };
}

const backups = (file: string) => fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith(`${path.basename(file)}.nirvana-backup.`));

describe("nrv mcp register", () => {
  test("writes Claude Code, Codex and Hermes (default and team profiles) with backups; a second run changes nothing", () => {
    const fx = fixture();
    const r = register(fx);
    expect(r.status, r.out).toBe(0);
    const by = Object.fromEntries(r.doc.hosts.map((h: any) => [h.host, h]));
    expect(by.claude.outcome).toBe("registered");
    expect(by.codex.outcome).toBe("registered");
    expect(by.hermes.outcome).toBe("registered");
    expect(by.muse.outcome).toBe("registered");
    const { command, args } = r.doc.server;
    expect(path.isAbsolute(command)).toBe(true);
    expect(args).toEqual([...ENGINE_BUN_ARGS, MCP]);

    const claude = JSON.parse(fs.readFileSync(path.join(fx.home, ".claude.json"), "utf8"));
    expect(claude.mcpServers.nirvana.command).toBe(command);
    expect(claude.mcpServers.nirvana.args).toEqual(args);
    expect(claude.mcpServers.other).toBeDefined();
    const calls = fs.readFileSync(path.join(fx.home, "claude-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls).toEqual([["mcp", "add", "--scope", "user", "nirvana", "--", command, ...args]]);

    const tomlFile = path.join(fx.codex, "config.toml");
    const toml = Bun.TOML.parse(fs.readFileSync(tomlFile, "utf8")) as any;
    expect(toml.mcp_servers.nirvana).toEqual({ command, args, tool_timeout_sec: 120 });
    expect(toml.mcp_servers.docs).toEqual({ command: "docs-mcp", args: ["--port", "1"] });
    expect(toml.model).toBe("gpt-5");
    expect(fs.readFileSync(tomlFile, "utf8")).toContain("# my servers");

    const hermesFile = path.join(fx.hermes, "config.yaml");
    const hermes = parseYaml(fs.readFileSync(hermesFile, "utf8"));
    expect(hermes.mcp_servers.nirvana).toEqual({ command, args, timeout: 120 });
    expect(hermes.mcp_servers.files.command).toBe("files-mcp");
    expect(fs.readFileSync(hermesFile, "utf8")).toContain("# the owner's Hermes");
    const member = parseYaml(fs.readFileSync(path.join(fx.member, "config.yaml"), "utf8"));
    expect(member.mcp_servers.nirvana).toEqual({ command, args, timeout: 120, env: { HERMES_HOME: fx.member } });
    expect(member.agent.max_turns).toBe(60);
    expect(fs.readFileSync(path.join(fx.plain, "config.yaml"), "utf8")).toBe("agent:\n  max_turns: 10\n");

    for (const f of [path.join(fx.home, ".claude.json"), tomlFile, hermesFile, path.join(fx.member, "config.yaml")]) expect(backups(f).length).toBe(1);
    expect(backups(path.join(fx.plain, "config.yaml")).length).toBe(0);

    const again = register(fx);
    expect(again.status, again.out).toBe(0);
    expect(again.doc.hosts.map((h: any) => h.outcome)).toEqual(["unchanged", "unchanged", "unchanged", "unchanged"]);
    for (const f of [path.join(fx.home, ".claude.json"), tomlFile, hermesFile]) expect(backups(f).length).toBe(1);
    expect(fs.readFileSync(path.join(fx.home, "claude-calls.jsonl"), "utf8").trim().split("\n").length).toBe(1);
  }, 60_000);

  test("the text output names Hermes' reload command: /reload mcp since v0.23.6, /reload-mcp before", () => {
    const fx = fixture();
    const r = spawnSync(process.execPath, [MCP, "register", "--host", "hermes"], { env: fx.env, encoding: "utf8", timeout: 60_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toContain("Hermes: /reload mcp, or /reload-mcp before v0.23.6");
  }, 60_000);

  test("--dry-run writes nothing; --host limits the hosts", () => {
    const fx = fixture();
    const before = fs.readFileSync(path.join(fx.codex, "config.toml"), "utf8");
    const dry = register(fx, ["--dry-run"]);
    expect(dry.status, dry.out).toBe(0);
    expect(dry.doc.hosts.map((h: any) => h.outcome)).toEqual(["would-register", "would-register", "would-register", "would-register"]);
    expect(fs.readFileSync(path.join(fx.codex, "config.toml"), "utf8")).toBe(before);
    expect(fs.existsSync(path.join(fx.home, "claude-calls.jsonl"))).toBe(false);
    expect(backups(path.join(fx.codex, "config.toml")).length).toBe(0);

    const only = register(fx, ["--host", "codex"]);
    expect(only.doc.hosts.map((h: any) => h.host)).toEqual(["codex"]);
    expect(fs.existsSync(path.join(fx.home, "claude-calls.jsonl"))).toBe(false);
    expect(parseYaml(fs.readFileSync(path.join(fx.hermes, "config.yaml"), "utf8")).mcp_servers.nirvana).toBeUndefined();
    expect(register(fx, ["--host", "openbot"]).status).toBe(4);
  }, 60_000);

  test("a host that is not installed is skipped and nothing of it is created", () => {
    const fx = fixture();
    const gone = path.join(fx.root, "nowhere");
    const r = register(fx, [], { NIRVANA_CLAUDE_BIN: path.join(gone, "claude"), NIRVANA_HERMES_BIN: path.join(gone, "hermes"), NIRVANA_CODEX_BIN: path.join(gone, "codex"), CODEX_HOME: path.join(gone, ".codex"), NIRVANA_MUSE_BIN: path.join(gone, "muse") });
    expect(r.status, r.out).toBe(0);
    expect(r.doc.hosts.map((h: any) => h.outcome)).toEqual(["skipped", "skipped", "skipped", "skipped"]);
    expect(fs.existsSync(gone)).toBe(false);
    expect(parseYaml(fs.readFileSync(path.join(fx.hermes, "config.yaml"), "utf8")).mcp_servers.nirvana).toBeUndefined();
  }, 60_000);

  test("an older nirvana entry is replaced: Claude Code through remove and add, Codex with its subtables", () => {
    const fx = fixture();
    fs.writeFileSync(path.join(fx.home, ".claude.json"), JSON.stringify({ mcpServers: { nirvana: { command: "nrv", args: ["mcp"] } } }), "utf8");
    fs.writeFileSync(path.join(fx.codex, "config.toml"), '[mcp_servers.nirvana]\r\ncommand = "nrv"\r\nargs = ["mcp"]\r\n\r\n[mcp_servers.nirvana.env]\r\nX = "1"\r\n\r\n[profiles.fast]\r\nmodel = "m"\r\n', "utf8");
    const r = register(fx, ["--host", "claude"]);
    expect(r.doc.hosts[0].outcome).toBe("registered");
    const calls = fs.readFileSync(path.join(fx.home, "claude-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls[0]).toEqual(["mcp", "remove", "--scope", "user", "nirvana"]);
    expect(calls[1].slice(0, 6)).toEqual(["mcp", "add", "--scope", "user", "nirvana", "--"]);
    const c = register(fx, ["--host", "codex"]);
    expect(c.doc.hosts[0].outcome, c.out).toBe("registered");
    const raw = fs.readFileSync(path.join(fx.codex, "config.toml"), "utf8");
    const toml = Bun.TOML.parse(raw) as any;
    expect(toml.mcp_servers.nirvana.env).toBeUndefined();
    expect(toml.mcp_servers.nirvana.tool_timeout_sec).toBe(120);
    expect(toml.profiles.fast.model).toBe("m");
    expect(raw).not.toMatch(/[^\r]\n/);
  }, 60_000);

  test("Muse Code: written through its own CLI with a backup, kept on a second run, an older entry removed first", () => {
    const fx = fixture();
    const settings = path.join(fx.xdg, "muse", "settings.json");
    const r = register(fx, ["--host", "muse"]);
    expect(r.status, r.out).toBe(0);
    expect(r.doc.hosts[0]).toMatchObject({ host: "muse", outcome: "registered" });
    const { command, args } = r.doc.server;
    const doc = JSON.parse(fs.readFileSync(settings, "utf8"));
    expect(doc.mcpServers.nirvana).toEqual({ type: "stdio", command, args });
    expect(doc.mcpServers.other).toBeDefined();
    expect(doc.contributor_mode_enabled).toBe(false);
    expect(backups(settings).length).toBe(1);
    const calls = () => fs.readFileSync(path.join(fx.home, "muse-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(calls()).toEqual([["mcp", "add", "nirvana", "--user", "--", command, ...args]]);

    const again = register(fx, ["--host", "muse"]);
    expect(again.doc.hosts[0].outcome).toBe("unchanged");
    expect(calls().length).toBe(1);

    doc.mcpServers.nirvana = { type: "stdio", command: "nrv", args: ["mcp"] };
    fs.writeFileSync(settings, JSON.stringify(doc), "utf8");
    const old = register(fx, ["--host", "muse"]);
    expect(old.doc.hosts[0].outcome, old.out).toBe("registered");
    expect(calls().slice(1).map((c: string[]) => c.slice(0, 4))).toEqual([["mcp", "remove", "nirvana", "--user"], ["mcp", "add", "nirvana", "--user"]]);
    expect(JSON.parse(fs.readFileSync(settings, "utf8")).mcpServers.nirvana.command).toBe(command);
  }, 60_000);

  test("Muse Code --dry-run names the commands and runs none", () => {
    const fx = fixture();
    const r = register(fx, ["--host", "muse", "--dry-run"]);
    expect(r.doc.hosts[0].outcome).toBe("would-register");
    expect(r.doc.hosts[0].detail).toContain("muse mcp add nirvana --user --");
    expect(fs.existsSync(path.join(fx.home, "muse-calls.jsonl"))).toBe(false);
  }, 60_000);

  test("the Codex edit keeps every other table and quotes Windows paths", () => {
    const next = codexWithServer('a = 1\n[mcp_servers."nirvana"]\ncommand = "old"\n[x]\nb = """\n[mcp_servers.nirvana]\n"""\n', { command: "C:\\Program Files\\bun\\bun.exe", args: ["C:\\Users\\Ana Maria\\.nirvana\\skills\\harness\\scripts\\mcp.ts"] });
    const doc = Bun.TOML.parse(next) as any;
    expect(doc.a).toBe(1);
    expect(doc.x.b).toBe("[mcp_servers.nirvana]\n");
    expect(doc.mcp_servers.nirvana.command).toBe("C:\\Program Files\\bun\\bun.exe");
    expect(doc.mcp_servers.nirvana.args[0]).toBe("C:\\Users\\Ana Maria\\.nirvana\\skills\\harness\\scripts\\mcp.ts");
  });
});

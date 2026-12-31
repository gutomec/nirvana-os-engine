// hosts.test.ts — 0.19.28: `nrv hosts` gives Nirvana to a personal agent on
// this computer (the skill and the tools) and takes it out again, changing
// nothing else in that agent's settings.
//
// Hermes is a fixture home with a stand-in `hermes`; OpenClaw is a stand-in
// `openclaw` that keeps its settings in <state>/openclaw.json the way
// 2026.8.1 does, refusing to add a server that is already there. The person's
// own ~/.hermes, ~/.openclaw and ~/.agents are never read or written.
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import { IS_WINDOWS, writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const HOSTS = path.join(SKILLS, "harness", "scripts", "hosts.ts");
const BRIDGE = path.join(SKILLS, "_shared", "adapters", "hermes", "skills");

const FAKE_OPENCLAW = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const a = Bun.argv.slice(2);
const file = path.join(process.env.OPENCLAW_STATE_DIR, "openclaw.json");
fs.appendFileSync(path.join(process.env.OPENCLAW_STATE_DIR, "calls.jsonl"), JSON.stringify(a) + "\n");
const doc = fs.existsSync(file) ? Bun.JSON5 ? Bun.JSON5.parse(fs.readFileSync(file, "utf8")) : JSON.parse(fs.readFileSync(file, "utf8")) : {};
const save = () => { fs.writeFileSync(file, JSON.stringify(doc, null, 2)); process.exit(0); };
const all = (flag) => a.flatMap((value, i) => (value === flag ? [a[i + 1]] : []));
if (a[0] === "mcp" && a[1] === "add") {
  doc.mcp ??= {}; doc.mcp.servers ??= {};
  if (doc.mcp.servers[a[2]]) { console.error("already there"); process.exit(1); }
  if (!a.includes("--no-probe")) { console.error("probe"); process.exit(1); }
  doc.mcp.servers[a[2]] = { command: all("--command")[0], args: all("--arg"), requestTimeoutMs: Number(all("--timeout")[0]) * 1000 };
  save();
}
if (a[0] === "mcp" && a[1] === "unset") { delete doc.mcp.servers[a[2]]; save(); }
if (a[0] === "mcp" && a[1] === "reload") process.exit(0);
if (a[0] === "config" && a[1] === "set") { doc.skills ??= { entries: {} }; doc.skills.entries.nirvana = { ...doc.skills.entries.nirvana, enabled: a[3] !== "false" }; save(); }
if (a[0] === "config" && a[1] === "unset") { delete doc.skills.entries.nirvana.enabled; save(); }
process.exit(1);
`;

const roots: string[] = [];
afterEach(() => { while (roots.length) removeDir(roots.pop()!); });

const HERMES_CONFIG = `# the owner's Hermes
model:
  default: some-model
personalities:
  kind: "You are kind, and this line is long enough to be folded by a writer that folds its lines at eighty columns."
skills:
  external_dirs:
  - /somewhere/mine
toolsets:
- web
mcp_servers:
  files:
    command: files-mcp
`;

function fixture({ hermes = true, openclaw = true }: { hermes?: boolean; openclaw?: boolean } = {}) {
  const root = makeTempRoot("nrv-hosts-"); roots.push(root);
  const home = path.join(root, "home");
  const bin = path.join(root, "bin");
  const hermesHome = path.join(home, ".hermes");
  const state = path.join(root, "openclaw");
  for (const dir of [home, bin, path.join(hermesHome, "profiles"), state]) fs.mkdirSync(dir, { recursive: true });
  const exe = (name: string) => path.join(bin, IS_WINDOWS ? `${name}.cmd` : name);
  if (hermes) writeFakeCli(bin, "hermes", "process.exit(0);\n");
  if (openclaw) writeFakeCli(bin, "openclaw", FAKE_OPENCLAW);
  const config = path.join(hermesHome, "config.yaml");
  fs.writeFileSync(config, HERMES_CONFIG, "utf8");
  fs.writeFileSync(path.join(state, "openclaw.json"), JSON.stringify({ gateway: { port: 1 } }), "utf8");
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !/^(NIRVANA_|HERMES_|OPENCLAW_)/.test(key)) env[key] = value;
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HERMES_HOME: hermesHome, NIRVANA_HERMES_BIN: exe("hermes"), NIRVANA_OPENCLAW_BIN: exe("openclaw"),
    OPENCLAW_STATE_DIR: state, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_HOME: path.join(home, ".nirvana"), NIRVANA_NO_UPDATE_CHECK: "1",
  });
  const nrv = (...args: string[]) => {
    const run = spawnSync(process.execPath, [HOSTS, ...args, "--json"], { env, encoding: "utf8", timeout: 60_000 });
    let doc: any = null;
    try { doc = JSON.parse(run.stdout.trim().split("\n").pop()!); } catch { /* asserted by the caller */ }
    return { status: run.status, doc, out: run.stdout + run.stderr };
  };
  const claw = () => JSON.parse(fs.readFileSync(path.join(state, "openclaw.json"), "utf8"));
  const calls = () => fs.existsSync(path.join(state, "calls.jsonl")) ? fs.readFileSync(path.join(state, "calls.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  return { nrv, config, hermesHome, state, claw, calls, read: () => fs.readFileSync(config, "utf8") };
}

describe("nrv hosts", () => {
  test("lists both, and the block any other agent takes", () => {
    const fx = fixture({ openclaw: false });
    const { doc, status, out } = fx.nrv("list");
    expect(status, out).toBe(0);
    expect(doc.hosts.map((host: any) => [host.id, host.state])).toEqual([["hermes", "off"], ["openclaw", "absent"]]);
    expect(doc.block.mcpServers.nirvana.args.at(-1)).toEndWith(path.join("harness", "scripts", "mcp.ts"));
  });

  test("Hermes: the skill and the tools go in, the rest of the file stays as it was, and both come out", () => {
    const fx = fixture();
    const added = fx.nrv("add", "hermes");
    expect(added.status, added.out).toBe(0);
    expect(added.doc).toMatchObject({ ok: true, changed: true, host: { state: "on", skill: true, tools: true } });
    // Hermes v0.23.6 retired /reload-mcp for /reload mcp; older builds know only the old name.
    expect(added.doc.next).toContain("/reload mcp");
    expect(added.doc.next).toContain("/reload-mcp before v0.23.6");
    expect(added.doc.backups.length).toBeGreaterThan(0);
    const now = parseYaml(fx.read());
    expect(now.skills.external_dirs).toEqual(["/somewhere/mine", BRIDGE, "${NIRVANA_PROJECT_SKILLS}"]);
    expect(Object.keys(now.mcp_servers)).toEqual(["files", "nirvana"]);
    expect(now.mcp_servers.nirvana.timeout).toBe(120);
    for (const line of HERMES_CONFIG.split("\n")) expect(fx.read()).toContain(line);
    expect(fx.nrv("add", "hermes").doc).toMatchObject({ ok: true, changed: false });
    const removed = fx.nrv("remove", "hermes");
    expect(removed.doc, removed.out).toMatchObject({ ok: true, changed: true, host: { state: "off" } });
    expect(fx.read()).toBe(HERMES_CONFIG);
    expect(fx.nrv("remove", "hermes").doc).toMatchObject({ ok: true, changed: false });
  });

  test("Hermes: what the installer's question wired is taken out too, and the person's own hooks stay", () => {
    const fx = fixture();
    fs.writeFileSync(fx.config, `${HERMES_CONFIG}hooks:
  pre_tool_call:
  - matcher: terminal
    command: my-own-hook
  - matcher: terminal|write_file|patch
    command: bun /x/audit-emit-from-hermes-hook.ts pre
    timeout: 5
  post_tool_call:
  - matcher: terminal|write_file|patch
    command: bun /x/audit-emit-from-hermes-hook.ts post
    timeout: 5
`, "utf8");
    const allowlist = path.join(fx.hermesHome, "shell-hooks-allowlist.json");
    fs.writeFileSync(allowlist, JSON.stringify({ approvals: [{ event: "pre_tool_call", command: "my-own-hook" }, { event: "pre_tool_call", command: "bun /x/audit-emit-from-hermes-hook.ts pre" }] }), "utf8");
    const { doc, out } = fx.nrv("remove", "hermes");
    expect(doc, out).toMatchObject({ ok: true, changed: true });
    expect(parseYaml(fx.read()).hooks).toEqual({ pre_tool_call: [{ matcher: "terminal", command: "my-own-hook" }] });
    expect(JSON.parse(fs.readFileSync(allowlist, "utf8")).approvals).toEqual([{ event: "pre_tool_call", command: "my-own-hook" }]);
  });

  test("Hermes: one half there is said, a config that cannot be read is left alone, and one not set up is told", () => {
    const fx = fixture();
    fs.writeFileSync(fx.config, HERMES_CONFIG.replace("  - /somewhere/mine\n", `  - ${BRIDGE}\n`), "utf8");
    expect(fx.nrv("list").doc.hosts[0].state).toBe("partial");
    fs.writeFileSync(fx.config, "skills: [unclosed\n", "utf8");
    const broken = fx.nrv("add", "hermes");
    expect(broken.status).not.toBe(0);
    expect(broken.doc.reason).toContain("invalid Hermes YAML");
    expect(fx.read()).toBe("skills: [unclosed\n");
    fs.rmSync(fx.config);
    expect(fx.nrv("add", "hermes").doc).toMatchObject({ ok: false, reason: "it was not set up yet: run `hermes setup` first" });
  });

  test("OpenClaw: through its own commands, the skill turned off in it when taken out, and on again when added", () => {
    const fx = fixture();
    const added = fx.nrv("add", "openclaw");
    expect(added.doc, added.out).toMatchObject({ ok: true, changed: true, host: { state: "on" } });
    expect(added.doc.backups).toHaveLength(1);
    expect(fx.claw()).toMatchObject({ gateway: { port: 1 }, mcp: { servers: { nirvana: { requestTimeoutMs: 120_000 } } } });
    expect(fs.existsSync(path.join(fx.state, "skills", "nirvana", "SKILL.md"))).toBe(true);
    expect(fx.calls().at(-1)).toEqual(["mcp", "reload"]);
    const before = fx.calls().length;
    expect(fx.nrv("add", "openclaw").doc).toMatchObject({ ok: true, changed: false });
    expect(fx.calls()).toHaveLength(before);

    expect(fx.nrv("remove", "openclaw").doc).toMatchObject({ ok: true, changed: true, host: { state: "off" } });
    expect(fx.claw().mcp.servers).toEqual({});
    expect(fx.claw().skills.entries.nirvana.enabled).toBe(false);
    expect(fs.existsSync(path.join(fx.state, "skills", "nirvana", "SKILL.md"))).toBe(true);
    expect(fx.nrv("remove", "openclaw").doc).toMatchObject({ ok: true, changed: false });
    expect(fx.nrv("add", "openclaw").doc).toMatchObject({ ok: true, changed: true, host: { state: "on" } });
  });

  test("OpenClaw: a server written up to 0.19.78, with the program alone, is still on, and adding writes it anew", () => {
    const fx = fixture();
    fx.nrv("add", "openclaw");
    const doc = fx.claw();
    const now = doc.mcp.servers.nirvana.args;
    doc.mcp.servers.nirvana.args = now.slice(-1);
    fs.writeFileSync(path.join(fx.state, "openclaw.json"), JSON.stringify(doc), "utf8");
    expect(fx.nrv("list").doc.hosts.find((host: any) => host.id === "openclaw")).toMatchObject({ state: "on", tools: true });
    expect(fx.nrv("add", "openclaw").doc).toMatchObject({ ok: true, changed: true, host: { state: "on" } });
    expect(fx.claw().mcp.servers.nirvana.args).toEqual(now);
  });

  test("OpenClaw: a server an earlier engine left is replaced", () => {
    const fx = fixture();
    fs.writeFileSync(path.join(fx.state, "openclaw.json"), JSON.stringify({ mcp: { servers: { nirvana: { command: "old", args: [] }, mine: { command: "x" } } } }), "utf8");
    expect(fx.nrv("add", "openclaw").doc).toMatchObject({ ok: true, changed: true, host: { state: "on" } });
    expect(Object.keys(fx.claw().mcp.servers).sort()).toEqual(["mine", "nirvana"]);
  });

  // The installed command is this wrapper: what it does not name is unknown to everyone.
  test.skipIf(IS_WINDOWS)("the nrv wrapper knows the command", () => {
    const run = spawnSync("bash", [path.join(SKILLS, "..", "bin", "nrv"), "hosts", "help"], { encoding: "utf8", env: { ...process.env, NIRVANA_SKILLS_DIR: SKILLS } });
    expect(`${run.stdout}${run.stderr}`).toContain("usage: nrv hosts");
  });

  test("one that is not on this computer, or that does not exist, is refused", () => {
    const fx = fixture({ hermes: false, openclaw: false });
    for (const id of ["hermes", "openclaw"]) expect(fx.nrv("add", id).doc).toMatchObject({ ok: false, reason: `it is not on this computer (no \`${id}\` command)` });
    const unknown = fx.nrv("add", "someclaw");
    expect(unknown.status).not.toBe(0);
    expect(unknown.out).toContain("which one? hermes|openclaw");
  });
});

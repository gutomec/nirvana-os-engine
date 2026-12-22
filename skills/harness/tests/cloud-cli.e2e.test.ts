// cloud-cli.e2e.test.ts — `nrv cloud` as a person types it, and one work from
// an agent's request to the text it reads back, through the real server, the
// real dispatch and a stand-in `claude` that writes one page.
import { afterAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { installService, launchAgent, removeService, serviceStatus, systemdUnit, UNIT, type ServicePlace } from "../lib/cloud/service.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const CLOUD = path.join(SKILLS, "harness", "scripts", "cloud.ts");
const root = makeTempRoot("nrv-cloud-");
afterAll(() => removeDir(root));

const home = path.join(root, "home");
const bin = path.join(root, "bin");
const project = path.join(root, "project");
for (const folder of [home, project]) fs.mkdirSync(folder, { recursive: true });
fs.mkdirSync(path.join(project, ".nirvana"));
fs.writeFileSync(path.join(project, ".nirvana", "project.yaml"), "name: project\n");
const PAGE = "<!doctype html><html><head><title>Spring</title></head><body><main><h1>Spring</h1><p>The spring collection arrives in March, with twelve pieces in linen and cotton for warm days.</p><p>Each piece is made to order and leaves the workshop in ten days, with free exchange for thirty.</p></main></body></html>";
writeFakeCli(bin, "claude", String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const prompt = await Bun.stdin.text();
fs.appendFileSync(path.join(${JSON.stringify(root)}, "calls.jsonl"), JSON.stringify({ secret: process.env.SERVER_SECRET_TOKEN ?? null, prompt }) + "\n");
// The folder of the delivery, as the brief's file names it.
const briefs = (prompt.match(/[^\s"'\x60]+\.md/g) ?? []).map((file) => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } });
for (const text of [prompt, ...briefs]) for (const [, folder] of text.matchAll(/output_path:\s*["\x60]?([^\s"'\x60]+)/g)) {
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "page.html"), ${JSON.stringify(PAGE)});
}
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "delivered", session_id: "sess-fake", total_cost_usd: 0.02 }));
`);

const env: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|HERMES_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
  env[key] = value;
}
Object.assign(env, {
  HOME: home, USERPROFILE: home, NIRVANA_HOME: home, SQUADS_DIR: path.join(home, "squads"), BUSINESSES_DIR: path.join(home, "businesses"), NIRVANA_SKILLS_DIR: SKILLS,
  NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"),
  HARNESS_LOGS_DIR: path.join(root, "logs"), NIRVANA_JOB_DB: path.join(root, "jobs.sqlite"), NIRVANA_CLOUD_DIR: path.join(root, "cloud"), NIRVANA_SCHEDULE_SYSTEM: "off",
  NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false", NIRVANA_NOTIFY_ON_FINISH: "off",
  NIRVANA_HERMES_BIN: path.join(root, "no-hermes"), PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
});

const cloud = (args: string[], more: Record<string, string> = {}) => {
  const r = spawnSync(process.execPath, [CLOUD, ...args], { cwd: project, env: { ...env, ...more }, encoding: "utf8", windowsHide: true, timeout: 30_000 });
  return { code: r.status, out: r.stdout, err: r.stderr, all: r.stdout + r.stderr };
};
const freePort = () => { const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") }); const { port } = server; server.stop(true); return port!; };

describe("the person's side", () => {
  test("nothing is open before they open it, and an unsafe address, port or folder is refused", () => {
    expect(cloud([]).out).toContain("usage: nrv cloud");
    expect(cloud(["add", "grok", "--project", project]).err).toContain("never opened");
    for (const args of [["--address", "http://nirvana.example.com"], ["--address", "https://nirvana.example.com", "--bind", "0.0.0.0"], ["--address", "https://nirvana.example.com", "--port", "80"], ["--adress", "https://nirvana.example.com"]]) expect(cloud(["open", "--no-service", ...args]).code).toBe(4);
    expect(fs.existsSync(path.join(root, "cloud", "door.json"))).toBe(false);
    expect(cloud(["open", "--no-service", "--address", "https://nirvana.example.com"]).code).toBe(0);
    expect(cloud(["add", "grok", "--project", home]).err).toContain("is not a project");
    expect(cloud(["add", "grok", "--project", path.parse(root).root]).err).toContain("is not a project");
    expect(cloud(["add", "grok", "--project", path.join(root, "missing")]).err).toContain("there is no folder");
    expect(cloud(["add", "gemini", "--project", project]).err).toContain("say which agent");
  });

  test("the key is told once, and a new one or a removal cuts the agent off", () => {
    const added = cloud(["add", "grok", "--project", project, "--daily", "5", "--ask"]);
    expect(added.out).toMatch(/nrvc_[A-Za-z0-9_-]{43}/);
    expect(added.out).toContain("https://nirvana.example.com/mcp");
    const key = /nrvc_[A-Za-z0-9_-]{43}/.exec(added.out)![0];
    for (const args of [["status"], ["status", "--json"], ["log"]]) expect(cloud(args).all).not.toContain(key);
    expect(JSON.parse(cloud(["status", "--json"]).out).agents[0]).toMatchObject({ id: "grok", daily: 5, ask: true });
    expect(JSON.stringify(JSON.parse(cloud(["status", "--json"]).out))).not.toMatch(/hash|secret|uid/);
    expect(cloud(["add", "grok", "--project", project]).err).toContain("already an agent");
    expect(/nrvc_\S+/.exec(cloud(["key", "grok"]).out)![0]).not.toBe(key);
    expect(cloud(["set", "grok", "--no-ask", "--daily", "7"]).out).toContain("at most 7 works");
    // What it may do besides looking: some of it, none, or all again, kept as nothing written.
    expect(cloud(["set", "grok", "--can", "start,answer"]).out).toContain("may only start work, pass your answers");
    expect(JSON.parse(cloud(["status", "--json"]).out).agents[0].can).toEqual(["start", "answer"]);
    expect(cloud(["set", "grok", "--can", "none"]).out).toContain("may only look");
    expect(cloud(["set", "grok", "--can", "approve"]).err).toContain("approve is not one");
    expect(JSON.parse(cloud(["status", "--json"]).out).agents[0].can).toEqual([]);
    expect(cloud(["set", "grok", "--can", "all"]).out).toContain("may start, change and stop work");
    expect(JSON.parse(cloud(["status", "--json"]).out).agents[0].can).toBeUndefined();
    // What waits in its inbox goes with it.
    const cloudDir = path.join(root, "cloud");
    const uid = JSON.parse(fs.readFileSync(path.join(cloudDir, "door.json"), "utf8")).agents[0].uid;
    const notice = { id: "n-1", agent: uid, at: new Date().toISOString(), kind: "work", project, work: "w-aaaaaa-000000", title: "Spring", text: "It ended." };
    fs.writeFileSync(path.join(cloudDir, "inbox.json"), JSON.stringify({ notices: [notice, { ...notice, id: "n-2", agent: "someone-else" }], followed: [{ work: "w-aaaaaa-000000", agent: uid, job: null, waiting: true, since: notice.at, told: [] }] }));
    expect(cloud(["remove", "grok"]).out).toContain("is out");
    expect(JSON.parse(cloud(["status", "--json"]).out).agents).toEqual([]);
    const left = JSON.parse(fs.readFileSync(path.join(cloudDir, "inbox.json"), "utf8"));
    expect(left.notices.map((item: { id: string }) => item.id)).toEqual(["n-2"]);
    expect(left.followed).toEqual([]);
  });

  test("a project may have powers of its own and a key its calls a minute; a project kept in the list keeps its powers", () => {
    const second = path.join(root, "shop");
    fs.mkdirSync(path.join(second, ".nirvana"), { recursive: true });
    fs.writeFileSync(path.join(second, ".nirvana", "project.yaml"), "name: shop\n");
    expect(cloud(["add", "muse", "--project", project, "--project", second, "--rate", "30"]).out).toContain("at most 30 calls a minute");
    const muse = () => JSON.parse(cloud(["status", "--json"]).out).agents.find((agent: { id: string }) => agent.id === "muse");
    expect(muse().rate).toBe(30);
    expect(cloud(["set", "muse", "--in", "shop", "--can", "start,answer"]).out).toContain("shop (there it may only start work, pass your answers");
    expect(muse().projects.find((item: { name: string }) => item.name === "shop").can).toEqual(["start", "answer"]);
    expect(cloud(["status"]).out).toContain("(here it may only start work, pass your answers");
    expect(cloud(["set", "muse", "--in", "nowhere", "--can", "none"]).err).toContain('has no project "nowhere"');
    expect(cloud(["set", "muse", "--in", "shop"]).err).toContain("--in names the project");
    // The list given again in another order: shop keeps what was set for it.
    cloud(["set", "muse", "--project", second, "--project", project]);
    expect(muse().projects[0]).toMatchObject({ name: "shop", can: ["start", "answer"] });
    expect(cloud(["set", "muse", "--in", "shop", "--can", "default"]).code).toBe(0);
    expect(muse().projects[0].can).toBeUndefined();
    expect(cloud(["set", "muse", "--rate", "off"]).out).toContain("no limit of calls a minute");
    expect(muse().rate).toBe("off");
    expect(cloud(["set", "muse", "--rate", "120"]).out).toContain("at most 120 calls a minute");
    expect(muse().rate).toBeUndefined();
    expect(cloud(["set", "muse", "--rate", "0"]).err).toContain("from 1 to");
    expect(cloud(["remove", "muse"]).code).toBe(0);
  });

  test("the log is saved whole as CSV or JSON Lines, of one agent when asked, never over a file", () => {
    const activity = path.join(root, "cloud", "activity.jsonl");
    fs.writeFileSync(activity, [
      { at: "2026-12-21T10:00:00.000Z", agent: "muse", what: "work_start", ok: true, detail: "w-1: spring page" },
      { at: "2026-12-21T10:01:00.000Z", agent: "grok", what: "work_change", ok: false, detail: "=SUM(A1)" },
      { at: "2026-12-21T10:02:00.000Z", agent: "muse", what: "work_status", ok: true },
    ].map(entry => JSON.stringify(entry)).join("\n") + "\n");
    const csv = path.join(root, "log.csv");
    expect(cloud(["log", "--export", csv]).out).toContain("3 calls saved in");
    expect(fs.readFileSync(csv, "utf8").split("\r\n")[2]).toBe('"2026-12-21T10:01:00.000Z","grok","work_change","no","\'=SUM(A1)"');
    if (process.platform !== "win32") expect(fs.statSync(csv).mode & 0o777).toBe(0o600);
    expect(cloud(["log", "--export", csv]).err).toContain("there is a file at");
    const lines = path.join(root, "muse.jsonl");
    expect(cloud(["log", "--agent", "muse", "--export", lines]).out).toContain("2 calls of muse saved in");
    expect(fs.readFileSync(lines, "utf8").trim().split("\n").map(line => JSON.parse(line).what)).toEqual(["work_start", "work_status"]);
    expect(cloud(["log", "--agent", "grok"]).out).toContain("grok  work_change");
    expect(cloud(["log", "--agent", "grok"]).out).not.toContain("muse");
    fs.rmSync(activity);
  });

  test("a work Nirvana-OS runs may look, and may not change who comes in", () => {
    const worker = { NIRVANA_DISPATCH_DEPTH: "1" };
    for (const args of [["open", "--address", "https://x.example.com"], ["add", "other", "--project", project], ["set", "grok", "--no-ask"], ["key", "grok"], ["approve", "w-aaaaaa-000000"], ["start"]]) {
      const refused = cloud(args, worker);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("only the person runs this");
    }
    expect(cloud(["status"], worker).code).toBe(0);
  });
});

test("one work, from the agent's request to the text it reads back", async () => {
  const port = freePort();
  expect(cloud(["open", "--no-service", "--address", "https://nirvana.example.com", "--port", String(port)]).code).toBe(0);
  const key = /nrvc_\S+/.exec(cloud(["add", "muse", "--project", project]).out)![0];
  const server = spawn(process.execPath, [CLOUD, "start"], { cwd: home, env: { ...env, SERVER_SECRET_TOKEN: "do-not-pass-me-on" }, stdio: "ignore", windowsHide: true });
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) });
    return (await response.json() as any).result as { content: { text: string }[]; isError?: boolean };
  };
  try {
    for (let i = 0; i < 80; i++) { if (await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false)) break; await Bun.sleep(100); }
    const begun = await call("work_start", { brief: "Write the launch page of the spring collection, in English, one page.", target: "agent-x" });
    expect(begun.content[0]!.text).toMatch(/w-[0-9a-z]+-[0-9a-f]{6}/);
    const id = /w-[0-9a-z]+-[0-9a-f]{6}/.exec(begun.content[0]!.text)![0];
    let seen = "";
    for (let i = 0; i < 12 && !/ended|stopped/.test(seen); i++) seen = (await call("work_status", { id, wait_s: 5 })).content[0]!.text;
    expect(seen).toContain("It ended");
    expect(seen).not.toContain(root);
    // Its end also waits in the agent's inbox, read once.
    const told = (await call("inbox_read", {})).content[0]!.text;
    expect(told).toContain(`Your work ${id}`);
    expect(told).toContain(`work_result (id "${id}")`);
    expect(told).not.toContain(root);
    expect((await call("inbox_read", {})).content[0]!.text).toBe("Nothing new.");
    const result = (await call("work_result", { id })).content[0]!.text;
    const calls = fs.readFileSync(path.join(root, "calls.jsonl"), "utf8").trim().split("\n").map(line => JSON.parse(line) as { secret: string | null; prompt: string });
    // The brief arrived (the generalist gets it as a file), and the server's own secrets did not.
    const given = (calls[0]!.prompt.match(/[^\s"'`]+\.md/g) ?? []).map(file => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } });
    expect(given.some(text => text.includes("launch page of the spring collection"))).toBe(true);
    expect(calls.map(item => item.secret)).toEqual(calls.map(() => null));
    expect(result).toContain("page.html");
    const file = /- (\S*page\.html)/.exec(result)![1]!;
    expect((await call("work_result", { id, file })).content[0]!.text).toContain("twelve pieces in linen");
    expect((await call("work_list", {})).content[0]!.text).toContain(id);
    expect(cloud(["log"]).out).toContain("work_start");
  } finally { server.kill(); }
}, 90_000);

describe("the service", () => {
  const command = { bun: "/opt/bun $x/bun", args: ["/e/cloud.ts", "start", "--service"], env: { PATH: "/usr/bin:/a b" }, log: "/h/service.log" };

  test("systemd keeps it open, leaves the works alone and gives them no way to root", () => {
    const unit = systemdUnit(command);
    for (const line of ["Restart=always", "KillMode=process", "NoNewPrivileges=yes", "UMask=0077", 'Environment="PATH=/usr/bin:/a b"', "WantedBy=default.target"]) expect(unit.split("\n")).toContain(line);
    expect(unit).toContain('ExecStart="/opt/bun $$x/bun" "/e/cloud.ts" "start" "--service"');
    expect(unit).not.toMatch(/User=|sudo /);
  });

  test("launchd's file holds the same command, escaped", () => {
    expect(launchAgent({ ...command, env: { PATH: "/a&b" } })).toContain("<string>/a&amp;b</string>");
  });

  test("installing starts it and asks to stay after sign-out, removing takes it away", () => {
    const asked: string[] = [];
    const file = path.join(root, "units", UNIT);
    const place: ServicePlace = {
      kind: "systemd", file, lingerDir: path.join(root, "linger"), user: "nirvana", uid: 1000,
      exec: (name, args) => { asked.push([name, ...args].join(" ")); return { status: 0, stdout: args.includes("is-active") ? "active\n" : "", stderr: "" }; },
    };
    const status = installService({ ...command, log: path.join(root, "cloud", "service.log") }, place);
    expect(status).toMatchObject({ installed: true, running: true });
    expect(status.note).toContain("enable-linger nirvana");
    expect(asked).toContain(`systemctl --user restart ${UNIT}`);
    expect(asked).toContain("loginctl enable-linger nirvana");
    removeService(place);
    expect(fs.existsSync(file)).toBe(false);
    expect(serviceStatus(place).installed).toBe(false);
    expect(() => installService(command, { ...place, kind: "none" })).toThrow("nrv cloud start");
    expect(() => installService(command, { ...place, kind: "none", systemd: true })).toThrow("sudo loginctl enable-linger nirvana");
  });
});

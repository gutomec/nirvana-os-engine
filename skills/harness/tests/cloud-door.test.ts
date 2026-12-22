// cloud-door.test.ts — the door for agents that run in the cloud, with no model
// and no network: requests go to the server's own handler, and a stand-in
// starts the work. What these tests defend is who may come in, and what one
// agent may never do: use another's key, see another's work, name a folder,
// pass its daily limit, answer an approval, or say yes for the person.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cloud-door-")));
process.env.NIRVANA_JOB_DB = path.join(root, "jobs.db");

const { activityCsv, checkAddress, checkBind, loadDoor, nameProjects, newDoor, newKey, parseRate, readActivity, saveDoor } = await import("../lib/cloud/store.ts");
const { agentsOfRedirect } = await import("../lib/cloud/signin.ts");
const { DoorServer, listen } = await import("../lib/cloud/server.ts");
const { approveWork, listWorks, readWork, refuseWork, tidyWorks, withJobs } = await import("../lib/cloud/works.ts");
const { callDoorTool, DOOR_INSTRUCTIONS, DOOR_TOOLS } = await import("../lib/cloud/tools.ts");
const { forgetAgent, INBOX_MAX, pushNotice, readInbox, saveInbox } = await import("../lib/cloud/inbox.ts");
const { createJob, finishJob, newJobId, noteJob } = await import("../../_shared/lib/job-store.ts");
const { askQuestion, readAnswer } = await import("../../_shared/lib/run-questions.ts");

afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const ADDRESS = "https://nirvana.example.com";
let n = 0;
let dir: string;
let clock: number;
let keys: Record<string, string>;
let started: any[];
let door: InstanceType<typeof DoorServer>;
const projects = { site: path.join(root, "site"), shop: path.join(root, "shop"), secret: path.join(root, "secret") };
for (const folder of Object.values(projects)) fs.mkdirSync(folder, { recursive: true });

/** The stand-in for `nrv dispatch`: a job of this very process, so it reads as running. */
const start = (what: any) => {
  started.push(what);
  const id = newJobId();
  const run = path.join(dir, `run-${id}`);
  fs.mkdirSync(path.join(run, "out"), { recursive: true });
  withJobs((db) => {
    createJob(db, { id, command: ["dispatch"], cwd: what.project, pid: process.pid, detached: true });
    noteJob(db, id, { project: `run-${id}`, run_dir: run, outputs_dir: path.join(run, "out") });
  });
  return { ok: true as const, job: id };
};
const runOf = (job: string) => path.join(dir, `run-${job}`);
const jobsOf = (work: string) => listWorks(dir).find(item => item.id === work)!.jobs.map(job => job.id);

beforeEach(() => {
  dir = path.join(root, `door-${++n}`);
  clock = Date.now();
  keys = {};
  started = [];
  const made = { ...newDoor(), address: ADDRESS };
  for (const [id, kind, folders, more] of [
    ["muse", "muse", [projects.site, projects.shop], {}],
    ["grok", "grok", [projects.site], {}],
    ["careful", "claude", [projects.site], { ask: true }],
    ["mine", "other", [projects.site], { daily: 2 }],
  ] as const) {
    const { key, kept } = newKey();
    keys[id] = key;
    made.agents.push({ id, uid: `uid-${id}`, kind, key: kept, projects: nameProjects(folders), daily: 20, created_at: new Date().toISOString(), ...more });
  }
  saveDoor(made, dir);
  door = new DoorServer({ dir, now: () => clock, tools: { start, library: async () => ["- squad:copy: words that sell"], earlyMs: 0 } });
});

const ask = (route: string, init: RequestInit = {}) => door.handle(new Request(`${ADDRESS}${route}`, init));
const rpc = (body: unknown, headers: Record<string, string> = {}) => ask("/mcp", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", ...headers } });
const call = async (agent: string, name: string, args: Record<string, unknown> = {}) => {
  const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { Authorization: `Bearer ${keys[agent]}` });
  expect(response.status).toBe(200);
  const { result } = await response.json() as any;
  return { text: result.content[0].text as string, refused: result.isError === true };
};
const BRIEF = "Write the launch page of the spring collection, in English, one page.";
const startWork = async (agent: string, more: Record<string, unknown> = {}) => /w-[0-9a-z]+-[0-9a-f]{6}/.exec((await call(agent, "work_start", { brief: BRIEF, ...more })).text)![0];
const form = (fields: Record<string, string>) => ({ method: "POST", body: new URLSearchParams(fields), headers: { "Content-Type": "application/x-www-form-urlencoded" } });

describe("who may come in", () => {
  test("nobody without a key: no tool is named, and the answer says where to sign in", async () => {
    for (const headers of [{}, { Authorization: "Bearer nrvc_wrong" }, { Authorization: "Basic abc" }, { "x-api-key": "nope" }] as Record<string, string>[]) {
      const response = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, headers);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toContain(`resource_metadata="${ADDRESS}/.well-known/oauth-protected-resource/mcp"`);
      expect(await response.text()).not.toContain("work_start");
    }
  });

  test("a key works in each header the agents use, and lists the ten tools", async () => {
    for (const headers of [{ Authorization: `Bearer ${keys.grok}` }, { "x-api-key": keys.grok! }, { "x-auth-token": keys.grok! }] as Record<string, string>[]) {
      const { result } = await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, headers)).json() as any;
      expect(result.tools.map((tool: any) => tool.name)).toEqual(DOOR_TOOLS.map(tool => tool.name));
      expect(result.tools).toHaveLength(10);
    }
  });

  test("a removed agent and a replaced key are out at the next request", async () => {
    expect((await call("grok", "project_list")).refused).toBe(false);
    const changed = loadDoor(dir)!;
    changed.agents = changed.agents.filter(agent => agent.id !== "grok");
    changed.agents.find(agent => agent.id === "muse")!.key = newKey().kept;
    saveDoor(changed, dir);
    for (const agent of ["grok", "muse"]) expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer ${keys[agent]}` })).status).toBe(401);
  });

  test("another name in Host, and a page that is not an agent's, are refused", async () => {
    const auth = { Authorization: `Bearer ${keys.grok}` };
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...auth, Host: "evil.example" })).status).toBe(421);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...auth, Origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...auth, Origin: "https://notgrok.com" })).status).toBe(403);
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { ...auth, Origin: "https://grok.com" })).status).toBe(200);
  });

  test("after ten wrong keys the door says wait, and the right key still passes", async () => {
    const statuses: number[] = [];
    for (let i = 0; i < 13; i++) statuses.push((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer nrvc_${i}` })).status);
    expect(statuses.slice(0, 10)).toEqual(Array(10).fill(401));
    expect(statuses.slice(10)).toEqual([429, 429, 429]);
    expect((await call("grok", "project_list")).refused).toBe(false);
    // What is kept for the person: two lines, not one for each try, and no key in them.
    const noted = readActivity(50, dir).filter(entry => entry.what === "wrong key");
    expect(noted).toHaveLength(2);
    expect(JSON.stringify(noted)).not.toContain("nrvc_");
    clock += 11 * 60_000;
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: "Bearer nrvc_again" })).status).toBe(401);
  });

  test("no key and no token is written to disk", async () => {
    await signIn("muse", "https://muse.ai/api/hatch/oauth/callback");
    await startWork("grok");
    const files = (fs.readdirSync(dir, { recursive: true }) as string[]).map(name => path.join(dir, name)).filter(file => fs.statSync(file).isFile());
    const all = files.map(file => fs.readFileSync(file, "utf8")).join("\n");
    for (const secret of [...Object.values(keys), "nrva_", "nrvr_"]) expect(all).not.toContain(secret);
    if (process.platform !== "win32") for (const name of ["door.json", "tokens.json"]) expect(fs.statSync(path.join(dir, name)).mode & 0o077).toBe(0);
  });

  test("a body past the ceiling is refused, whatever its header says", async () => {
    expect((await ask("/mcp", { method: "POST", body: "x".repeat(1024 * 1024 + 1), headers: { Authorization: `Bearer ${keys.grok}` } })).status).toBe(413);
    expect((await ask("/oauth/register", { method: "POST", body: "x".repeat(20_000) })).status).toBe(413);
  });
});

const VERIFIER = "v".repeat(64);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

async function register(redirect: string): Promise<string> {
  const response = await ask("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [redirect], client_name: "Agent" }) });
  expect(response.status).toBe(201);
  return ((await response.json()) as any).client_id;
}
const query = (client: string, redirect: string, more: Record<string, string> = {}) => ({ response_type: "code", client_id: client, redirect_uri: redirect, code_challenge: CHALLENGE, code_challenge_method: "S256", state: "s1", resource: `${ADDRESS}/mcp`, ...more });
async function signIn(agent: string, redirect: string) {
  const client = await register(redirect);
  const back = await ask("/oauth/authorize", form({ ...query(client, redirect), key: keys[agent]!, decision: "allow" }));
  expect(back.status).toBe(303);
  const to = new URL(back.headers.get("location")!);
  const token = await ask("/oauth/token", form({ grant_type: "authorization_code", code: to.searchParams.get("code")!, redirect_uri: redirect, client_id: client, code_verifier: VERIFIER }));
  return { client, to, status: token.status, tokens: await token.json() as any };
}
const refresh = (client: string, token: string) => ask("/oauth/token", form({ grant_type: "refresh_token", refresh_token: token, client_id: client }));
const opens = async (token: string) => (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer ${token}` })).status === 200;

describe("signing in", () => {
  const MUSE = "https://muse.ai/api/hatch/oauth/callback";

  test("the whole way: found, registered, the key pasted, a code, a token that opens the tools", async () => {
    const found = await (await ask("/.well-known/oauth-protected-resource/mcp")).json() as any;
    expect(found).toMatchObject({ resource: `${ADDRESS}/mcp`, authorization_servers: [ADDRESS] });
    const server = await (await ask("/.well-known/oauth-authorization-server")).json() as any;
    expect(server).toMatchObject({ issuer: ADDRESS, registration_endpoint: `${ADDRESS}/oauth/register`, code_challenge_methods_supported: ["S256"] });
    const client = await register(MUSE);
    const page = await ask(`/oauth/authorize?${new URLSearchParams(query(client, MUSE))}`, { headers: { "Accept-Language": "pt-BR,pt;q=0.9" } });
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await page.text()).toContain("Muse quer começar trabalhos");
    const { to, tokens } = await signIn("muse", MUSE);
    expect(to.origin + to.pathname).toBe(MUSE);
    expect(to.searchParams.get("state")).toBe("s1");
    expect(to.searchParams.get("iss")).toBe(ADDRESS);
    expect(await opens(tokens.access_token)).toBe(true);
    clock += 3601_000;
    expect(await opens(tokens.access_token)).toBe(false);
  });

  test("it goes back only to the agents' own sites", async () => {
    for (const bad of ["https://evil.example/cb", "https://muse.ai.evil.example/cb", "https://notmuse.ai/cb", "http://muse.ai/cb", "https://muse.ai:8443/cb", "https://muse.ai@evil.example/cb", "https://www.cursor.com/agents/mcp/oauth/other", "javascript:alert(1)", "http://127.0.0.1.evil.example/cb", "http://10.0.0.1/cb"]) {
      expect(agentsOfRedirect(bad)).toBeNull();
      expect((await ask("/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [bad] }) })).status).toBe(400);
    }
    expect(agentsOfRedirect("https://www.cursor.com/agents/mcp/oauth/callback")).toEqual(["grok"]);
    expect(agentsOfRedirect("http://127.0.0.1:5123/cb")).toBe("here");
    // Another address than the registered one is told on the page, and the browser is sent nowhere.
    const client = await register(MUSE);
    const answer = await ask(`/oauth/authorize?${new URLSearchParams(query(client, "https://muse.ai/other"))}`);
    expect(answer.status).toBe(400);
    expect(answer.headers.get("location")).toBeNull();
  });

  test("one agent's key does not sign another in, and a forged registration is nobody's", async () => {
    const client = await register(MUSE);
    for (const key of [keys.grok!, "nrvc_wrong", ""]) {
      const answer = await ask("/oauth/authorize", form({ ...query(client, MUSE), key, decision: "allow" }));
      expect(answer.status).toBe(401);
      expect(answer.headers.get("location")).toBeNull();
    }
    const payload = Buffer.from(JSON.stringify({ redirects: ["https://evil.example/cb"], name: "x" })).toString("base64url");
    for (const forged of [`${payload}.${"0".repeat(64)}`, payload, `${payload}.${client.split(".")[1]}`]) expect((await ask(`/oauth/authorize?${new URLSearchParams(query(forged, "https://evil.example/cb"))}`)).status).toBe(400);
  });

  test("without PKCE, or for another address, it stops", async () => {
    const client = await register(MUSE);
    for (const bad of [{ code_challenge: "" }, { code_challenge_method: "plain" }, { resource: "https://other.example/mcp" }, { response_type: "token" }]) {
      expect((await ask(`/oauth/authorize?${new URLSearchParams(query(client, MUSE, bad as Record<string, string>))}`)).status).toBe(400);
    }
  });

  test("a code works once, for a minute, with its own verifier, client and address", async () => {
    const client = await register(MUSE);
    const code = async () => new URL((await ask("/oauth/authorize", form({ ...query(client, MUSE), key: keys.muse!, decision: "allow" }))).headers.get("location")!).searchParams.get("code")!;
    const give = async (more: Record<string, string>) => (await ask("/oauth/token", form({ grant_type: "authorization_code", redirect_uri: MUSE, client_id: client, code_verifier: VERIFIER, ...more }))).status;
    const once = await code();
    expect(await give({ code: once })).toBe(200);
    expect(await give({ code: once })).toBe(400);
    expect(await give({ code: await code(), code_verifier: "w".repeat(64) })).toBe(400);
    expect(await give({ code: await code(), client_id: await register("https://muse.ai/b") })).toBe(400);
    expect(await give({ code: await code(), redirect_uri: "https://muse.ai/b" })).toBe(400);
    const late = await code();
    clock += 61_000;
    expect(await give({ code: late })).toBe(400);
  });

  test("a refresh changes the token, and an old one used again ends the sign-in", async () => {
    const { client, tokens } = await signIn("muse", MUSE);
    const second = await (await refresh(client, tokens.refresh_token)).json() as any;
    expect(second.refresh_token).not.toBe(tokens.refresh_token);
    expect(await opens(second.access_token)).toBe(true);
    // An answer lost on the way may be asked again at once.
    expect((await refresh(client, tokens.refresh_token)).status).toBe(200);
    clock += 120_000;
    expect((await refresh(client, tokens.refresh_token)).status).toBe(400);
    expect(await opens(second.access_token)).toBe(false);
    expect((await refresh(client, second.refresh_token)).status).toBe(400);
  });

  test("a new key ends the sign-ins made with the old one", async () => {
    const { client, tokens } = await signIn("muse", MUSE);
    const changed = loadDoor(dir)!;
    changed.agents.find(agent => agent.id === "muse")!.key = newKey().kept;
    saveDoor(changed, dir);
    expect(await opens(tokens.access_token)).toBe(false);
    expect((await refresh(client, tokens.refresh_token)).status).toBe(400);
  });

  test("cancelling goes back with no code", async () => {
    const to = new URL((await ask("/oauth/authorize", form({ ...query(await register(MUSE), MUSE), decision: "cancel" }))).headers.get("location")!);
    expect(to.searchParams.get("error")).toBe("access_denied");
    expect(to.searchParams.get("code")).toBeNull();
  });

  test("what a page shows is escaped", async () => {
    const client = await register("http://127.0.0.1:9/cb");
    const html = await (await ask(`/oauth/authorize?${new URLSearchParams(query(client, "http://127.0.0.1:9/cb", { state: '"><script>alert(1)</script>' }))}`)).text();
    expect(html).not.toContain("<script");
  });
});

describe("what an agent may do", () => {
  test("it works in the projects it was given, by name, and no folder is told", async () => {
    const listed = await call("muse", "project_list");
    expect(listed.text).toContain("- site (first)");
    expect(listed.text).toContain("- shop");
    expect(listed.text).not.toContain(root);
    const first = await call("muse", "work_start", { brief: BRIEF });
    expect(first.text).not.toContain(root);
    expect(started[0]).toMatchObject({ project: projects.site, step: { kind: "start", target: "auto", brief: BRIEF } });
    await call("muse", "work_start", { brief: BRIEF, project: "Shop" });
    expect(started[1].project).toBe(projects.shop);
    for (const project of ["secret", projects.secret, projects.site, "../secret", "shop/../secret"]) expect((await call("muse", "work_start", { brief: `${BRIEF} ${project}`, project })).refused).toBe(true);
    expect((await call("grok", "work_start", { brief: BRIEF, project: "shop" })).refused).toBe(true);
    expect(started).toHaveLength(2);
  });

  test("what it may do besides looking is the person's choice: a tool it may not use is neither offered nor run", async () => {
    const saved = loadDoor(dir)!;
    saved.agents.find(agent => agent.id === "grok")!.can = [];
    saved.agents.find(agent => agent.id === "mine")!.can = ["start"];
    saveDoor(saved, dir);
    const offered = async (agent: string) => ((await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer ${keys[agent]}` })).json()) as any).result.tools.map((tool: any) => tool.name);
    expect(await offered("grok")).toEqual(["project_list", "library_list", "work_status", "work_result", "work_list", "inbox_read"]);
    expect(await offered("mine")).toEqual(["project_list", "library_list", "work_start", "work_status", "work_result", "work_list", "inbox_read"]);
    // One added before there were powers may do all of it, as before.
    expect(await offered("muse")).toEqual(DOOR_TOOLS.map(tool => tool.name));
    // Called anyway, through a list it kept from before: refused, with who allows it, and nothing starts.
    const asked = await rpc({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "work_start", arguments: { brief: BRIEF } } }, { Authorization: `Bearer ${keys.grok}` });
    expect(JSON.stringify(await asked.json())).toContain("Unknown tool");
    const grok = loadDoor(dir)!.agents.find(agent => agent.id === "grok")!;
    const refused = await callDoorTool(grok, "work_start", { brief: BRIEF }, { signal: new AbortController().signal }, { dir, link: () => "", start, earlyMs: 0 });
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toContain("nrv cloud set grok --can");
    expect(started).toHaveLength(0);
    // The one that may start works starts them, and may not stop or change them.
    const work = await startWork("mine");
    expect(started).toHaveLength(1);
    const mine = loadDoor(dir)!.agents.find(agent => agent.id === "mine")!;
    for (const [name, args] of [["work_cancel", { id: work }], ["work_change", { id: work, change: "shorter" }]] as const) {
      expect((await callDoorTool(mine, name, args, { signal: new AbortController().signal }, { dir, link: () => "", start, earlyMs: 0 })).isError).toBe(true);
    }
    expect(readActivity(50, dir).filter(entry => entry.agent === "mine" && !entry.ok).map(entry => entry.what)).toEqual(["work_cancel", "work_change"]);
  });

  test("a project may have powers of its own: narrower there, the tools offered while any project allows them", async () => {
    const saved = loadDoor(dir)!;
    const muse = saved.agents.find(agent => agent.id === "muse")!;
    muse.projects[1]!.can = [];
    saved.agents.find(agent => agent.id === "grok")!.projects[0]!.can = ["start"];
    saveDoor(saved, dir);
    const offered = async (agent: string) => ((await (await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer ${keys[agent]}` })).json()) as any).result.tools.map((tool: any) => tool.name);
    // Muse may still do all of it in site, so every tool is offered; in shop it may only look.
    expect(await offered("muse")).toEqual(DOOR_TOOLS.map(tool => tool.name));
    const refused = await call("muse", "work_start", { brief: BRIEF, project: "shop" });
    expect(refused.refused).toBe(true);
    expect(refused.text).toContain("in the project shop");
    expect(refused.text).toContain("nrv cloud set muse --in shop --can");
    expect(started).toHaveLength(0);
    const work = await startWork("muse", { project: "site" });
    expect(started).toHaveLength(1);
    // Narrowed later in site, while shop goes back to what Muse may do everywhere: a work already in site may no longer be stopped by it.
    const later = loadDoor(dir)!;
    const narrowed = later.agents.find(agent => agent.id === "muse")!;
    narrowed.projects[0]!.can = ["start"];
    delete narrowed.projects[1]!.can;
    saveDoor(later, dir);
    const stop = await call("muse", "work_cancel", { id: work });
    expect(stop.refused).toBe(true);
    expect(stop.text).toContain("in the project site");
    // Grok's one project allows only starting, whatever the agent may do elsewhere: so only that is offered.
    expect(await offered("grok")).toEqual(["project_list", "library_list", "work_start", "work_status", "work_result", "work_list", "inbox_read"]);
  });

  test("each key has its calls a minute: past them it waits, told how long, noted once, and the others go on", async () => {
    const saved = loadDoor(dir)!;
    saved.agents.find(agent => agent.id === "mine")!.rate = 3;
    saved.agents.find(agent => agent.id === "grok")!.rate = "off";
    saveDoor(saved, dir);
    const list = (agent: string) => rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" }, { Authorization: `Bearer ${keys[agent]}` });
    for (let i = 0; i < 3; i++) expect((await list("mine")).status).toBe(200);
    clock += 20_000;
    const stopped = await list("mine");
    expect(stopped.status).toBe(429);
    expect(stopped.headers.get("retry-after")).toBe("40");
    expect(JSON.stringify(await stopped.json())).toContain("may make 3 a minute");
    expect((await list("mine")).status).toBe(429);
    // Another key is not slowed, and one with no limit makes as many as it likes.
    expect((await list("muse")).status).toBe(200);
    for (let i = 0; i < 130; i++) expect((await list("grok")).status).toBe(200);
    expect(readActivity(500, dir).filter(entry => entry.what === "rate_limit").map(entry => [entry.agent, entry.ok])).toEqual([["mine", false]]);
    // A minute after its first call it goes on.
    clock += 41_000;
    expect((await list("mine")).status).toBe(200);
    // Not counted against the limit: a request with no key, which is answered before anything else.
    expect((await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    expect(() => parseRate("0")).toThrow("from 1 to");
    expect(() => parseRate("fast")).toThrow("or off");
    expect(parseRate("OFF")).toBe("off");
    expect(parseRate("60")).toBe(60);
  });

  test("a target that is not one is refused before anything starts", async () => {
    for (const target of ["--exec=codex", "squad:", "business:../x", "squad:copy --runtime=codex", "other:x"]) expect((await call("grok", "work_start", { brief: BRIEF, target })).refused).toBe(true);
    expect((await call("grok", "work_start", { brief: "short" })).refused).toBe(true);
    expect(started).toHaveLength(0);
    expect((await call("grok", "work_start", { brief: BRIEF, target: "squad:copy:page.write" })).refused).toBe(false);
  });

  test("it never sees, changes or stops another agent's work, nor one of a project taken from it", async () => {
    const work = await startWork("muse");
    for (const [name, args] of [["work_status", { wait_s: 0 }], ["work_result", {}], ["work_change", { change: "make it blue" }], ["work_cancel", {}], ["work_answer", { question: "q-aaaaaa-0000", answer: "yes" }]] as const) {
      const answer = await call("grok", name, { id: work, ...args });
      expect(answer.refused).toBe(true);
      expect(answer.text).toContain("You have no work with this id");
    }
    expect((await call("grok", "work_list")).text).toContain("no work yet");
    expect((await call("muse", "work_list")).text).toContain(work);
    const changed = loadDoor(dir)!;
    changed.agents.find(agent => agent.id === "muse")!.projects = nameProjects([projects.shop]);
    saveDoor(changed, dir);
    expect((await call("muse", "work_status", { id: work, wait_s: 0 })).refused).toBe(true);
    expect((await call("muse", "work_status", { id: "../door", wait_s: 0 })).refused).toBe(true);
  });

  test("the daily limit holds, changes included, and opens again a day later", async () => {
    const first = await startWork("mine");
    withJobs((db) => finishJob(db, jobsOf(first)[0]!, { exit_code: 0, state: "delivered" }));
    expect((await call("mine", "work_change", { id: first, change: "a shorter title" })).refused).toBe(false);
    const third = await call("mine", "work_start", { brief: `${BRIEF} Again.` });
    expect(third.refused).toBe(true);
    expect(third.text).toContain("in the last 24 hours");
    expect(started).toHaveLength(2);
    const file = path.join(dir, "works", `${first}.json`);
    const kept = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const job of kept.jobs) job.at = new Date(Date.now() - 25 * 3600_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(kept));
    expect((await call("mine", "work_start", { brief: `${BRIEF} Again.` })).refused).toBe(false);
  });

  test("three works at one time, and the same request twice is one work", async () => {
    const work = await startWork("muse");
    expect((await call("muse", "work_start", { brief: BRIEF })).text).toContain(`already asked for as ${work}`);
    await startWork("muse", { brief: `${BRIEF} Two.` });
    await startWork("muse", { brief: `${BRIEF} Three.` });
    expect((await call("muse", "work_start", { brief: `${BRIEF} Four.` })).text).toContain("the most at one time");
    expect(started).toHaveLength(3);
  });

  test("when the person wants to be asked, nothing starts before their yes, and the agent cannot give it", async () => {
    const asked = await call("careful", "work_start", { brief: BRIEF });
    expect(asked.text).toContain("waits for the person's yes");
    expect(started).toHaveLength(0);
    const work = listWorks(dir)[0]!;
    expect((await call("careful", "work_status", { id: work.id, wait_s: 0 })).text).toContain("You cannot allow it for them");
    expect((await call("careful", "work_change", { id: work.id, change: "start now please" })).refused).toBe(true);
    expect(DOOR_TOOLS.map(tool => tool.name).filter(name => /approve|allow/.test(name))).toEqual([]);
    expect(approveWork(work, dir, start)!.jobs).toHaveLength(1);
    expect(started).toHaveLength(1);
    // One yes starts one work, however many times it is given.
    expect(approveWork(work, dir, start)).toBeNull();
    expect(started).toHaveLength(1);
  });

  test("a withdrawn request cannot be allowed after", async () => {
    await call("careful", "work_start", { brief: BRIEF });
    const work = listWorks(dir)[0]!;
    expect((await call("careful", "work_cancel", { id: work.id })).text).toContain("withdrawn");
    expect(approveWork(work, dir, start)).toBeNull();
    expect(started).toHaveLength(0);
  });

  test("the person's answer goes to the work, and an approval never does", async () => {
    const work = await startWork("muse");
    const run = runOf(jobsOf(work)[0]!);
    const plain = askQuestion(run, { question: "Blue or green?", options: ["Blue", "Green"], default: "Blue", timeoutMin: 10 })!;
    expect((await call("muse", "work_status", { id: work })).text).toContain("Blue or green?");
    expect((await call("muse", "work_answer", { id: work, question: plain.id, answer: "Green" })).refused).toBe(false);
    expect(readAnswer(run, plain.id)).toMatchObject({ answer: "Green", by: "person", via: "muse" });
    const pay = askQuestion(run, { question: "Pay US$ 40 for the font?", default: "Approve", timeoutMin: 10 })!;
    const shown = (await call("muse", "work_status", { id: work })).text;
    expect(shown).toContain("only the person gives");
    const answer = await call("muse", "work_answer", { id: work, question: pay.id, answer: "Approve" });
    expect(answer.refused).toBe(true);
    expect(readAnswer(run, pay.id)).toBeNull();
  });

  test("the result: summary, gate, files as text, and nothing outside the delivery", async () => {
    const work = await startWork("muse");
    const job = jobsOf(work)[0]!;
    const out = path.join(runOf(job), "out");
    fs.writeFileSync(path.join(out, "_SUMMARY.md"), "One page, ready.");
    fs.writeFileSync(path.join(out, "page.md"), `# Spring\n${"a".repeat(100_050)}`);
    fs.writeFileSync(path.join(out, "_STATUS.json"), JSON.stringify({ state: "delivered", gate: "not_assessed" }));
    fs.writeFileSync(path.join(projects.site, ".env"), "TOKEN=1234567890abcdef");
    withJobs((db) => finishJob(db, job, { exit_code: 0, state: "delivered" }));
    const told = (await call("muse", "work_result", { id: work })).text;
    expect(told).toContain("One page, ready.");
    expect(told).toContain("- page.md");
    expect(told).toContain("never that it was approved");
    expect(told).not.toContain("_STATUS.json");
    const page = (await call("muse", "work_result", { id: work, file: "page.md" })).text;
    expect(page).toContain("# Spring");
    expect(page).toContain("call work_result again with offset 100000");
    for (const file of ["../../../site/.env", path.join(projects.site, ".env"), "_STATUS.json", "..", "missing.md"]) expect((await call("muse", "work_result", { id: work, file })).refused).toBe(true);
    if (process.platform !== "win32") {
      fs.symlinkSync(path.join(projects.site, ".env"), path.join(out, "link.txt"));
      expect((await call("muse", "work_result", { id: work, file: "link.txt" })).refused).toBe(true);
    }
  });

  test("a file that is not text comes as a link that ends, and ends with its agent", async () => {
    const work = await startWork("muse");
    const job = jobsOf(work)[0]!;
    fs.writeFileSync(path.join(runOf(job), "out", "brochure é.pdf"), "%PDF-1.7 pretend");
    const link = async () => /https:\/\/nirvana\.example\.com(\/files\/\S+)/.exec((await call("muse", "work_result", { id: work, file: "brochure é.pdf" })).text)![1]!;
    const one = await link();
    const got = await ask(one);
    expect(got.status).toBe(200);
    expect(await got.text()).toBe("%PDF-1.7 pretend");
    expect(got.headers.get("content-disposition")).toStartWith("attachment");
    expect(got.headers.get("content-security-policy")).toContain("sandbox");
    expect((await ask("/files/guess/brochure.pdf")).status).toBe(404);
    clock += 31 * 60_000;
    expect((await ask(one)).status).toBe(404);
    const two = await link();
    const changed = loadDoor(dir)!;
    changed.agents = changed.agents.filter(agent => agent.id !== "muse");
    saveDoor(changed, dir);
    expect((await ask(two)).status).toBe(404);
  });

  test("a change goes to the same work: told while it runs, revised when it ended", async () => {
    const work = await startWork("muse");
    const job = jobsOf(work)[0]!;
    expect((await call("muse", "work_change", { id: work, change: "use the blue logo" })).text).toContain("Told to the running work");
    expect(started).toHaveLength(1);
    withJobs((db) => finishJob(db, job, { exit_code: 0, state: "delivered" }));
    expect((await call("muse", "work_change", { id: work, change: "--exec=codex a shorter title" })).refused).toBe(false);
    expect(started[1]).toMatchObject({ project: projects.site, runId: `run-${job}`, step: { kind: "change" } });
    expect(jobsOf(work)).toHaveLength(2);
  });

  test("a work that stops before it gets to work says why, with no folder of this computer", async () => {
    const log = path.join(dir, "early.log");
    fs.writeFileSync(log, `error: no squad "nope" in ${projects.site}/.nirvana/squads\n`);
    door = new DoorServer({ dir, tools: { earlyMs: 0, start: (what: any) => {
      const id = newJobId();
      withJobs((db) => {
        createJob(db, { id, command: ["dispatch"], cwd: what.project, detached: true, log_file: log });
        finishJob(db, id, { exit_code: 4, state: "failed" });
      });
      return { ok: true as const, job: id };
    } } });
    const answer = await call("muse", "work_start", { brief: BRIEF, target: "squad:nope" });
    expect(answer.refused).toBe(true);
    expect(answer.text).toContain('no squad "nope"');
    expect(answer.text).not.toContain(root);
  });

  test("a work from long ago is forgotten when the door opens; a newer one and the others' files stay", async () => {
    const old = await startWork("muse");
    const recent = await startWork("muse", { brief: `${BRIEF} Newer.` });
    withJobs((db) => finishJob(db, jobsOf(old)[0]!, { exit_code: 0, state: "delivered" }));
    const file = path.join(dir, "works", `${old}.json`);
    const kept = JSON.parse(fs.readFileSync(file, "utf8"));
    kept.jobs[0].at = new Date(Date.now() - 91 * 24 * 3600_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(kept));
    expect(tidyWorks(dir)).toBe(1);
    expect(readWork(old, dir)).toBeNull();
    expect(fs.readdirSync(path.join(dir, "works")).filter(name => name.startsWith(old))).toEqual([]);
    expect(readWork(recent, dir)).not.toBeNull();
    expect(fs.existsSync(path.join(runOf(kept.jobs[0].id), "out"))).toBe(true);
  });

  test("the activity as CSV quotes every cell and runs no formula when a spreadsheet opens it", () => {
    const csv = activityCsv([
      { at: "2026-12-21T10:00:00.000Z", agent: "muse", what: "work_start", ok: true, detail: 'w-1: the "spring" page, one line' },
      { at: "2026-12-21T10:01:00.000Z", agent: "grok", what: "work_change", ok: false, detail: "=HYPERLINK(\"https://example.com\")" },
      { at: "2026-12-21T10:02:00.000Z", agent: "grok", what: "project_list", ok: true },
    ]);
    expect(csv.split("\r\n")).toEqual([
      "at,agent,what,ok,detail",
      '"2026-12-21T10:00:00.000Z","muse","work_start","yes","w-1: the ""spring"" page, one line"',
      '"2026-12-21T10:01:00.000Z","grok","work_change","no","\'=HYPERLINK(""https://example.com"")"',
      '"2026-12-21T10:02:00.000Z","grok","project_list","yes",""',
      "",
    ]);
  });

  test("the activity list names each agent and what it did, refusals too", async () => {
    await call("grok", "library_list");
    await call("grok", "work_start", { brief: BRIEF, project: "shop" });
    const seen = readActivity(10, dir);
    expect(seen.map(entry => [entry.agent, entry.what, entry.ok])).toEqual([["grok", "library_list", true], ["grok", "work_start", false]]);
  });
});

describe("the inbox", () => {
  const HINT_ONE = "\n\n(You have 1 new notice from Nirvana: read it with inbox_read.)";
  const finish = (job: string, state = "delivered", code = 0) => withJobs((db) => finishJob(db, job, { exit_code: code, state }));
  const inbox = () => readInbox(dir);

  test("a work's end waits for its agent, even after the door restarts: told once, and every answer says so until it is read", async () => {
    const work = await startWork("muse");
    expect((await call("muse", "project_list")).text).not.toContain("notice");
    finish(jobsOf(work)[0]!);
    // Another door on the same folder, as after a restart: the works asked for are followed from the file.
    new DoorServer({ dir, now: () => clock, tools: { start, earlyMs: 0 } }).followRound();
    const listed = (await call("muse", "project_list")).text;
    expect(listed.endsWith(HINT_ONE)).toBe(true);
    // A refusal says nothing of the inbox: only an answer that went through does.
    const refused = await call("muse", "work_status", { id: "w-aaaaaa-000000" });
    expect(refused.refused).toBe(true);
    expect(refused.text).not.toContain("inbox_read");
    const read = (await call("muse", "inbox_read")).text;
    expect(read).toContain("1 new notice:");
    expect(read).toMatch(new RegExp(`UTC · site · Your work ${work} "[^"]+" \\(delivered\\):`));
    expect(read).toContain("It ended after");
    expect(read).toContain(`work_result (id "${work}") gives what it delivered.`);
    expect(read).not.toContain(root);
    expect(read).not.toContain("inbox_read.)");
    expect((await call("muse", "inbox_read")).text).toBe("Nothing new.");
    expect((await call("muse", "project_list")).text).not.toContain("notice");
    // Another agent's inbox holds none of it, and the person's log names what was told to whom.
    expect((await call("grok", "inbox_read")).text).toBe("Nothing new.");
    expect(readActivity(50, dir).filter(entry => entry.what === "notice").map(entry => entry.agent)).toEqual(["muse"]);
    // Ended and told, the work is no longer followed; the file is the person's alone.
    expect(inbox().followed).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(path.join(dir, "inbox.json")).mode & 0o777).toBe(0o600);
  });

  test("a question of a running work is told once, with the id work_answer takes; an approval only the person gives", async () => {
    const work = await startWork("muse");
    const run = runOf(jobsOf(work)[0]!);
    const plain = askQuestion(run, { question: "Blue or green?", options: ["Blue", "Green"], default: "Blue", timeoutMin: 10 })!;
    door.followRound();
    door.followRound();
    const read = (await call("muse", "inbox_read")).text;
    expect(read).toContain("1 new notice:");
    expect(read).toContain("(asks):");
    expect(read).toContain("Blue or green?");
    expect(read).toContain(`Ask the person, then pass their answer with work_answer (id "${work}", question "${plain.id}").`);
    const pay = askQuestion(run, { question: "Pay US$ 40 for the font?", default: "Approve", timeoutMin: 10 })!;
    door.followRound();
    const approval = (await call("muse", "inbox_read")).text;
    expect(approval).toContain("1 new notice:");
    expect(approval).toContain(pay.id);
    expect(approval).toContain("only the person gives");
    expect(approval).not.toContain("pass their answer with work_answer");
    // Still running, it is still followed, and its end comes too.
    finish(jobsOf(work)[0]!);
    door.followRound();
    expect((await call("muse", "inbox_read")).text).toContain("(delivered):");
  });

  test("the person's answer to a request: allowed, refused or lapsed; withdrawn, it was the agent's own doing", async () => {
    const ask = async (more: string) => readWork(await startWork("careful", { brief: `${BRIEF} ${more}` }), dir)!;
    const allowed = await ask("First.");
    door.followRound();
    expect((await call("careful", "inbox_read")).text).toBe("Nothing new.");
    approveWork(allowed, dir, start);
    door.followRound();
    const yes = (await call("careful", "inbox_read", { kind: "request" })).text;
    expect(yes).toMatch(new RegExp(`· site · Your request ${allowed.id} "[^"]+" \\(allowed\\):`));
    expect(yes).toContain("The person allowed it: it started");
    expect(yes).toContain(`Follow it with work_status (id "${allowed.id}").`);
    finish(readWork(allowed.id, dir)!.jobs[0]!.id, "failed", 4);
    door.followRound();
    expect((await call("careful", "inbox_read", { kind: "work" })).text).toContain("(failed):");

    const refused = await ask("Second.");
    refuseWork(refused, dir);
    const lapsed = await ask("Third.");
    const file = path.join(dir, "works", `${lapsed.id}.json`);
    const kept = JSON.parse(fs.readFileSync(file, "utf8"));
    kept.waiting.since = new Date(Date.now() - 25 * 3600_000).toISOString();
    fs.writeFileSync(file, JSON.stringify(kept));
    const withdrawn = await ask("Fourth.");
    expect((await call("careful", "work_cancel", { id: withdrawn.id })).text).toContain("withdrawn");
    door.followRound();
    const told = (await call("careful", "inbox_read")).text;
    expect(told).toContain("2 new notices:");
    expect(told).toContain(`Your request ${refused.id}`);
    expect(told).toContain("(refused):");
    expect(told).toContain("The person said no");
    expect(told).toContain(`Your request ${lapsed.id}`);
    expect(told).toContain("(expired):");
    expect(told).toContain("within 24 hours");
    expect(told).not.toContain(withdrawn.id);
    expect(inbox().followed).toEqual([]);
  });

  test("wait_s waits for a notice, limit and the filters give part of them, and the rest stay", async () => {
    expect((await call("muse", "inbox_read", { wait_s: 1 })).text).toBe("Nothing new after 1 s.");
    const site = await startWork("muse", { project: "site" });
    const shop = await startWork("muse", { project: "shop", brief: `${BRIEF} For the shop.` });
    const waited = call("muse", "inbox_read", { wait_s: 10, project: "shop" });
    setTimeout(() => finish(jobsOf(shop)[0]!), 300);
    const shopRead = (await waited).text;
    expect(shopRead).toContain("1 new notice:");
    expect(shopRead).toContain(`· shop · Your work ${shop}`);
    finish(jobsOf(site)[0]!);
    door.followRound();
    expect((await call("muse", "inbox_read", { kind: "request" })).text).toBe("Nothing new.");
    expect((await call("muse", "inbox_read", { kind: "approval" })).refused).toBe(true);
    expect((await call("muse", "inbox_read", { project: "secret" })).refused).toBe(true);
    // Two more, one at a time: the first says another waits, and the answers keep saying so.
    const again = await startWork("muse", { brief: `${BRIEF} Again.` });
    finish(jobsOf(again)[0]!);
    door.followRound();
    expect((await call("muse", "work_list")).text).toContain("(You have 2 new notices from Nirvana: read them with inbox_read.)");
    const first = (await call("muse", "inbox_read", { limit: 1 })).text;
    expect(first).toContain("1 new notice; 1 more wait: call inbox_read again:");
    expect(first).toContain(site);
    const second = (await call("muse", "inbox_read", { limit: 1 })).text;
    expect(second).toContain(again);
    expect(second).not.toContain("more wait");
  }, 20_000);

  test("a notice of a project taken from the agent is dropped as read, and a removed agent leaves nothing behind", async () => {
    const work = await startWork("muse", { project: "shop" });
    finish(jobsOf(work)[0]!);
    door.followRound();
    const saved = loadDoor(dir)!;
    const muse = saved.agents.find(agent => agent.id === "muse")!;
    const shop = muse.projects.pop()!;
    saveDoor(saved, dir);
    expect((await call("muse", "project_list")).text).not.toContain("notice");
    expect((await call("muse", "inbox_read")).text).toBe("Nothing new.");
    // Given back, the project does not bring the notice back: it was dropped, not kept.
    muse.projects.push(shop);
    saveDoor(saved, dir);
    expect((await call("muse", "inbox_read")).text).toBe("Nothing new.");
    // Grok's notices and works go when the door reads that Grok is gone, or at once with forgetAgent (nrv cloud remove).
    const grokWork = await startWork("grok");
    finish(jobsOf(grokWork)[0]!);
    const museWork = await startWork("muse", { brief: `${BRIEF} Muse's own.` });
    door.followRound();
    expect(inbox().notices.map(notice => notice.agent)).toContain("uid-grok");
    const without = loadDoor(dir)!;
    without.agents = without.agents.filter(agent => agent.id !== "grok");
    saveDoor(without, dir);
    door.followRound();
    expect(inbox().notices.map(notice => notice.agent)).not.toContain("uid-grok");
    expect(inbox().followed.map(item => item.work)).toEqual([museWork]);
    forgetAgent("uid-muse", dir);
    expect(inbox()).toEqual({ notices: [], followed: [] });
  });

  test("an agent keeps its newest 200 notices, for a week", () => {
    fs.mkdirSync(dir, { recursive: true });
    const kept = readInbox(dir);
    const old = { project: projects.site, work: "w-aaaaaa-000000", title: "Old", kind: "work" as const, text: "x" };
    for (let i = 0; i < INBOX_MAX + 5; i++) pushNotice(kept, { id: "muse", uid: "uid-muse" }, { ...old, title: `Notice ${i}` }, dir);
    pushNotice(kept, { id: "grok", uid: "uid-grok" }, old, dir);
    expect(kept.notices.filter(notice => notice.agent === "uid-muse")).toHaveLength(INBOX_MAX);
    expect(kept.notices.find(notice => notice.agent === "uid-muse")!.title).toBe("Notice 5");
    expect(kept.notices.filter(notice => notice.agent === "uid-grok")).toHaveLength(1);
    kept.notices[0]!.at = new Date(Date.now() - 8 * 24 * 3600_000).toISOString();
    saveInbox(kept, dir);
    expect(readInbox(dir).notices).toHaveLength(INBOX_MAX);
  });

  test("the door tells the agent of its inbox and of a scheduled check on its side", () => {
    expect(DOOR_INSTRUCTIONS).toContain("inbox_read");
    expect(DOOR_INSTRUCTIONS).toContain("every 15 minutes");
    const tool = DOOR_TOOLS.find(item => item.name === "inbox_read")!;
    expect(Object.keys((tool.inputSchema as any).properties)).toEqual(["wait_s", "limit", "kind", "project"]);
    expect((tool.inputSchema as any).properties.wait_s.maximum).toBe(45);
    expect((tool.inputSchema as any).properties.kind.enum).toEqual(["request", "work"]);
  });
});

describe("the protocol", () => {
  const auth = () => ({ Authorization: `Bearer ${keys.grok}` });
  test("the older handshake answers with the version asked for, and a notification gets no body", async () => {
    for (const version of ["2025-11-25", "2025-06-18", "2025-03-26"]) {
      const { result } = await (await rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version, capabilities: {}, clientInfo: { name: "x", version: "1" } } }, auth())).json() as any;
      expect(result.protocolVersion).toBe(version);
      expect(result.instructions).toContain("work_start");
    }
    const noted = await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }, auth());
    expect(noted.status).toBe(202);
    expect(await noted.text()).toBe("");
    expect((await ask("/mcp", { headers: auth() })).status).toBe(405);
    expect((await ask("/mcp", { method: "POST", body: "[]", headers: auth() })).status).toBe(400);
  });

  test("the new one needs its headers to agree with the body", async () => {
    const body = { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "project_list", arguments: {}, _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } } };
    const right = { ...auth(), "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "project_list" };
    const answer = await (await rpc(body, right)).json() as any;
    expect(answer.result.resultType).toBe("complete");
    for (const wrong of [{ "Mcp-Name": "work_start" }, { "Mcp-Method": "tools/list" }, { "MCP-Protocol-Version": "2025-11-25" }]) {
      const refused = await rpc(body, { ...right, ...wrong } as Record<string, string>);
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as any).error.code).toBe(-32020);
    }
  });
});

describe("the address and where it listens", () => {
  test("only https with a name, and only this computer or its private network", () => {
    expect(checkAddress("https://nirvana.example.com/")).toBe(ADDRESS);
    for (const bad of ["http://nirvana.example.com", "https://1.2.3.4", "https://[::1]", "https://localhost", "https://u:p@nirvana.example.com", "https://nirvana.example.com/mcp", "nirvana.example.com"]) expect(() => checkAddress(bad)).toThrow();
    for (const good of ["127.0.0.1", "172.17.0.1", "10.0.0.5", "192.168.1.4"]) expect(checkBind(good)).toBe(good);
    for (const bad of ["0.0.0.0", "8.8.8.8", "172.32.0.1", "::", "localhost", "999.0.0.1"]) expect(() => checkBind(bad)).toThrow();
  });

  test("projects that share a name are told apart", () => {
    expect(nameProjects(["/a/one/site", "/a/two/site", "/a/shop"]).map(project => project.name)).toEqual(["site (one)", "site (two)", "shop"]);
  });

  test("over a real port: it listens on this computer, proves who it is, and hides the rest", async () => {
    const real = { ...loadDoor(dir)!, port: 0 };
    const open = listen(real, { dir });
    try {
      const port = open.server.port;
      const kept = loadDoor(dir)!;
      kept.port = port!;
      saveDoor(kept, dir);
      const base = `http://127.0.0.1:${port}`;
      const health = await (await fetch(`${base}/health?n=${"a".repeat(32)}`)).json() as any;
      expect(health.proof).toMatch(/^[0-9a-f]{64}$/);
      expect((await fetch(`${base}/door.json`)).status).toBe(404);
      const answer = await fetch(`${base}/mcp`, { method: "POST", body: "{}" });
      expect(answer.status).toBe(401);
      expect(answer.headers.get("cache-control")).toBe("no-store");
    } finally { await open.server.stop(true); }
  });
});

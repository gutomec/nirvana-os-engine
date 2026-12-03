// Glance on loopback is one person's cockpit, and every page open in their
// browser can reach 127.0.0.1. Those pages are kept out: a request naming a
// host other than this instance (DNS rebinding) is refused, and so is a write
// from another origin or one whose body is not JSON (a cross-site form or a
// no-cors fetch), on every write route, the action endpoints included.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SETTINGS_SCHEMA } from "../../_shared/lib/settings.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";

const SCHEMA_VARIABLES = SETTINGS_SCHEMA.flatMap((spec) => [spec.env, ...(spec.envAliases ?? [])]).filter((name): name is string => !!name);
const SCRUBBED = [...SCHEMA_VARIABLES, "NIRVANA_PROJECT_ROOT", "NIRVANA_HOME", "HARNESS_LOGS_DIR", "MAESTRO_LOGS_DIR"];
const saved = new Map<string, string | undefined>();
beforeAll(() => { for (const name of SCRUBBED) { saved.set(name, process.env[name]); delete process.env[name]; } });
afterAll(() => { for (const [name, value] of saved) { if (value === undefined) delete process.env[name]; else process.env[name] = value; } });

const roots: string[] = [];
const servers: Array<{ close: () => void }> = [];
afterEach(() => {
  while (servers.length) { try { servers.pop()!.close(); } catch {} }
  while (roots.length) removeDir(roots.pop()!);
});

let nextPort = 58331;
async function start() {
  const root = makeTempRoot("nrv-glance-boundary-");
  roots.push(root);
  fs.mkdirSync(path.join(root, "home", ".nirvana"), { recursive: true });
  fs.mkdirSync(path.join(root, "project", ".nirvana"), { recursive: true });
  process.env.NIRVANA_HOME = path.join(root, "home");
  process.env.NIRVANA_PROJECT_ROOT = path.join(root, "project");
  const { startServer } = await import("../lib/glance/server.ts");
  const port = nextPort++;
  const server = await startServer({ port, open: false, idleMin: 60, allowActions: true, theme: "apple" });
  servers.push(server);
  return port;
}

const send = (port: number, target: string, init: RequestInit & { host?: string } = {}) => {
  const headers = new Headers(init.headers);
  if (init.host) headers.set("host", init.host);
  return fetch(`http://127.0.0.1:${port}${target}`, { ...init, headers });
};

describe("Glance browser boundary (loopback)", () => {
  test("a request naming another host is refused: DNS rebinding reaches nothing, reads included", async () => {
    const port = await start();
    expect((await send(port, "/api/health")).status).toBe(200);
    expect((await send(port, "/api/health", { host: `localhost:${port}` })).status).toBe(200);
    expect((await send(port, "/api/health", { host: `attacker.example:${port}` })).status).toBe(421);
    expect((await send(port, "/api/squads", { host: `attacker.example:${port}` })).status).toBe(421);
  });

  test("an action from another origin is refused, before anything starts", async () => {
    const port = await start();
    const response = await send(port, "/api/actions/index-squads", {
      method: "POST",
      headers: { origin: "https://attacker.example", "content-type": "application/json" },
      body: "{}",
    });
    expect(response.status).toBe(403);
    const jobs = (await (await send(port, "/api/actions/jobs")).json()) as { jobs: unknown[] };
    expect(jobs.jobs).toHaveLength(0);
  });

  test("a write whose body is not JSON is refused: a cross-site form or a no-cors fetch", async () => {
    const port = await start();
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x"]) {
      const response = await send(port, "/api/actions/index-squads", { method: "POST", headers: { "content-type": type }, body: "{}" });
      expect(response.status).toBe(415);
    }
  });

  test("the cockpit's own writes still pass: same origin, JSON or no body", async () => {
    const port = await start();
    const origin = `http://localhost:${port}`;
    const started = await send(port, "/api/actions/index-squads", { method: "POST", headers: { origin, "content-type": "application/json" }, body: "{}" });
    expect(started.status).toBe(202);
    const { job } = (await started.json()) as { job: { id: string } };
    const cancelled = await send(port, `/api/actions/jobs/${job.id}/cancel`, { method: "POST", headers: { origin: `http://127.0.0.1:${port}` } });
    expect(cancelled.status).toBe(200);
  });
});

// glance-idle-never.test.ts — `--idle-min 0` means the cockpit stays up: no
// watchdog is armed and /api/health says so. It used to mean "shut down on the
// first tick", the one-line reason a cockpit could not be left running.
// One server per file, like every glance test: the module keeps boot-time state.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import * as path from "node:path";
import { startServer, shutdown } from "../lib/glance/server.ts";

let instance: any;
beforeAll(async () => {
  instance = await startServer({ port: 0, open: false, idleMin: 0, allowActions: false, theme: "apple" } as any);
});
afterAll(() => { try { instance?.close(); } catch {} });

describe("glance --idle-min 0", () => {
  test("no idle timeout is advertised and the server keeps answering", async () => {
    const health = await (await fetch(`http://127.0.0.1:${instance.port}/api/health`)).json();
    expect(health.ok).toBe(true);
    expect(health.idle_timeout_ms).toBeNull();
    expect((await fetch(`http://127.0.0.1:${instance.port}/api/health`)).status).toBe(200);
  }, 30_000);

  test("shutdown tolerates a disarmed watchdog", () => {
    let stopped = false; let code = -1;
    shutdown({ stop() { stopped = true; } }, null, () => {}, (c) => { code = c; }, "/nonexistent/pid");
    expect(stopped).toBe(true);
    expect(code).toBe(0);
  });
});

describe("glance opened by an app", () => {
  test("it stops by itself once that app is gone, with no idle limit", async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => { const at = (probe.address() as AddressInfo).port; probe.close(() => resolve(at)); });
    });
    const app = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    const server = spawn(process.execPath, [path.join(import.meta.dir, "..", "scripts", "glance.ts"), "--no-open", "--read-only", "--port", String(port), "--idle-min", "0"], {
      stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, NIRVANA_GLANCE_PARENT_PID: String(app.pid) },
    });
    try {
      const ended = new Promise<number | null>((resolve) => server.on("exit", resolve));
      await new Promise<void>((resolve) => server.stderr.on("data", (chunk) => { if (String(chunk).includes("up on")) resolve(); }));
      expect(server.exitCode).toBeNull();
      app.kill("SIGKILL");
      expect(await ended).toBe(0);
    } finally {
      app.kill("SIGKILL");
      server.kill("SIGKILL");
    }
  }, 30_000);
});

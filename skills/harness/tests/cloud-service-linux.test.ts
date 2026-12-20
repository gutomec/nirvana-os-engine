// cloud-service-linux.test.ts — the door's service on a real systemd, as on a
// server. It installs a user service under the machine's own name for it, so it
// runs only on the throwaway Ubuntu machines of this repository's checks, never
// on somebody's computer.
import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const throwaway = process.platform === "linux" && process.env.GITHUB_ACTIONS === "true" && process.env.RUNNER_ENVIRONMENT === "github-hosted";
const CLOUD = path.resolve(import.meta.dir, "..", "scripts", "cloud.ts");

test.if(throwaway)("on a real systemd: it opens, gives no way to root, comes back when killed, and closes", async () => {
  const user = os.userInfo();
  const env: NodeJS.ProcessEnv = { ...process.env, XDG_RUNTIME_DIR: `/run/user/${user.uid}` };
  delete env.NODE_ENV;
  delete env.NIRVANA_SCHEDULE_SYSTEM;
  // A server has a user manager because somebody signs in; these machines get one by lingering.
  spawnSync("sudo", ["-n", "loginctl", "enable-linger", user.username]);
  const systemctl = (...args: string[]) => spawnSync("systemctl", ["--user", ...args], { env, encoding: "utf8" });
  for (let i = 0; i < 40 && systemctl("show-environment").status !== 0; i++) await Bun.sleep(250);
  expect(systemctl("show-environment").stderr).toBe("");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cloud-service-"));
  env.NIRVANA_CLOUD_DIR = path.join(dir, "cloud");
  const port = 7900 + Math.floor(Math.random() * 90);
  // As after `su`: the door finds the user's manager without the variable.
  const { XDG_RUNTIME_DIR: _unset, ...bare } = env;
  const cloud = (...args: string[]) => spawnSync(process.execPath, [CLOUD, ...args], { env: bare, encoding: "utf8", timeout: 60_000 });
  const up = async () => { for (let i = 0; i < 60; i++) { if (await fetch(`http://127.0.0.1:${port}/health`).then(r => r.ok, () => false)) return true; await Bun.sleep(250); } return false; };
  const pid = () => systemctl("show", "-p", "MainPID", "--value", "nirvana-cloud.service").stdout.trim();
  try {
    const opened = cloud("open", "--address", "https://nirvana.example.com", "--port", String(port));
    expect(opened.stderr).toBe("");
    expect(opened.stdout).toContain("stays open on its own");
    expect(await up()).toBe(true);
    const unit = path.join(os.homedir(), ".config", "systemd", "user", "nirvana-cloud.service");
    expect(spawnSync("systemd-analyze", ["--user", "verify", unit], { env, encoding: "utf8" }).stderr).not.toContain("nirvana-cloud");
    expect(JSON.parse(cloud("status", "--json").stdout).service).toMatchObject({ kind: "systemd", installed: true, running: true });
    // No privilege can be gained from inside it, and its files are its owner's alone.
    expect(fs.readFileSync(`/proc/${pid()}/status`, "utf8")).toMatch(/NoNewPrivs:\s+1/);
    expect(fs.statSync(path.join(env.NIRVANA_CLOUD_DIR!, "door.json")).mode & 0o077).toBe(0);

    const before = pid();
    process.kill(Number(before), "SIGKILL");
    for (let i = 0; i < 60 && (pid() === before || pid() === "0"); i++) await Bun.sleep(250);
    expect(await up()).toBe(true);
    expect(pid()).not.toBe(before);

    cloud("close");
    expect(fs.existsSync(unit)).toBe(false);
    expect(await fetch(`http://127.0.0.1:${port}/health`).then(() => true, () => false)).toBe(false);
  } finally {
    cloud("close");
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

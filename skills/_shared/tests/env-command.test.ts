// `nrv env`: an agent creates a project's environment file and learns its names, and no value ever comes out.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { envNames, envValue } from "../scripts/env.ts";

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-env-"));
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

function nrvEnv(...args: string[]): { code: number; out: string } {
  const done = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "..", "scripts", "env.ts"), ...args], { cwd: DIR, stdout: "pipe", stderr: "pipe" });
  return { code: done.exitCode, out: `${done.stdout}${done.stderr}` };
}
const text = (name: string) => fs.readFileSync(path.join(DIR, name), "utf8");

describe("nrv env", () => {
  test("creates the file for its owner alone, empty names included, and adds to it", () => {
    const made = nrvEnv("set", ".env.local", "ANTHROPIC_API_KEY", "AI_ASSIST=on");
    expect(made.code).toBe(0);
    expect(made.out).toContain("ANTHROPIC_API_KEY: empty");
    expect(made.out).toContain("AI_ASSIST: has a value");
    expect(text(".env.local")).toBe("ANTHROPIC_API_KEY=\nAI_ASSIST=on\n");
    if (process.platform !== "win32") expect(fs.statSync(path.join(DIR, ".env.local")).mode & 0o777).toBe(0o600);
    expect(nrvEnv("set", ".env.local", "PORT=3000", "ANTHROPIC_API_KEY").code).toBe(0);
    expect(text(".env.local")).toBe("ANTHROPIC_API_KEY=\nAI_ASSIST=on\nPORT=3000\n");
  });

  test("a value already there stays unless replacing it was asked for, and the rest of the file is not touched", () => {
    fs.writeFileSync(path.join(DIR, ".env"), "# mine\nexport KEY=sk-secret-1 # note\n\nEMPTY=\nLAST=x");
    const refused = nrvEnv("set", ".env", "KEY=other", "EMPTY=now");
    expect(refused.code).toBe(1);
    expect(refused.out).toContain("KEY already had a value");
    expect(refused.out).not.toContain("sk-secret-1");
    expect(text(".env")).toBe("# mine\nexport KEY=sk-secret-1 # note\n\nEMPTY=now\nLAST=x");
    expect(nrvEnv("set", ".env", "KEY=a b", "NEW", "--replace").code).toBe(0);
    expect(text(".env")).toBe("# mine\nexport KEY='a b'\n\nEMPTY=now\nLAST=x\nNEW=\n");
  });

  test("names prints names only: not a value, a line of a key in several lines, or a word that is no variable", () => {
    const secret = ["TOKEN=tok-123", 'PEM="-----BEGIN KEY-----', "MIIEabc=", "zzz_yyy=", '-----END KEY-----"', "stray words", "BLANK=''", "NOTE= # nothing", "PORT=1"].join("\n");
    fs.writeFileSync(path.join(DIR, ".env.production"), secret);
    const { code, out } = nrvEnv("names", ".env.production");
    expect(code).toBe(0);
    expect(out.split("\n").filter((line) => line.startsWith("  "))).toEqual(["  TOKEN: has a value", "  PEM: has a value", "  BLANK: empty", "  NOTE: empty", "  PORT: has a value"]);
    for (const hidden of ["tok-123", "MIIE", "zzz_yyy", "BEGIN", "stray"]) expect(out).not.toContain(hidden);
    expect(envNames(secret).find((item) => item.name === "PEM")).toEqual({ name: "PEM", filled: true, from: 1, to: 4 });
  });

  test("only environment files, and a mistaken word is not repeated", () => {
    fs.writeFileSync(path.join(DIR, "notes.txt"), "A=1\n");
    expect(nrvEnv("names", "notes.txt").code).toBe(4);
    expect(nrvEnv("set", "notes.txt", "A=2").code).toBe(4);
    const wrong = nrvEnv("set", ".env.local", "sk-live-999");
    expect(wrong.code).toBe(4);
    expect(wrong.out).not.toContain("sk-live-999");
    expect(nrvEnv("names", ".env.none").code).toBe(1);
  });

  test.skipIf(process.platform === "win32")("what it writes is read back the same by a shell", () => {
    const values = ["plain-1.2", "two words", "a#b", "$HOME `x`", 'say "hi"', "it's fine", ""];
    fs.writeFileSync(path.join(DIR, ".env.test"), values.map((value, n) => `V${n}=${envValue(value)}`).join("\n"));
    const shell = Bun.spawnSync(["sh", "-c", `set -a; . ./.env.test; set +a; "${process.execPath}" -e 'console.log(JSON.stringify([0,1,2,3,4,5,6].map(n => process.env["V" + n])))'`], { cwd: DIR, env: { PATH: process.env.PATH ?? "" } });
    expect(JSON.parse(String(shell.stdout))).toEqual(values);
    expect([envValue("two\nlines"), envValue(`it's "$x"`)]).toEqual([null, null]);
  });
});

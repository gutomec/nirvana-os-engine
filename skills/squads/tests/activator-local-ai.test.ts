// activator-local-ai.test.ts — an AI model, and a program that runs one on this
// computer, are installed only once the user said yes; what is no such thing is
// installed as before.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const R = fs.mkdtempSync(path.join(os.tmpdir(), "local-ai-"));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));
const ACTIVATOR = path.resolve(import.meta.dir, "..", "lib", "activator.js");

function activate(slug: string, deps: string, ...args: string[]) {
  const dir = path.join(R, "squads", slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "squad.yaml"), `name: ${slug}\nversion: 1.0.0\n`);
  fs.writeFileSync(path.join(dir, "dependencies.yaml"), deps);
  const r = spawnSync(process.execPath, [ACTIVATOR, "activate", slug, ...args], { encoding: "utf8", env: { ...process.env, NIRVANA_SKILLS_DIR: path.resolve(import.meta.dir, "..", ".."), NIRVANA_RESOLVED_SQUAD_PATH: dir, NIRVANA_STATE_DIR: path.join(R, "state", slug), NIRVANA_HOME: R } });
  return { code: r.status, json: JSON.parse(r.stdout) };
}
const model = (extra = "") => `models:\n  - name: tiny\n    source: url\n    url: "http://127.0.0.1:9/tiny.bin"\n    filename: tiny.bin\n    install_to: "${path.join(R, "models").replace(/\\/g, "/")}"\n    size_gb: 0.1\n${extra}`;

describe("AI that runs on this computer", () => {
  test("a model is asked for whatever its size, and an optional one is only named", () => {
    const asked = activate("asks", model());
    expect(asked.code).toBe(2);
    expect(asked.json.steps.models.items[0].status).toBe("confirmation_required");
    expect(asked.json.steps.models.items[0].reason).toContain("the user decides");
    const named = activate("names", model("    optional: true\n"));
    expect(named.code).toBe(0);
    expect(named.json.steps.models.items[0].status).toBe("optional_missing");
    expect(fs.existsSync(path.join(R, "models"))).toBe(false);
    // With the yes it goes for it (nothing answers at that address).
    expect(activate("goes", model(), "--confirm-heavy").json.steps.models.items[0].status).toBe("download_failed");
  }, 60_000);

  test("a program that runs models is asked for; any other tool is not", () => {
    const tool = (name: string, cmd: string) => `system:\n  - name: ${name}\n    check: "definitely-not-here-xyz"\n    install:\n${["darwin", "linux", "win32"].map((p) => `      ${p}: "${cmd}"`).join("\n")}\n`;
    const asked = activate("transcribes", tool("whisper-cli", "echo-nothing install whisper-cpp")).json.steps.system[0];
    expect(asked.status).toBe("confirmation_required");
    expect(asked.reason).toContain("runs AI models on this computer");
    expect(activate("edits", tool("ffmpeg", "echo-nothing install ffmpeg")).json.steps.system[0].status).not.toBe("confirmation_required");
  }, 60_000);
});

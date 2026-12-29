// models-command.test.ts — `nrv models`: the catalog Nirvana Desktop keeps, best
// placed first, answered from one file with nothing asked of any program.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ownToolsDirective } from "../../_shared/lib/runtime-abilities.ts";

const HOST = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-models-"));
const FILE = path.join(HOST, "model-catalog.json");
const SCRIPT = path.resolve(import.meta.dir, "..", "scripts", "models.ts");
afterAll(() => fs.rmSync(HOST, { recursive: true, force: true }));

/** With an empty PATH: a program asked for its models would fail the run. */
function models(...args: string[]) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", env: { ...process.env, NIRVANA_HOST_DIR: HOST, PATH: HOST } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const model = (runtime: string, id: string, places: Record<string, number>, more: object = {}) => ({ runtime, id, label: id.toUpperCase(), kind: "chat", reads: ["text", "image"], writes: ["text"], context: 1_050_000, places, ...more });

describe("nrv models", () => {
  test("a model's list price, and what the program hears, only where they are known", () => {
    fs.writeFileSync(FILE, JSON.stringify({ readAt: "", boards: [], models: [model("claude-code", "opus", {}, { price: { input: 4, output: 20 } }), model("claude-code", "own", {}), model("antigravity-cli", "gemini", {}), model("codex", "gpt", {})] }));
    const claude = models("claude").out;
    expect(claude).toContain("holds 1,050,000 tokens, list price $4 in and $20 out");
    expect(claude).toContain("on a subscription they tell only how fast a model uses up its limit");
    expect(claude).toContain("It does not hear a sound file");
    expect(claude.split("\n").find((l) => l.startsWith("- own"))).not.toContain("price");
    expect(models("antigravity-cli").out).toContain("It hears the speech of a sound file");
    expect(models("antigravity-cli").out).not.toContain("List prices");
    expect(models("codex").out).toContain("Only its model gpt-6.3-astra hears the speech of a sound file");
    expect(models("opencode").out).not.toMatch(/hear/);
    fs.rmSync(FILE);
  });

  test("with no catalog it says so at once, and how each runtime lists its own", () => {
    const { code, out } = models("codex");
    expect(code).toBe(0);
    expect(out).toContain("No model catalog here");
    expect(out).toContain("- codex: codex debug models");
    expect(out).not.toContain("agy models");
  });

  describe("with the one the app keeps", () => {
    beforeAll(() => fs.writeFileSync(FILE, JSON.stringify({
      readAt: "2026-12-28T10:00:00Z",
      boards: [{ id: "agent", name: "agent work", published: "2026-12-23", total: 81 }, { id: "webdev", name: "web development", published: "2026-12-24", total: 177 }, { id: "text-to-image", name: "image generation", published: null, total: 90 }],
      models: [
        model("codex", "gpt-astra", { agent: 2, webdev: 3 }, { default: true }),
        model("codex", "gpt-luna", { agent: 48, webdev: 1 }),
        model("codex", "gpt-old", {}),
        model("codex", "gpt-image", { "text-to-image": 4 }, { kind: "image" }),
        model("claude-code", "default", {}, { default: true }),
        model("claude-code", "fable", { agent: 1 }),
        ...Array.from({ length: 70 }, (_, n) => model("pi", `m${n}`, {})),
      ],
    })));

    test("one runtime: every model in the order kept, with its places, what it reads and what the runtime makes", () => {
      const { code, out } = models("codex");
      expect(code).toBe(0);
      const lines = out.split("\n");
      expect(lines[0]).toContain("as published up to 2026-12-24");
      expect(lines[1]).toBe("- gpt-astra (GPT-ASTRA), its default: agent work #2, web development #3; reads text, image, writes text, holds 1,050,000 tokens");
      expect(lines[3]).toContain("in no ranking");
      expect(out).toContain("It makes text and code, and with a generator of its own it makes and edits images.");
      expect(out).toContain("The best image model of its maker in the rankings is GPT-IMAGE (image generation #4); its generator picks the one it uses.");
    });

    test("the name a person uses, all of them in JSON, and the best of each with no runtime", () => {
      expect(models("claude").out).toContain("- fable (FABLE): agent work #1");
      expect(models("claude").out).not.toContain("- default");
      expect(JSON.parse(models("codex", "--format=json").out).models.length).toBe(4);
      const all = models().out;
      expect(all).toContain("- codex (3 models): gpt-astra (agent work #2); gpt-luna (web development #1); gpt-image (image generation #4)");
      expect(all).toContain("- claude-code (1 model): fable (agent work #1)");
    });

    test("a long list is cut and says how to see the rest; an unknown runtime names those there are", () => {
      expect(models("pi").out).toContain("- and 10 more, placed below these or in no ranking: nrv models pi --all");
      expect(models("pi", "--all").out).toContain("- m69");
      const none = models("nobody");
      expect(none.code).toBe(4);
      expect(none.err).toContain("These have some: codex, claude-code, pi");
    });

    test("a file that is not the catalog counts as none", () => {
      const kept = fs.readFileSync(FILE);
      fs.writeFileSync(FILE, "{");
      expect(models().out).toContain("No model catalog here");
      fs.writeFileSync(FILE, kept);
    });
  });

  test("every worker is told of it", () => {
    expect(ownToolsDirective("codex")).toContain("`nrv models [<runtime>]`, answered at once");
  });
});

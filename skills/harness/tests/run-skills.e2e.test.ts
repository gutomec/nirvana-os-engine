// run-skills.e2e.test.ts — the skills of a run, through the real scripts (0.19.42).
//
//   - every skill the pick names reaches the worker, by path, with the ones they point to;
//   - the audit says which of them the worker opened;
//   - a person's change brings a skill the run did not have; a correction of the judge asks for no new pick.
//
// Hermetic: a fake `claude` CLI, a temporary HOME, catalog and ledger, no LLM and no network.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { addToCatalog } from "../../_shared/lib/skill-catalog.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { makeTempRoot, removeDir } from "./helpers/temp-dirs.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const SKILLS = path.resolve(import.meta.dir, "..", "..");
const PROJECT = "film";

// The pick answers what FAKE_PICK says. The worker opens the skills FAKE_OPEN names, at the paths it was given, and writes its file.
const FAKE_CLAUDE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
const argv = process.argv.slice(2);
const file = argv.indexOf("--append-system-prompt-file");
const said = fs.readFileSync(0, "utf8") + "\n" + argv.join("\n") + (file >= 0 ? "\n" + fs.readFileSync(argv[file + 1], "utf8") : "");
const picking = said.includes("You pick Agent Skills");
const capture = process.env.FAKE_CAPTURE_DIR;
const n = fs.readdirSync(capture).length + 1;
fs.writeFileSync(path.join(capture, "call-" + String(n).padStart(2, "0") + ".json"), JSON.stringify({ picking, resumed: argv.includes("--resume"), said }));
let result = "done";
if (picking) result = JSON.stringify({ skills: (process.env.FAKE_PICK ?? "").split(",").filter(Boolean), registry_keywords: null });
else {
  for (const id of (process.env.FAKE_OPEN ?? "").split(",").filter(Boolean)) {
    const line = said.split("\n").find((l) => l.startsWith("- " + id + ": "));
    fs.readFileSync(line.slice(id.length + 4, line.indexOf("SKILL.md") + 8), "utf8");
  }
  fs.mkdirSync(process.env.FAKE_OUT, { recursive: true });
  fs.writeFileSync(path.join(process.env.FAKE_OUT, "film.md"), "# Film " + n + "\n\n" + "A line of the film, long enough to count as a deliverable. ".repeat(8));
}
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result, session_id: "sess-film", total_cost_usd: 0.01 }));
`;

let root = "", projectRoot = "", capture = "", out = "";
const env: Record<string, string> = {};
beforeAll(() => {
  root = makeTempRoot("nrv-run-skills-e2e-");
  const home = path.join(root, "home");
  projectRoot = path.join(root, "project"); capture = path.join(root, "capture"); out = path.join(root, "out");
  for (const dir of [home, path.join(projectRoot, ".nirvana"), capture]) fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(root, "bin");
  writeFakeCli(bin, "claude", FAKE_CLAUDE);
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || /^(NIRVANA_|HARNESS_|FAKE_|NRV_|LLM_CASCADE|SQUADS_DIR|BUSINESSES_DIR)/.test(key)) continue;
    env[key] = value;
  }
  Object.assign(env, {
    HOME: home, USERPROFILE: home, NIRVANA_HOME: home, NIRVANA_SKILLS_DIR: SKILLS, NIRVANA_PROJECT_ROOT: projectRoot, NVA_HOME: path.join(root, "no-atlas"),
    NIRVANA_SKILLS_CATALOG: path.join(root, "store"), NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_AGENT_RUNTIME: "claude-code",
    NIRVANA_RUN_LEDGER_DB: path.join(root, "ledger.sqlite"), NIRVANA_STATE_DB: path.join(root, "state.db"), HARNESS_LOGS_DIR: path.join(root, "logs"),
    NIRVANA_NO_UPDATE_CHECK: "1", NIRVANA_SCOPE_QUIET: "1", NRV_PREFLIGHT: "0", NIRVANA_JUDGE_ENABLED: "false", NRV_HOST_ANCESTRY: "0",
    FAKE_CAPTURE_DIR: capture, FAKE_OUT: out, PATH: [bin, env.PATH ?? ""].join(path.delimiter),
  });
  const add = (id: string, body: string) => {
    const dir = path.join(root, "src", id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${id}\ndescription: Makes ${id}.\nlicense: MIT\n---\n\n${body}\n`);
    addToCatalog(dir, { env });
  };
  add("video", "The rules are in ../video-core/SKILL.md.");
  add("video-core", "Rules.");
  for (const id of ["captions", "music", "charts", "voice"]) add(id, "Steps.");
});
afterAll(() => removeDir(root));

const run = (name: string, args: string[], extra: Record<string, string>) => {
  const r = spawnSync(process.execPath, [path.join(SKILLS, "harness", "scripts", `${name}.ts`), ...args], { cwd: projectRoot, env: { ...env, ...extra }, encoding: "utf8", windowsHide: true });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
};
const calls = () => fs.readdirSync(capture).sort().map(f => JSON.parse(fs.readFileSync(path.join(capture, f), "utf8")) as { picking: boolean; resumed: boolean; said: string });
/** Every line the run's audit has of one event, wherever the project keeps it. */
const audit = (event: string) => {
  const found: Record<string, any>[] = [];
  const visit = (dir: string) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) visit(p);
      else if (e.name === "audit.jsonl") for (const line of fs.readFileSync(p, "utf8").split("\n").filter(Boolean)) {
        const o = JSON.parse(line);
        if ([o.event, o.type].some(name => typeof name === "string" && name.split(".").at(-1) === event)) found.push({ ...o, ...(o.data ?? {}) });
      }
    }
  };
  visit(root);
  return found.sort((a, b) => String(a.time ?? a.ts).localeCompare(String(b.time ?? b.ts)));
};
const ids = (list: { id: string }[]) => list.map(s => s.id).sort();
const runFolder = () => path.join(env.NIRVANA_HOME!, ".nirvana", "state", "run-skills", PROJECT);

describe("the skills of a run", () => {
  test("all the pick names reach the worker, with the one they point to, and the audit says which were opened", () => {
    const r = run("dispatch", ["--agent-x", "Make a film with captions, music and charts.", "--exec", "--project", PROJECT, "--outputs-root", out],
      { FAKE_PICK: "video,captions,music,charts", FAKE_OPEN: "video,music" });
    expect(r.code, r.out).toBe(0);
    const worker = calls().filter(k => !k.picking)[0]!;
    for (const id of ["video", "video-core", "captions", "music", "charts"]) expect(worker.said).toContain(`- ${id}: ${path.join(runFolder(), id, "SKILL.md")}`);
    expect(worker.said).not.toContain("- voice: ");
    expect(ids(audit("x_run_skills").at(-1)!.skills)).toEqual(["captions", "charts", "music", "video", "video-core"]);
    const used = audit("x_run_skills_used").at(-1)!;
    if (used.known) {
      expect([...used.opened].sort()).toEqual(["music", "video"]);
      expect([...used.not_opened].sort()).toEqual(["captions", "charts", "video-core"]);
    }
    expect(fs.existsSync(runFolder())).toBe(false);
  }, spawnBudgetMs(2));

  test("a change brings a skill the run did not have, beside the ones it had", () => {
    const before = calls().length;
    const r = run("revise", [PROJECT, "Now add a voice-over."], { FAKE_PICK: "voice", FAKE_OPEN: "voice" });
    expect(r.code, r.out).toBe(0);
    const [pick, worker] = calls().slice(before);
    expect(pick).toMatchObject({ picking: true });
    expect(pick!.said).toContain("THE CHANGE ASKED OF WORK ALREADY DONE\nNow add a voice-over.");
    expect(worker).toMatchObject({ picking: false, resumed: true });
    for (const id of ["video", "video-core", "music", "voice"]) expect(worker!.said).toContain(`- ${id}: ${path.join(runFolder(), id, "SKILL.md")}`);
    expect(ids(audit("x_run_skills").at(-1)!.skills)).toContain("voice");
    const used = audit("x_run_skills_used").at(-1)!;
    if (used.known) expect(used.opened).toEqual(["voice"]);
  }, spawnBudgetMs(2));

  test("--no-auto-skills, and a correction of the judge, bring back what was there and ask for no pick", () => {
    const before = calls().length;
    const r = run("revise", [PROJECT, "Make it shorter.", "--no-auto-skills"], { FAKE_PICK: "charts", FAKE_OPEN: "" });
    expect(r.code, r.out).toBe(0);
    const request = path.join(root, "correction.md");
    fs.writeFileSync(request, "The second line is missing.");
    run("revise", [PROJECT, `--change-file=${request}`], { FAKE_PICK: "charts", FAKE_OPEN: "" });
    const made = calls().slice(before);
    expect(made.length).toBeGreaterThanOrEqual(2);
    expect(made.some(k => k.picking)).toBe(false);
    for (const k of made) expect(k.said).toContain("- voice: ");
  }, spawnBudgetMs(3));
});

// program-checks.test.ts — an acceptance criterion a program decides, and the
// seal of what was delivered. Real programs run under Bun on fixture folders;
// the correction is an injected runHeadless seam and the gate runs offline.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runDelivery, GATE_FINDINGS_FILE, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { loadHarnessConfig, type HarnessConfig } from "../lib/harness-config.ts";
import {
  businessProgramChecks, cardedSquadProgramChecks, readRunChecks, runProgramChecks, squadProgramChecks, writeRunChecks, type ProgramCheck,
} from "../lib/program-checks.ts";
import { briefInputFiles, checkSeal, readSeal, sealChangeLines, SEAL_FILE } from "../lib/delivery-seal.ts";
import { applicableChecks, checkCommand, programChecksDirective, settledCriteriaNote, squadChecksFile } from "../lib/program-checks.ts";
import { AUTONOMOUS_DIRECTIVE } from "../lib/host-agent-driver.ts";
import { soloDirective } from "../lib/business-solo.ts";
import { spawnSync } from "node:child_process";
import { isRunStateFile } from "../../_shared/lib/run-plumbing.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const GATE = path.join(import.meta.dir, "..", "scripts", "quality-gate.ts");
const judgeOff = (cfg: HarnessConfig): HarnessConfig => ({ ...cfg, quality_gate: { ...cfg.quality_gate, judge_enabled: false } });

let tmp: string;
const saved = { logs: process.env.HARNESS_LOGS_DIR, skills: process.env.NIRVANA_SKILLS_DIR };
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-checks-")));
  process.env.HARNESS_LOGS_DIR = path.join(tmp, "logs");
  process.env.NIRVANA_SKILLS_DIR = path.join(import.meta.dir, "..", "..");
});
afterEach(() => {
  if (saved.logs === undefined) delete process.env.HARNESS_LOGS_DIR; else process.env.HARNESS_LOGS_DIR = saved.logs;
  if (saved.skills === undefined) delete process.env.NIRVANA_SKILLS_DIR; else process.env.NIRVANA_SKILLS_DIR = saved.skills;
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
});

const REPORT = [
  "# Month-end close",
  "",
  "This report presents the close of the period with every entry checked against its source.",
  "Each line of the statement was matched to its document, and the total agrees with the",
  "balance the bank reported on the cutoff date agreed with the client.",
  "",
  "The check on disk confirmed the expected files and the final result.",
  "",
].join("\n");

/** A program that says the total in `total.txt` must be 100. */
const SUM_CHECK = `
import * as fs from "node:fs";
import * as path from "node:path";
const file = path.join(process.argv[2], "total.txt");
if (!fs.existsSync(file)) { console.log("total.txt is missing, so the total cannot be read"); process.exit(2); }
const total = Number(fs.readFileSync(file, "utf8").trim());
if (total !== 100) { console.log("total.txt says " + total + ", the lines add up to 100"); process.exit(1); }
`;

function program(name: string, body: string): string {
  const file = path.join(tmp, "squad", "scripts", name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
const check = (over: Partial<ProgramCheck> & { run: string }): ProgramCheck => ({
  id: "totals_match", description: "the total equals the sum of the lines", blocking: true, args: ["{outputs}"], timeoutSec: 30, ...over,
});

type AuditCall = { event: string; payload: Record<string, any> };
function deliveryArgs(oroot: string, over: Partial<DeliveryArgs> = {}): { args: DeliveryArgs; calls: AuditCall[] } {
  const calls: AuditCall[] = [];
  const projectDir = path.join(tmp, "run");
  fs.mkdirSync(projectDir, { recursive: true });
  return { calls, args: {
    brief: "Close the month.", outputsRoot: oroot, pid: "proj-checks", slug: null, targetKind: "squad", runtime: "claude-code",
    projectDir, projectRoot: tmp, workingDir: tmp, maxRevisions: 2,
    config: judgeOff(loadHarnessConfig(path.join(tmp, "no-config.yaml"))),
    audit: (event, payload) => calls.push({ event, payload }),
    gateScript: GATE, log: () => {}, warn: () => {},
    runHeadlessImpl: (() => { throw new Error("no correction expected"); }) as any,
    ...over,
  } };
}
function outputs(total: string | null): string {
  const oroot = path.join(tmp, "out");
  fs.mkdirSync(oroot, { recursive: true });
  fs.writeFileSync(path.join(oroot, "report.md"), REPORT);
  if (total !== null) fs.writeFileSync(path.join(oroot, "total.txt"), total);
  return oroot;
}
const statusOf = (oroot: string) => JSON.parse(fs.readFileSync(path.join(oroot, "_STATUS.json"), "utf8"));

describe("running a program check", () => {
  test("exit 0 passes, exit 1 fails with its lines, exit 2 is not measured", () => {
    const run = program("sum.ts", SUM_CHECK);
    const opts = { outputsRoot: outputs("100"), projectDir: tmp };
    expect(runProgramChecks([check({ run })], opts).map((r) => [r.state, r.lines])).toEqual([["pass", []]]);
    fs.writeFileSync(path.join(opts.outputsRoot, "total.txt"), "90");
    expect(runProgramChecks([check({ run })], opts)[0]).toMatchObject({ state: "fail", lines: ["total.txt says 90, the lines add up to 100"] });
    fs.rmSync(path.join(opts.outputsRoot, "total.txt"));
    expect(runProgramChecks([check({ run })], opts)[0]).toMatchObject({ state: "not_measured", lines: ["total.txt is missing, so the total cannot be read"] });
  }, spawnBudgetMs(3));

  test("a crash, a timeout, a missing program and an unknown language are not measured, never a pass", () => {
    const opts = { outputsRoot: outputs("100"), projectDir: tmp };
    const states = runProgramChecks([
      check({ id: "crash", run: program("crash.ts", "throw new Error('boom');") }),
      check({ id: "slow", run: program("slow.ts", "await new Promise((r) => setTimeout(r, 10000));"), timeoutSec: 1 }),
      check({ id: "gone", run: path.join(tmp, "squad", "scripts", "nothing.ts") }),
      check({ id: "ruby", run: program("check.rb", "exit 0") }),
    ], opts);
    expect(states.map((r) => [r.id, r.state])).toEqual([["crash", "not_measured"], ["slow", "not_measured"], ["gone", "not_measured"], ["ruby", "not_measured"]]);
    expect(states[1].lines[0]).toContain("did not finish in 1 s");
    expect(states[3].lines[0]).toContain("no interpreter");
  }, spawnBudgetMs(4));

  test("the program sees the outputs and the project folders, and exit 1 with nothing to fix reads as a crash", () => {
    const oroot = outputs("100");
    const run = program("env.ts", `
      import * as fs from "node:fs";
      if (process.env.NIRVANA_OUTPUTS_DIR !== process.argv[2] || !process.env.NIRVANA_PROJECT_DIR || process.cwd() !== fs.realpathSync(process.argv[2])) { console.log("wrong environment"); process.exit(2); }
      process.exit(1);`);
    const r = runProgramChecks([check({ run })], { outputsRoot: oroot, projectDir: tmp })[0];
    expect(r.state).toBe("not_measured");
    expect(r.lines[0]).toContain("named nothing to fix");
  }, spawnBudgetMs(2));
});

describe("several squads in one dispatch", () => {
  test("a check with a folder reads that squad's own outputs, not its neighbours'", () => {
    const oroot = path.join(tmp, "out");
    fs.mkdirSync(path.join(oroot, "one"), { recursive: true });
    fs.mkdirSync(path.join(oroot, "two"), { recursive: true });
    fs.writeFileSync(path.join(oroot, "one", "total.txt"), "100");
    fs.writeFileSync(path.join(oroot, "two", "total.txt"), "90");
    const run = program("sum.ts", SUM_CHECK);
    const r = runProgramChecks([check({ id: "one:totals", run, dir: "one" }), check({ id: "two:totals", run, dir: "two" })], { outputsRoot: oroot, projectDir: tmp });
    expect(r.map((x) => [x.id, x.state])).toEqual([["one:totals", "pass"], ["two:totals", "fail"]]);
  }, spawnBudgetMs(2));
});

describe("declaring a program check", () => {
  test("a squad capability's acceptance names it; a path outside the squad is ignored", () => {
    const squad = path.join(tmp, "squad");
    program("sum.ts", SUM_CHECK);
    fs.writeFileSync(path.join(squad, "squad.yaml"), [
      "name: closing", "capabilities:", "  - id: finance.month.close", "    acceptance:",
      "      - { id: totals_match, description: 'the total equals the sum', check: scripts/sum.ts }",
      "      - { id: advisory, description: 'rows are sorted', blocking: false, check: { run: scripts/sum.ts, args: ['{outputs}', '--sorted'], timeout_sec: 5 } }",
      "      - { id: prose, description: 'reads well' }",
      "      - { id: escape, description: 'outside', check: ../elsewhere.ts }",
    ].join("\n"));
    const checks = squadProgramChecks(squad, "finance.month.close");
    expect(checks.map((c) => [c.id, c.blocking, c.args, c.timeoutSec])).toEqual([
      ["totals_match", true, ["{outputs}"], 120], ["advisory", false, ["{outputs}", "--sorted"], 5],
    ]);
    expect(checks[0].run).toBe(path.join(squad, "scripts", "sum.ts"));
    expect(squadProgramChecks(squad, "finance.other")).toEqual([]);
    expect(squadProgramChecks(null, "x")).toEqual([]);
  });

  test("a business's employees declare them, one per id, and a run keeps its checks beside the brief", () => {
    const biz = path.join(tmp, "biz");
    fs.mkdirSync(path.join(biz, "employees"), { recursive: true });
    const fm = (id: string) => `---\nname: x\nacceptance:\n  - { id: ${id}, description: "the total equals the sum", check: scripts/sum.ts }\n---\n# Role\n`;
    fs.writeFileSync(path.join(biz, "employees", "a.md"), fm("totals_match"));
    fs.writeFileSync(path.join(biz, "employees", "b.md"), fm("totals_match"));
    fs.writeFileSync(path.join(biz, "employees", "c.md"), "no frontmatter");
    const checks = businessProgramChecks(biz);
    expect(checks.map((c) => c.id)).toEqual(["totals_match"]);
    const run = path.join(tmp, "run");
    writeRunChecks(run, checks);
    expect(readRunChecks(run)).toEqual(checks);
    expect(isRunStateFile("checks.json")).toBe(true);
    writeRunChecks(run, []);
    expect(readRunChecks(run)).toEqual([]);
  });
});

describe("the gate with program checks", () => {
  test("a failing blocking check sends its exact lines to the worker, and the delivery passes once the program does", () => {
    const oroot = outputs("90");
    const run = program("sum.ts", SUM_CHECK);
    let prompt = "";
    const { args, calls } = deliveryArgs(oroot, {
      programChecks: [check({ run })],
      runHeadlessImpl: ((opts: any) => {
        prompt = opts.prompt;
        fs.writeFileSync(path.join(oroot, "total.txt"), "100");
        return { ok: true, runtime: opts.runtime, sessionId: "s1", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 };
      }) as any,
    });
    const res = runDelivery(args);
    expect(prompt).toContain("A program checked the deliverables");
    expect(prompt).toContain("total.txt says 90, the lines add up to 100");
    expect([res.state, res.exitCode, res.revisionsUsed]).toEqual(["delivered", 0, 1]);
    expect(res.checks!.map((c) => c.state)).toEqual(["pass"]);
    expect(statusOf(oroot).checks).toEqual([{ id: "totals_match", state: "pass", blocking: true }]);
    const rounds = calls.filter((c) => c.event === "x_program_checks").map((c) => [c.payload.round, c.payload.failed, c.payload.passed]);
    expect(rounds).toEqual([[0, ["totals_match"], []], [1, [], ["totals_match"]]]);
    const findings = fs.readFileSync(path.join(oroot, GATE_FINDINGS_FILE), "utf8");
    expect(findings).toContain("totals_match (blocking): FAIL");
    expect(findings).toContain("totals_match (blocking): pass");
  }, spawnBudgetMs(6));

  test("a blocking check that keeps failing withholds the delivery; an advisory one ships with reservations", () => {
    const run = program("sum.ts", SUM_CHECK);
    const noFix = ((opts: any) => ({ ok: true, runtime: opts.runtime, sessionId: "s", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 })) as any;
    const blocked = runDelivery(deliveryArgs(outputs("90"), { programChecks: [check({ run })], runHeadlessImpl: noFix }).args);
    expect([blocked.state, blocked.exitCode]).toEqual(["withheld", 2]);
    expect(blocked.serious[0]).toContain("program check totals_match");
    const advisory = runDelivery(deliveryArgs(outputs("90"), { programChecks: [check({ run, blocking: false })], runHeadlessImpl: noFix }).args);
    expect([advisory.state, advisory.exitCode]).toEqual(["delivered_with_reservations", 0]);
  }, spawnBudgetMs(10));

  test("a blocking check that could not measure is never a pass: delivered with reservations, and it says which", () => {
    const oroot = outputs(null);
    // What the program reads is absent: the worker gets one round to produce it, and it does not.
    const noFix = ((opts: any) => ({ ok: true, runtime: opts.runtime, sessionId: "s", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 })) as any;
    const res = runDelivery(deliveryArgs(oroot, { programChecks: [check({ run: program("sum.ts", SUM_CHECK) })], runHeadlessImpl: noFix }).args);
    expect([res.state, res.exitCode, res.revisionsUsed]).toEqual(["delivered_with_reservations", 0, 1]);
    expect(statusOf(oroot).checks).toEqual([{ id: "totals_match", state: "not_measured", blocking: true }]);
    const reservations = fs.readFileSync(path.join(oroot, "_QA-RESERVATIONS.md"), "utf8");
    expect(reservations).toContain("Not measured is not approved");
    expect(reservations).toContain("total.txt is missing");
  }, spawnBudgetMs(3));

  test("with no check declared the pipeline behaves as before, and reads the run's checks.json when given none", () => {
    const plain = runDelivery(deliveryArgs(outputs("90")).args);
    expect([plain.state, plain.checks]).toEqual(["delivered", undefined]);
    const { args } = deliveryArgs(outputs("100"));
    writeRunChecks(args.projectDir, [check({ run: program("sum.ts", SUM_CHECK) })]);
    expect(runDelivery(args).checks!.map((c) => c.state)).toEqual(["pass"]);
  }, spawnBudgetMs(4));
});

describe("a judge finding against a criterion a program decides", () => {
  // Hyphen stitching fails the offline prose rubric: it stands in for a judge finding.
  const STITCHED = "# Note\n\n" + "word - other ".repeat(30) + "\n\nA plain closing paragraph that gives the document a body and clears two hundred bytes with room to spare.\n";

  test("a deliverable the program does not find goes back to the worker once, and passes when it is produced", () => {
    const oroot = outputs(null);
    let prompt = "";
    const res = runDelivery(deliveryArgs(oroot, {
      programChecks: [check({ run: program("sum.ts", SUM_CHECK) })],
      runHeadlessImpl: ((opts: any) => { prompt = opts.prompt; fs.writeFileSync(path.join(oroot, "total.txt"), "100"); return { ok: true, runtime: opts.runtime, sessionId: "s", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 }; }) as any,
    }).args);
    expect(prompt).toContain("total.txt is missing");
    expect([res.state, res.revisionsUsed]).toEqual(["delivered", 1]);
  }, spawnBudgetMs(6));

  test("the judge's brief and the correction both say the program's criteria are settled", () => {
    const oroot = outputs("100");
    fs.writeFileSync(path.join(oroot, "report.md"), STITCHED);
    let prompt = "";
    const { args } = deliveryArgs(oroot, {
      programChecks: [check({ run: program("sum.ts", SUM_CHECK) })],
      runHeadlessImpl: ((opts: any) => { prompt = opts.prompt; fs.writeFileSync(path.join(oroot, "report.md"), REPORT); return { ok: true, runtime: opts.runtime, sessionId: "s", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 }; }) as any,
    });
    expect(runDelivery(args).state).toBe("delivered");
    expect(prompt).toContain("Criteria a program decides are settled");
    expect(prompt).toContain("totals_match: the total equals the sum of the lines");
    expect(prompt).toContain("keep the program's criterion");
    const note = settledCriteriaNote([check({ run: "x.ts" })]);
    expect(note).toContain("## Settled by program");
    expect(note).toContain("Do not report a finding, and do not propose a fix, that would change what these criteria fix");
    expect(note).toContain("yours to report at its full severity");
    expect(settledCriteriaNote([])).toBe("");
  }, spawnBudgetMs(6));

  test("a correction that breaks what the program had approved is undone before anything else", () => {
    const oroot = outputs("100");
    fs.writeFileSync(path.join(oroot, "report.md"), STITCHED);
    const prompts: string[] = [];
    const { args } = deliveryArgs(oroot, {
      programChecks: [check({ run: program("sum.ts", SUM_CHECK) })],
      runHeadlessImpl: ((opts: any) => {
        prompts.push(opts.prompt);
        // First correction: fixes the prose and breaks the total. Second: restores the total.
        if (prompts.length === 1) { fs.writeFileSync(path.join(oroot, "report.md"), REPORT); fs.writeFileSync(path.join(oroot, "total.txt"), "90"); }
        else fs.writeFileSync(path.join(oroot, "total.txt"), "100");
        return { ok: true, runtime: opts.runtime, sessionId: "s", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 };
      }) as any,
    });
    const res = runDelivery(args);
    expect([res.state, res.revisionsUsed]).toEqual(["delivered", 2]);
    expect(prompts[1]).toContain("Your last correction broke a criterion that a program had already approved");
    expect(prompts[1]).toContain("total.txt says 90, the lines add up to 100");
    expect(prompts[1]).not.toContain("report.md:");
    expect(fs.readFileSync(path.join(oroot, GATE_FINDINGS_FILE), "utf8")).toContain("the last correction broke totals_match");
  }, spawnBudgetMs(10));
});

describe("the seal of a delivery", () => {
  test("a delivery records the hash of each deliverable, and an edit, a removal and a new file each show", () => {
    const oroot = outputs("100");
    const input = path.join(tmp, "extrato.csv");
    fs.writeFileSync(input, "date,value\n2026-11-01,100\n");
    const { args, calls } = deliveryArgs(oroot, { brief: `Close the month from ${input}.` });
    expect(runDelivery(args).state).toBe("delivered");
    const seal = readSeal(oroot)!;
    expect(seal.files.map((f) => f.path)).toEqual(["report.md", "total.txt"]);
    expect(seal.inputs.map((f) => f.path)).toEqual([input]);
    expect(seal.gate).toBe("pass");
    expect(statusOf(oroot).sealed).toBe(true);
    expect(isRunStateFile(SEAL_FILE)).toBe(true);
    expect(calls.find((c) => c.event === "x_delivery_sealed")!.payload).toMatchObject({ files: 2, inputs: 1 });

    const now = () => [path.join(oroot, "report.md"), path.join(oroot, "total.txt"), path.join(oroot, "new.md")].filter((f) => fs.existsSync(f));
    expect(checkSeal(oroot, now())).toMatchObject({ sealed: true, intact: true, changed: [], staleInputs: [] });
    fs.appendFileSync(path.join(oroot, "report.md"), "\nOne more line.\n");
    fs.rmSync(path.join(oroot, "total.txt"));
    fs.writeFileSync(path.join(oroot, "new.md"), REPORT);
    fs.appendFileSync(input, "2026-11-02,50\n");
    expect(checkSeal(oroot, now())).toMatchObject({ intact: false, changed: ["report.md"], missing: ["total.txt"], added: ["new.md"], staleInputs: [input] });
  }, spawnBudgetMs(3));

  test("a folder with no seal says so, and a withheld delivery is not sealed", () => {
    expect(checkSeal(path.join(tmp, "nowhere"))).toMatchObject({ sealed: false, intact: false });
    const oroot = outputs("90");
    const noFix = ((opts: any) => ({ ok: true, runtime: opts.runtime, sessionId: "s", result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 5 })) as any;
    runDelivery(deliveryArgs(oroot, { programChecks: [check({ run: program("sum.ts", SUM_CHECK) })], runHeadlessImpl: noFix }).args);
    expect(readSeal(oroot)).toBeNull();
  }, spawnBudgetMs(6));

  test("only files that exist outside the outputs root count as inputs of a brief", () => {
    const oroot = outputs("100");
    const input = path.join(tmp, "base.csv");
    fs.writeFileSync(input, "a\n");
    const brief = `Use ${input}, not ${path.join(tmp, "missing.csv")}. Output in ${path.join(oroot, "report.md")}.`;
    expect(briefInputFiles(brief, oroot)).toEqual([input]);
  });
});

describe("what moved since the approval", () => {
  test("a worker that builds on a delivery is told which files and inputs changed; nothing is said when none did", () => {
    const oroot = outputs("100");
    const input = path.join(tmp, "extrato.csv");
    fs.writeFileSync(input, "a\n");
    runDelivery(deliveryArgs(oroot, { brief: `A partir de ${input}.` }).args);
    expect(sealChangeLines(oroot)).toEqual([]);
    expect(sealChangeLines(path.join(tmp, "unsealed"))).toEqual([]);
    fs.appendFileSync(path.join(oroot, "report.md"), "\nEdited by hand.\n");
    fs.appendFileSync(input, "b\n");
    const lines = sealChangeLines(oroot).join("\n");
    expect(lines).toContain("edited after the approval: report.md");
    expect(lines).toContain(`inputs the work was built from that changed since: ${input}`);
    expect(lines).toContain("without being asked");
  }, spawnBudgetMs(3));

  test("nrv seal check answers intact, then names what moved, and says so for a folder with no seal", () => {
    const oroot = outputs("100");
    runDelivery(deliveryArgs(oroot).args);
    const SEAL = path.join(import.meta.dir, "..", "scripts", "seal.ts");
    const run = (...a: string[]) => { const r = spawnSync(process.execPath, [SEAL, ...a], { encoding: "utf8" }); return { code: r.status, out: r.stdout + r.stderr }; };
    const intact = run("check", "--dir", oroot);
    expect([intact.code, intact.out.includes("Intact")]).toEqual([0, true]);
    fs.appendFileSync(path.join(oroot, "report.md"), "\nAnother line.\n");
    const moved = run("check", "--dir", oroot);
    expect(moved.code).toBe(1);
    expect(moved.out).toContain("Edited after the approval (1)");
    expect(moved.out).toContain("nrv revise");
    expect(JSON.parse(run("check", "--dir", oroot, "--json").out)).toMatchObject({ ok: false, changed: ["report.md"] });
    expect(run("check", "--dir", path.join(tmp, "empty")).out).toContain("No seal");
    expect(run("verify").code).toBe(4);
  }, spawnBudgetMs(8));
});

describe("what the worker is told", () => {
  test("the programs that will check it, with the command to run each", () => {
    const c = check({ run: path.join(tmp, "squad", "scripts", "sum.ts") });
    expect(programChecksDirective([], "/out")).toBe("");
    const text = programChecksDirective([c, check({ id: "py", blocking: false, run: path.join(tmp, "squad", "scripts", "x.py"), args: ["{outputs}", "--strict"] })], path.join(tmp, "out"));
    expect(text).toContain("PROGRAM CHECKS");
    expect(text).toContain("- totals_match (blocking): the total equals the sum of the lines");
    expect(text).toContain(checkCommand(c, path.join(tmp, "out")));
    expect(text).toContain(`python3 ${path.join(tmp, "squad", "scripts", "x.py")} ${path.join(tmp, "out")} --strict`);
  });

  test("every worker records the choices it made alone instead of asking, the solo worker of a business too", () => {
    for (const directive of [AUTONOMOUS_DIRECTIVE, soloDirective("")]) {
      expect(directive).toContain("_DECISIONS.md");
      expect(directive).toContain("it stands in for the question");
    }
    expect(isRunStateFile("_DECISIONS.md")).toBe(true);
  });

  test("a delivery whose worker recorded decisions names the file in its status", () => {
    const oroot = outputs("100");
    fs.writeFileSync(path.join(oroot, "_DECISIONS.md"), "- Chose a monthly cut; a weekly one was set aside: the statement is monthly.\n");
    runDelivery(deliveryArgs(oroot).args);
    expect(statusOf(oroot).decisions).toBe(path.join(oroot, "_DECISIONS.md"));
    expect(readSeal(oroot)!.files.map((f) => f.path)).not.toContain("_DECISIONS.md");
  }, spawnBudgetMs(3));
});

describe("the checks of a squad a business may use", () => {
  const cardedSquad = (): string => {
    const dir = path.join(tmp, "squad");
    program("check-sum.ts", SUM_CHECK);
    fs.writeFileSync(path.join(dir, "squad.yaml"), [
      "name: ledger", "capabilities:",
      "  - id: finance.close.execute", "    acceptance:",
      "      - id: totals_match", "        description: the total is 100", "        check: scripts/check-sum.ts",
      "  - id: finance.close.review", "    acceptance:",
      "      - id: totals_match_again", "        description: the total is still 100", "        check: scripts/check-sum.ts",
      "      - id: reads_well", "        description: the memo reads well", "",
    ].join("\n"), "utf8");
    return dir;
  };
  const declare = (oroot: string, text: string) => fs.writeFileSync(path.join(oroot, "_CAPABILITIES.md"), text, "utf8");

  test("every capability's checks come along, each under its squad and capability", () => {
    const checks = cardedSquadProgramChecks(cardedSquad(), "ledger");
    expect(checks.map((c) => [c.id, c.whenUsed])).toEqual([
      ["ledger:totals_match", "ledger:finance.close.execute"], ["ledger:totals_match_again", "ledger:finance.close.review"],
    ]);
    expect(cardedSquadProgramChecks(path.join(tmp, "nowhere"), "ghost")).toEqual([]);
  });

  test("only the capability the worker declared is checked; the others are not part of the run", () => {
    const checks = cardedSquadProgramChecks(cardedSquad(), "ledger");
    const oroot = path.join(tmp, "out");
    fs.mkdirSync(oroot, { recursive: true });
    fs.writeFileSync(path.join(oroot, "total.txt"), "90", "utf8");
    const run = () => runProgramChecks(checks, { outputsRoot: oroot, projectDir: tmp }).map((r) => [r.id, r.state]);
    // Wrong work on disk, nothing declared: no rule of a capability nobody used fails it, or is listed.
    expect(run()).toEqual([]);
    declare(oroot, "- `ledger:finance.close.execute` for the month close\n");
    expect(run()).toEqual([["ledger:totals_match", "fail"]]);
    fs.writeFileSync(path.join(oroot, "total.txt"), "100", "utf8");
    expect(run()).toEqual([["ledger:totals_match", "pass"]]);
    expect(isRunStateFile("_CAPABILITIES.md")).toBe(true);
  }, spawnBudgetMs(4));

  test("a business delivers without reservations when the squad it holds was not used, and its findings never name that squad", () => {
    const oroot = path.join(tmp, "biz-out");
    fs.mkdirSync(oroot, { recursive: true });
    fs.writeFileSync(path.join(oroot, "report.md"), REPORT, "utf8");
    const own = check({ id: "report_exists", description: "the report is there", run: program("check-report.ts", "") });
    const { args } = deliveryArgs(oroot, { programChecks: [own, ...cardedSquadProgramChecks(cardedSquad(), "ledger")] });
    const r = runDelivery(args);
    expect(r.state).toBe("delivered");
    expect(r.checks?.map((c) => [c.id, c.state])).toEqual([["report_exists", "pass"]]);
    // Seen on 2026-12-15: the checks of a squad the run never used, each "not applicable", in another business's findings.
    const findings = fs.readFileSync(path.join(oroot, GATE_FINDINGS_FILE), "utf8");
    expect(findings).toContain("### Program checks\n- report_exists (blocking): pass");
    expect(findings).not.toContain("ledger");
    expect(JSON.parse(fs.readFileSync(path.join(oroot, "_STATUS.json"), "utf8")).checks).toEqual([{ id: "report_exists", state: "pass", blocking: true }]);
  }, spawnBudgetMs(3));

  test("the criteria a judge and a correction are told are settled are this run's only", () => {
    const own = check({ id: "report_exists", description: "the report is there", run: path.join(tmp, "own.ts") });
    const checks = [own, ...cardedSquadProgramChecks(cardedSquad(), "ledger")];
    const oroot = path.join(tmp, "biz-settled");
    fs.mkdirSync(oroot, { recursive: true });
    expect(applicableChecks(checks, oroot).map((c) => c.id)).toEqual(["report_exists"]);
    declare(oroot, "ledger:finance.close.execute\n");
    const note = settledCriteriaNote(applicableChecks(checks, oroot));
    expect(note).toContain("- ledger:totals_match: the total is 100");
    expect(note).not.toContain("totals_match_again");
  });

  test("the worker is told its own checks first, then where each squad's are, with how to declare them", () => {
    const own: ProgramCheck = { id: "own", description: "d", blocking: true, run: path.join(tmp, "a.ts"), args: ["{outputs}"], timeoutSec: 5 };
    const text = programChecksDirective([own, ...cardedSquadProgramChecks(cardedSquad(), "ledger")], tmp);
    expect(text.indexOf("- own")).toBeLessThan(text.indexOf("_CAPABILITIES.md"));
    // A squad's checks stay out of the prompt: a business holds the cards of ten squads and works as one or none.
    const file = squadChecksFile(tmp, "ledger");
    expect(text).toContain(`- ledger: ${file}`);
    expect(text).not.toContain("ledger:totals_match");
    const written = fs.readFileSync(file, "utf8");
    expect(written.indexOf("## ledger:finance.close.execute\n")).toBeLessThan(written.indexOf("- ledger:totals_match (blocking)"));
    expect(written.indexOf("## ledger:finance.close.review\n")).toBeGreaterThan(written.indexOf("- ledger:totals_match (blocking)"));
  });
});

describe("the checks of a business seat", () => {
  const business = (): string => {
    const dir = path.join(tmp, "biz");
    fs.mkdirSync(path.join(dir, "employees"), { recursive: true });
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts", "check-sum.ts"), SUM_CHECK, "utf8");
    fs.writeFileSync(path.join(dir, "employees", "biz-analyst.md"), [
      "---", "id: biz-analyst", "acceptance:", "  - id: totals_match", "    description: the total is 100", "    check: scripts/check-sum.ts", "---", "", "The analyst.", "",
    ].join("\n"), "utf8");
    return dir;
  };

  test("a seat is checked unless the worker listed the seats it worked as and left it out", () => {
    const checks = businessProgramChecks(business());
    expect(checks.map((c) => c.seat)).toEqual(["biz:biz-analyst"]);
    const oroot = path.join(tmp, "out");
    fs.mkdirSync(oroot, { recursive: true });
    fs.writeFileSync(path.join(oroot, "total.txt"), "90", "utf8");
    const state = () => runProgramChecks(checks, { outputsRoot: oroot, projectDir: tmp })[0].state;
    expect(state()).toBe("fail");
    fs.writeFileSync(path.join(oroot, "_CAPABILITIES.md"), "- biz:biz-writer\n", "utf8");
    expect(state()).toBe("not_applicable");
    fs.writeFileSync(path.join(oroot, "_CAPABILITIES.md"), "- biz:biz-writer\n- biz:biz-analyst\n", "utf8");
    expect(state()).toBe("fail");
  }, spawnBudgetMs(4));

  test("the worker is told how to list its seats", () => {
    const text = programChecksDirective(businessProgramChecks(business()), tmp);
    expect(text).toContain("seats of your business");
    expect(text.indexOf("biz:biz-analyst\n")).toBeLessThan(text.indexOf("- totals_match"));
  });
});


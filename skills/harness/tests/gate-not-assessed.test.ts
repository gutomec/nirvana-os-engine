// gate-not-assessed.test.ts — "the judge could not look" is a verdict of its own.
//
// A judge call that fails or answers outside the schema used to send the file
// to the heuristic rubrics, and a heuristic pass then read as a plain pass: the
// delivery never said the judge had not run. Now such a file is NOT_ASSESSED
// (fail > not_assessed > pass), the delivery goes out with the reason in its
// reservations, `_STATUS.json` says `gate: "not_assessed"`, the seal does not
// call it approved and the end-of-run notice says so. A fake `claude` CLI
// stands in for the judge's runtime: no network.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { mostSevereVerdict } from "../lib/judge.ts";
import { decideGateOutcome, JUDGE_NO_VERDICT_NOTE, runDelivery, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { checkSeal, sealChangeLines } from "../lib/delivery-seal.ts";
import { finishNoticeTitle } from "../lib/finish-notice.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gate-not-assessed-")));
const BIN = path.join(R, "bin");
const GATE = path.join(import.meta.dir, "..", "scripts", "quality-gate.ts");
const REAL_PATH = process.env.PATH;
const saved = { host: process.env.NIRVANA_HOST_RUNTIME, skills: process.env.NIRVANA_SKILLS_DIR, logs: process.env.HARNESS_LOGS_DIR };

// The fake judge answers every file with a passing verdict, except a file whose
// text carries UNJUDGEABLE: a batch leaves it out of its answer, and a call of
// its own gets prose instead of the schema.
writeFakeCli(BIN, "claude", `
const input = await Bun.stdin.text();
const say = (result) => console.log(JSON.stringify({ type: "result", result, total_cost_usd: 0 }));
const pass = { verdict: "pass", total_score: 90, criteria_scores: [], critique: [] };
if (input.includes("## Files to evaluate")) {
  const blocks = [...input.matchAll(/^### File (F\\d+): (\\S+) \\(rubrics: ([^)]+)\\)\\n<<<\\1\\n([\\s\\S]*?)\\n\\1>>>/gm)];
  const verdicts = blocks.filter(([, , , , body]) => !body.includes("UNJUDGEABLE"))
    .flatMap(([, id, , rubrics]) => rubrics.split(", ").map((rubric) => ({ file: id, rubric, ...pass })));
  say(verdicts.length ? JSON.stringify({ verdicts }) : "I could not grade these files.");
} else if (input.includes("UNJUDGEABLE")) {
  say("I could not grade this file.");
} else {
  say(JSON.stringify(pass));
}
`);

beforeAll(() => {
  process.env.PATH = `${BIN}${path.delimiter}${REAL_PATH}`;
  process.env.NIRVANA_HOST_RUNTIME = "claude-code";
  process.env.NIRVANA_SKILLS_DIR = path.join(import.meta.dir, "..", "..");
  process.env.HARNESS_LOGS_DIR = path.join(R, "logs");
});
afterAll(() => {
  process.env.PATH = REAL_PATH;
  for (const [k, v] of [["NIRVANA_HOST_RUNTIME", saved.host], ["NIRVANA_SKILLS_DIR", saved.skills], ["HARNESS_LOGS_DIR", saved.logs]] as const) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  fs.rmSync(R, { recursive: true, force: true });
});

const BODY = "Document content with enough body to count as a deliverable and clear the gate. ".repeat(6);
const GOOD = `# Plan\n\n${BODY}\n`;
const UNJUDGEABLE = `# Appendix\n\n${BODY}\n\nUNJUDGEABLE\n`;

describe("the order of verdicts", () => {
  test("fail > not_assessed > pass; the most severe wins", () => {
    expect(mostSevereVerdict(["pass", "not_assessed"])).toBe("not_assessed");
    expect(mostSevereVerdict(["not_assessed", "pass", "pass"])).toBe("not_assessed");
    expect(mostSevereVerdict(["pass", "not_assessed", "fail"])).toBe("fail");
    expect(mostSevereVerdict(["pass", "pass"])).toBe("pass");
  });

  test("an unknown value is no pass, and no verdict at all is not an assessment", () => {
    expect(mostSevereVerdict(["pass", "PASSED"])).toBe("fail");
    expect(mostSevereVerdict(["toString"])).toBe("fail");
    expect(mostSevereVerdict([])).toBe("not_assessed");
  });

  test("the delivery outcome: a passing round with an unassessed file is not_assessed", () => {
    expect(decideGateOutcome(["/a.md", "/b.md"], true, 1)).toBe("not_assessed");
    expect(decideGateOutcome(["/a.md", "/b.md"], false, 1)).toBe("fail");
    expect(decideGateOutcome(["/a.md"], true, 0)).toBe("pass");
    expect(decideGateOutcome([], true, 1)).toBe("indeterminate");
  });
});

describe("quality-gate.ts: a judge that answers outside the schema", () => {
  test("a file the heuristics pass is NOT_ASSESSED, with the reason and the heuristic status", () => {
    const file = path.join(R, "single", "appendix.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, UNJUDGEABLE, "utf8");
    const r = spawnSync(process.execPath, [GATE, file, "--auto", "--with-revisions"], { cwd: R, encoding: "utf8", env: process.env });
    expect(r.status).toBe(0);
    const v = JSON.parse(r.stdout);
    expect(v.status).toBe("NOT_ASSESSED");
    expect(v.mode).toBe("heuristic");
    expect(v.not_assessed.heuristic_status).toBe("PASS");
    expect(v.not_assessed.reasons.join(" ")).toContain("the judge gave no usable verdict");
  }, spawnBudgetMs(2));
});

function deliver(name: string, files: Record<string, string>, extra: Partial<DeliveryArgs> = {}): { res: ReturnType<typeof runDelivery>; dir: string; events: Array<{ event: string; payload: any }> } {
  const dir = path.join(R, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text, "utf8");
  const base = loadHarnessConfig(path.join(R, "no-config.yaml"));
  const events: Array<{ event: string; payload: any }> = [];
  const args: DeliveryArgs = {
    brief: "Deliver the plan and the appendix.", outputsRoot: dir, pid: `proj-${name}`, slug: null, targetKind: "squad",
    runtime: "claude-code", projectDir: dir, projectRoot: R, workingDir: R, maxRevisions: 0,
    config: { ...base, quality_gate: { ...base.quality_gate, judge_enabled: "reports" } },
    audit: (event, payload) => events.push({ event, payload }), gateScript: GATE, log: () => {}, warn: () => {},
    runHeadlessImpl: (() => { throw new Error("no correction in this test"); }) as any,
    ...extra,
  };
  return { res: runDelivery(args), dir, events };
}
const status = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "_STATUS.json"), "utf8"));

describe("the delivery pipeline", () => {

  test("the judge call failing: status.gate is not_assessed, with the reason; delivered, never approved", () => {
    const { res, dir, events } = deliver("judge-fails", { "appendix.md": UNJUDGEABLE });
    expect(res.gateOutcome).toBe("not_assessed");
    expect(res.exitCode).toBe(0);
    expect(res.state).toBe("delivered_with_reservations");
    const s = status(dir);
    expect(s.gate).toBe("not_assessed");
    expect(s.not_assessed).toEqual([{ file: "appendix.md", reason: expect.stringContaining("the judge gave no usable verdict") }]);
    expect(fs.readFileSync(path.join(dir, "_QA-RESERVATIONS.md"), "utf8")).toContain("Not assessed is not approved");
    expect(events.map((e) => e.event)).toContain("x_gate_not_assessed");
    expect(events.map((e) => e.event)).not.toContain("gate_passed");
    expect(events.find((e) => e.event === "delivered")!.payload.gate).toBe("not_assessed");
    // The seal records what went out, and that it was not approved.
    const seal = checkSeal(dir);
    expect(seal).toMatchObject({ sealed: true, gate: "not_assessed", approved: false });
    fs.appendFileSync(path.join(dir, "appendix.md"), "\nEdited.\n");
    const lines = sealChangeLines(dir).join("\n");
    expect(lines).not.toContain("approved (");
    expect(lines).toContain("not approved");
    expect(lines).toContain("edited after the delivery: appendix.md");
  }, spawnBudgetMs(6));

  test("two verdicts on one delivery, one pass and one not assessed: not_assessed", () => {
    const { res, dir } = deliver("pass-and-unassessed", { "plan.md": GOOD, "appendix.md": UNJUDGEABLE });
    expect(res.gateOutcome).toBe("not_assessed");
    const s = status(dir);
    expect(s.gate).toBe("not_assessed");
    expect(s.not_assessed.map((n: any) => n.file)).toEqual(["appendix.md"]);
  }, spawnBudgetMs(8));

  test("every file judged: a plain pass, approved", () => {
    const { res, dir } = deliver("all-judged", { "plan.md": GOOD });
    expect(res.gateOutcome).toBe("pass");
    expect(res.state).toBe("delivered");
    expect(status(dir).gate).toBe("pass");
    expect(status(dir).not_assessed).toBeUndefined();
    expect(checkSeal(dir).approved).toBe(true);
  }, spawnBudgetMs(4));
});

// A short file holding a placeholder: a stub the heuristics fail on their own.
const UNJUDGEABLE_STUB = "TODO UNJUDGEABLE\n";

describe("a fail the heuristics give in the judge's place says the judge did not look", () => {
  test("quality-gate.ts: FAIL, mode heuristic, with judge_no_verdict and its reason", () => {
    const file = path.join(R, "single-stub", "page.md");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, UNJUDGEABLE_STUB, "utf8");
    const r = spawnSync(process.execPath, [GATE, file, "--auto", "--with-revisions"], { cwd: R, encoding: "utf8", env: process.env });
    expect(r.status).toBe(1);
    const v = JSON.parse(r.stdout);
    expect(v.status).toBe("FAIL");
    expect(v.mode).toBe("heuristic");
    expect(v.not_assessed).toBeUndefined();
    expect(v.judge_no_verdict.reasons.join(" ")).toContain("the judge gave no usable verdict");
  }, spawnBudgetMs(2));

  test("quality-gate.ts offline: a one-line page passes the heuristics, as the word a brief asked for does", () => {
    const dir = path.join(R, "short-pages");
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, text] of [["page1.txt", "The sea at dawn holds a quiet light.\n"], ["changed.txt", "mountains\n"], ["page2.md", "The harbour sleeps under the first light.\n"]]) {
      fs.writeFileSync(path.join(dir, name), text, "utf8");
      const r = spawnSync(process.execPath, [GATE, path.join(dir, name), "--auto", "--offline"], { cwd: R, encoding: "utf8", env: process.env });
      expect(JSON.parse(r.stdout).status).toBe("PASS");
      expect(r.status).toBe(0);
    }
  }, spawnBudgetMs(3));

  test("the delivery: _STATUS.json, _GATE-FINDINGS.md, _QA-RESERVATIONS.md and the gate_failed event name the file and why", () => {
    const { res, dir, events } = deliver("stub-unjudged", { "page.md": UNJUDGEABLE_STUB }, { brief: "Write page.md, one short page." });
    expect(res.gateOutcome).toBe("fail-accepted");
    expect(res.state).toBe("delivered_with_reservations");
    const s = status(dir);
    expect(s.gate).toBe("fail");
    expect(s.judge_no_verdict).toEqual([{ file: "page.md", reason: expect.stringContaining("the judge gave no usable verdict") }]);
    expect(fs.readFileSync(path.join(dir, "_GATE-FINDINGS.md"), "utf8")).toContain("The judge gave no verdict on these files, so the offline rules decided them without reading the brief");
    expect(fs.readFileSync(path.join(dir, "_QA-RESERVATIONS.md"), "utf8")).toContain(JUDGE_NO_VERDICT_NOTE);
    const failed = events.find((e) => e.event === "gate_failed")!;
    expect(failed.payload.judge_no_verdict).toEqual([{ file: "page.md", reason: expect.stringContaining("the judge gave no usable verdict") }]);
  }, spawnBudgetMs(6));

  test("the correction tells the worker the points come from rules that do not read the brief", () => {
    const prompts: string[] = [];
    const { res } = deliver("stub-unjudged-corrected", { "page.md": UNJUDGEABLE_STUB }, {
      brief: "Write page.md, one short page.", maxRevisions: 1,
      runHeadlessImpl: ((opts: any) => {
        prompts.push(String(opts.prompt));
        return { ok: true, runtime: opts.runtime, sessionId: null, result: "", costUsd: null, exitCode: 0, stderr: "", durationMs: 1 };
      }) as any,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(JUDGE_NO_VERDICT_NOTE);
    expect(prompts[0]).toContain("A point that only goes against what the brief asked for stays as the brief asked");
    expect(res.revisionsUsed).toBe(1);
  }, spawnBudgetMs(10));

  test("a file the judge did grade carries no such note", () => {
    const { dir } = deliver("judged-pass", { "plan.md": GOOD });
    expect(status(dir).judge_no_verdict).toBeUndefined();
  }, spawnBudgetMs(4));
});

describe("the end-of-run notice", () => {
  test("never announces a not_assessed delivery as a plain delivery", () => {
    const title = finishNoticeTitle("20261208-site", "delivered with reservations", "not_assessed");
    expect(title).toContain("not assessed by the judge");
    expect(title).not.toMatch(/approved|passed/i);
    expect(finishNoticeTitle("20261208-site", "delivered", "pass")).toBe("Nirvana-OS: 20261208-site delivered");
  });
});

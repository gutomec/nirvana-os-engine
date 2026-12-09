// own-calls.test.ts — the choices the brief did not make reach the person.
//
// The executor writes its assumptions in the deliverable (in its language), the
// brief proxy marks its decisions "(assumed)", and the squad forge lists the
// facts it supplied as premises. `_STATUS.json` gathers them as `own_calls[]`,
// one item per choice with the file and line it is written on.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { assumedDecisionsInText, collectOwnCalls, isAssumptionHeading, ownCallsInText, premisesInJson } from "../lib/own-calls.ts";
import { runDelivery, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { loadHarnessConfig, type HarnessConfig } from "../lib/harness-config.ts";
import { spawnBudgetMs } from "./helpers/test-budgets.ts";

let tmp: string;
const saved = { logs: process.env.HARNESS_LOGS_DIR, skills: process.env.NIRVANA_SKILLS_DIR };
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "own-calls-")));
  process.env.HARNESS_LOGS_DIR = path.join(tmp, "logs");
  process.env.NIRVANA_SKILLS_DIR = path.join(import.meta.dir, "..", "..");
});
afterEach(() => {
  if (saved.logs === undefined) delete process.env.HARNESS_LOGS_DIR; else process.env.HARNESS_LOGS_DIR = saved.logs;
  if (saved.skills === undefined) delete process.env.NIRVANA_SKILLS_DIR; else process.env.NIRVANA_SKILLS_DIR = saved.skills;
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("isAssumptionHeading", () => {
  test("recognises the section in the languages the engine meets", () => {
    for (const t of ["Assumptions", "Premissas assumidas", "Premissas", "Pressupostos", "Suposições", "Supuestos", "Hypothèses et postulats", "Annahmen", "Assunzioni", "Założenia", "Допущения", "前提", "仮定", "Assumptions decided by the proxy"]) {
      expect(isAssumptionHeading(t), t).toBe(true);
    }
  });
  test("leaves other sections alone, research hypotheses included", () => {
    for (const t of ["Hypotheses", "Hipóteses", "Resultados", "Decisions", "Summary"]) expect(isAssumptionHeading(t), t).toBe(false);
  });
});

describe("ownCallsInText", () => {
  test("list items of a markdown section, with their lines; a sub-heading stays inside; a code fence is skipped", () => {
    const text = [
      "# Report",             // 1
      "",                      // 2
      "Text.",                 // 3
      "## Assumptions",        // 4
      "- Audience aged 25 to 40", // 5
      "- A **formal** tone",   // 6
      "### Detail",            // 7
      "1. A budget of $5k",    // 8
      "```",                   // 9
      "## Assumptions",        // 10
      "- not a heading",       // 11
      "```",                   // 12
      "## Next steps",         // 13
      "- outside the section", // 14
    ].join("\n");
    expect(ownCallsInText(text, "/out/r.md")).toEqual([
      { text: "Audience aged 25 to 40", file: "/out/r.md", line: 5 },
      { text: "A formal tone", file: "/out/r.md", line: 6 },
      { text: "A budget of $5k", file: "/out/r.md", line: 8 },
    ]);
  });

  test("a section with no list gives each line; a bold line is a heading; CRLF keeps the lines", () => {
    const text = ["Intro", "**Assumptions:**", "We ship in English.", "| Item | Choice |", "|---|---|", "| Font | Inter |", "", "## Next"].join("\r\n");
    expect(ownCallsInText(text, "C:\\out\\a.md").map((c) => [c.text, c.line])).toEqual([
      ["We ship in English.", 3], ["Item | Choice", 4], ["Font | Inter", 6],
    ]);
  });

  test("an HTML page written one element per line", () => {
    const html = ["<main>", "<h2>Assumptions</h2>", "<ul>", "<li>Brand palette</li>", "<li><strong>No</strong> testimonials</li>", "</ul>", "<h2>Contact</h2>", "<li>outside</li>"].join("\n");
    expect(ownCallsInText(html, "/out/index.html").map((c) => [c.text, c.line])).toEqual([["Brand palette", 4], ["No testimonials", 5]]);
  });
});

describe("the brief and the forge", () => {
  test("decisions marked (assumed), whatever the bullet", () => {
    const brief = ["Decisions:", "- Audience: small clinics (assumed)", "2. Length: 800 words (assumed).", "- Format: PDF"].join("\n");
    expect(assumedDecisionsInText(brief, "brief").map((c) => [c.text, c.line])).toEqual([["Audience: small clinics", 2], ["Length: 800 words", 3]]);
  });
  test("premises a JSON file lists at its root", () => {
    const json = JSON.stringify({ door: "forge", premises: ["name derived from the brief: lead-scorer", { field: "target_dir", value: "the run directory" }] }, null, 2);
    const calls = premisesInJson(json, "/out/classification.json");
    expect(calls.map((c) => c.text)).toEqual(["name derived from the brief: lead-scorer", "target_dir: the run directory"]);
    expect(json.split("\n")[calls[0].line - 1]).toContain("lead-scorer");
    expect(premisesInJson("not json", "/x.json")).toEqual([]);
  });
  test("a brief choice is located in the brief on disk when it holds the line", () => {
    const briefFile = path.join(tmp, "brief.md");
    fs.writeFileSync(briefFile, "# Brief\n\nDecisions:\n- Tone: formal (assumed)\n", "utf8");
    const calls = collectOwnCalls({ files: [], brief: "Decisions:\n- Tone: formal (assumed)\n", briefFile });
    expect(calls).toEqual([{ text: "Tone: formal", file: briefFile, line: 4 }]);
    expect(collectOwnCalls({ files: [], brief: "- Tone: formal (assumed)" })).toEqual([{ text: "Tone: formal", file: "brief", line: 1 }]);
  });
});

describe("a run returns own_calls in _STATUS.json", () => {
  const judgeOff = (cfg: HarnessConfig): HarnessConfig => ({ ...cfg, quality_gate: { ...cfg.quality_gate, judge_enabled: false } });
  const BODY = "This document describes the delivery plainly, covers the agreed scope and the files produced, and records each decision with the reason behind it.";

  test("a delivery with ## Assumptions and a Portuguese ## Premissas lists each item and its file", () => {
    const oroot = path.join(tmp, "outputs");
    const projectDir = path.join(tmp, "project");
    fs.mkdirSync(oroot, { recursive: true });
    fs.mkdirSync(projectDir, { recursive: true });
    const report = path.join(oroot, "report.md");
    const ptPlan = path.join(oroot, "plano.md");
    fs.writeFileSync(report, `# Report\n\n${BODY}\n\n## Assumptions\n\n- The audience reads English\n- Prices in USD\n`, "utf8");
    fs.writeFileSync(ptPlan, `# Plano\n\n${BODY} ${BODY}\n\n## Premissas\n\n- Lançamento em março\n`, "utf8");
    fs.writeFileSync(path.join(projectDir, "brief.md"), "Write the report.\n\nDecisions:\n- Length: two pages (assumed)\n", "utf8");
    const args: DeliveryArgs = {
      brief: "Write the report.\n\nDecisions:\n- Length: two pages (assumed)\n", outputsRoot: oroot, pid: "proj-own-calls", slug: null, targetKind: "squad",
      runtime: "claude-code", projectDir, projectRoot: tmp, workingDir: tmp, maxRevisions: 0,
      config: judgeOff(loadHarnessConfig(path.join(tmp, "no-config.yaml"))), audit: () => {}, log: () => {}, warn: () => {},
      gateScript: path.join(import.meta.dir, "..", "scripts", "quality-gate.ts"),
      runHeadlessImpl: (() => { throw new Error("no correction in this test"); }) as any,
    };
    const res = runDelivery(args);
    expect(res.delivered).toBe(true);
    const status = JSON.parse(fs.readFileSync(path.join(oroot, "_STATUS.json"), "utf8"));
    expect(status.own_calls).toEqual([
      { text: "Length: two pages", file: path.join(projectDir, "brief.md"), line: 4 },
      { text: "Lançamento em março", file: ptPlan, line: 7 },
      { text: "The audience reads English", file: report, line: 7 },
      { text: "Prices in USD", file: report, line: 8 },
    ]);
  }, spawnBudgetMs(4));
});

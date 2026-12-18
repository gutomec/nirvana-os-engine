// delivery-check.test.ts — delivery.check off hands over what the worker returned.
//
// No second review, verification, judge or correction: the person asked for the
// work as it came. One thing still withholds it, the value of a secret this
// machine holds. Runs with: bun test skills/harness/tests
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runDelivery, type DeliveryArgs } from "../lib/delivery-pipeline.ts";
import { loadHarnessConfig } from "../lib/harness-config.ts";
import { runEventsFromAudit } from "../../_shared/lib/run-events.ts";

const R = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "delivery-check-")));
const CALLED = path.join(R, "called");
const SCRIPT = path.join(R, "never.ts");
fs.writeFileSync(SCRIPT, `require("node:fs").appendFileSync(${JSON.stringify(CALLED)}, "x"); process.exit(1);`);
afterAll(() => { fs.rmSync(R, { recursive: true, force: true }); });

const body = "A plain sentence of the delivery, long enough to count. ".repeat(6);

function deliver(name: string, files: Record<string, string | Buffer>, extra: Partial<DeliveryArgs> = {}) {
  const root = path.join(R, name, "deliverables");
  fs.mkdirSync(root, { recursive: true });
  for (const [f, content] of Object.entries(files)) fs.writeFileSync(path.join(root, f), content);
  const audit: Array<{ event: string; payload: Record<string, any> }> = [];
  const phases: string[] = [];
  const base = loadHarnessConfig(path.join(R, "no-config.yaml"));
  const result = runDelivery({
    brief: "Done when:\n- The page names the price. (blocking)", outputsRoot: root, pid: `p-${name}`, slug: "biz", targetKind: "business", manifest: path.join(R, "manifest.json"),
    runtime: "claude-code", projectDir: path.join(R, name), projectRoot: R, maxRevisions: 2,
    config: { ...base, delivery: { check: false } },
    audit: (event, payload) => audit.push({ event, payload }), phaseStarted: (phase) => phases.push(phase),
    gateScript: SCRIPT, verifyScript: SCRIPT, log: () => {}, warn: () => {},
    runHeadlessImpl: (() => { throw new Error("no correction runs unchecked"); }) as any,
    ...extra,
  });
  return { result, root, phases, events: audit.map((a) => a.event), audit, status: JSON.parse(fs.readFileSync(path.join(root, "_STATUS.json"), "utf8")) };
}

describe("delivery.check off", () => {
  test("the work goes out as it came: nothing verifies, judges or corrects it", () => {
    const d = deliver("plain", { "page.md": body });
    expect(d.result).toMatchObject({ exitCode: 0, state: "delivered", gateOutcome: "skipped", revisionsUsed: 0 });
    expect(d.status).toMatchObject({ state: "delivered", gate: "skipped" });
    expect(fs.existsSync(CALLED)).toBe(false);
    expect(d.phases).toEqual([]);
    expect(d.events).toContain("x_delivery_unchecked");
    expect(d.events).toContain("delivered");
    expect(d.events.filter((e) => /^(gate|verify)_/.test(e))).toEqual([]);
    expect(fs.readFileSync(path.join(d.root, "page.md"), "utf8")).toBe(body);
    expect(fs.existsSync(path.join(d.root, "_GATE-FINDINGS.md"))).toBe(false);
  });

  test("a delivery the gate has no rubric for, a video alone, goes out too", () => {
    expect(deliver("video", { "film.mp4": Buffer.alloc(4096, 7) }).result.state).toBe("delivered");
  });

  test("the value of a secret this machine holds still withholds it, and the finding names it without its value", () => {
    process.env.DELIVERY_CHECK_TEST_API_KEY = "sk-test-5f1c9a7e2b8d4c60";
    try {
      const d = deliver("leak", { "page.md": `${body}\nsk-test-5f1c9a7e2b8d4c60\n`, "ok.md": body });
      expect(d.result).toMatchObject({ exitCode: 2, state: "withheld", delivered: false });
      expect(d.status.gate).toBe("fail");
      expect(d.status.serious.join()).toContain("page.md: secret-leak failed");
      const findings = fs.readFileSync(path.join(d.root, "_GATE-FINDINGS.md"), "utf8");
      expect(findings).toContain("DELIVERY_CHECK_TEST_API_KEY");
      expect(findings).not.toContain("sk-test-5f1c9a7e2b8d4c60");
    } finally { delete process.env.DELIVERY_CHECK_TEST_API_KEY; }
  });

  test("a worker that left nothing delivered nothing", () => {
    expect(deliver("empty", {}).result).toMatchObject({ exitCode: 1, state: "failed" });
  });

  test("a run cut short is still for a person to decide", () => {
    const d = deliver("cut", { "page.md": body }, { completenessCeiling: { reason: "the run stalled" } });
    expect(d.result).toMatchObject({ state: "withheld", ceilingApplied: "the run stalled" });
  });

  test("the run's events say verification and quality were skipped", () => {
    expect(runEventsFromAudit("x_delivery_unchecked", { reason: "delivery.check is off" }).map((e) => [e.type, e.data?.phase, e.data?.outcome])).toEqual([
      ["phase.finished", "verify", "skipped"], ["phase.finished", "gate", "skipped"],
    ]);
  });
});

describe("the setting", () => {
  test("on by default, and off when a file says so", () => {
    expect(loadHarnessConfig(path.join(R, "no-config.yaml")).delivery).toEqual({ check: true });
    const file = path.join(R, "config.yaml");
    fs.writeFileSync(file, "delivery:\n  check: false\n");
    expect(loadHarnessConfig(file).delivery).toEqual({ check: false });
  });
});

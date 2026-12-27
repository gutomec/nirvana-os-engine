// worker-account.test.ts — the worker's final answer is its account, kept in
// `_STATUS.json`; no summary file is asked for or written.
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeDeliveryStatus } from "../lib/delivery-pipeline.ts";
import { ACCOUNT_MAX, ACCOUNT_RULE, accountIn, accountOf, gatherAccounts, pendingAccount, rememberAccount, setAccount } from "../lib/worker-account.ts";
import { TEARDOWN_BUDGET_MS } from "./helpers/test-budgets.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-worker-account-"));
afterAll(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch { /* best effort */ } }, TEARDOWN_BUDGET_MS);

let seq = 0;
const folder = () => { const dir = path.join(TMP, `case-${seq++}`); fs.mkdirSync(dir, { recursive: true }); return dir; };
const status = (dir: string) => JSON.parse(fs.readFileSync(path.join(dir, "_STATUS.json"), "utf8"));
const ended = { state: "delivered" as const, gate: "pass" as const, serious: [], reservations: null, exit_code: 0 as const };

describe("the account in a runner's result", () => {
  test("the final message alone when the runtime reports more, else the result; none for a failed run", () => {
    expect(accountOf({ ok: true, answer: "Done: page.html.", result: "Done: page.html.\n{event stream}" })).toBe("Done: page.html.");
    expect(accountOf({ ok: true, result: "  Done.  " })).toBe("Done.");
    expect(accountOf({ ok: false, result: "Error: quota" })).toBeNull();
    expect(accountOf({ ok: true, result: "   " })).toBeNull();
  });

  test("a long answer is cut at the most kept", () => {
    const text = accountOf({ ok: true, result: "x".repeat(ACCOUNT_MAX + 50) })!;
    expect(text).toHaveLength(ACCOUNT_MAX);
    expect(text.endsWith("…")).toBe(true);
  });

  test("the rule asks for the account as the final answer and for no summary file", () => {
    expect(ACCOUNT_RULE).toContain("as your final answer");
    expect(ACCOUNT_RULE).toContain("## Going live");
    expect(ACCOUNT_RULE).toContain("## Decisions made for you");
    expect(ACCOUNT_RULE).toContain("Write no summary file");
  });
});

describe("the account in _STATUS.json", () => {
  test("the answer a worker gave lands as summary when the status is written, and a later end without one keeps it", () => {
    const dir = folder();
    rememberAccount(dir, { ok: true, result: "Built page.html at /x/page.html." });
    writeDeliveryStatus(dir, ended);
    expect(status(dir).summary).toBe("Built page.html at /x/page.html.");
    expect(fs.existsSync(path.join(dir, "_SUMMARY.md"))).toBe(false);
    // Another process (a judgment, a correction) writes the status again with no answer of its own.
    const later = folder();
    fs.writeFileSync(path.join(later, "_STATUS.json"), JSON.stringify({ ...ended, summary: "kept" }));
    writeDeliveryStatus(later, { ...ended, state: "delivered_with_reservations" });
    expect(status(later)).toMatchObject({ state: "delivered_with_reservations", summary: "kept" });
  });

  test("a summary given with the status wins over the one kept", () => {
    const dir = folder();
    rememberAccount(dir, { ok: true, result: "the worker's words" });
    writeDeliveryStatus(dir, { ...ended, summary: "the engine's note" });
    expect(status(dir).summary).toBe("the engine's note");
  });

  test("the squads of one dispatch give one account, each under its name", () => {
    const dir = folder();
    rememberAccount(path.join(dir, "copy"), { ok: true, result: "The copy." });
    rememberAccount(path.join(dir, "design"), { ok: true, result: "The design." });
    gatherAccounts(dir, [{ name: "copy", root: path.join(dir, "copy") }, { name: "design", root: path.join(dir, "design") }, { name: "silent", root: path.join(dir, "silent") }]);
    expect(pendingAccount(dir)).toBe("## copy\n\nThe copy.\n\n## design\n\nThe design.");
  });

  test("a run from before the account moved is read from its _SUMMARY.md, and setAccount needs a status to write to", () => {
    const dir = folder();
    expect(accountIn(dir)).toBeNull();
    fs.writeFileSync(path.join(dir, "_SUMMARY.md"), "# Summary\n\nThe old report.\n");
    expect(accountIn(dir)).toBe("# Summary\n\nThe old report.");
    expect(setAccount(dir, "new")).toBe(false);
    fs.writeFileSync(path.join(dir, "_STATUS.json"), JSON.stringify({ state: "delivered" }));
    expect(setAccount(dir, "new")).toBe(true);
    expect(accountIn(dir)).toBe("new");
  });
});

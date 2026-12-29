// earlier-answers.test.ts — a Claude Code run that took more than one turn says
// its work in all of them: `result` is only the last (2.1.353, `earlier_results`).
import { afterAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runHeadless, withEarlierAnswers } from "../lib/host-agent-driver.ts";

const R = fs.mkdtempSync(path.join(os.tmpdir(), "earlier-"));
afterAll(() => fs.rmSync(R, { recursive: true, force: true }));

describe("the answers of the turns before the last", () => {
  test("come first, in order; with none, the last is the answer as it came", () => {
    expect(withEarlierAnswers(["I made the page.\n", "", "The tests pass."], "Done.")).toBe("I made the page.\n\nThe tests pass.\n\nDone.");
    for (const none of [undefined, null, [], [""], "text", [3]]) expect(withEarlierAnswers(none, " Done. ")).toBe(" Done. ");
    expect(withEarlierAnswers(["I made the page."], "")).toBe("I made the page.");
  });

  test.skipIf(process.platform === "win32")("a run keeps them in its result", () => {
    const bin = path.join(R, "bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "claude"), `#!/bin/sh\ncat > /dev/null\nprintf '%s' '${JSON.stringify({ type: "result", subtype: "success", is_error: false, session_id: "s1", total_cost_usd: 0.01, earlier_results: ["The report is in out/report.md."], result: "The background check ended well." })}'\n`, { mode: 0o755 });
    const before = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${before}`;
    try {
      const res = runHeadless({ runtime: "claude-code", prompt: "Do it.", cwd: R, timeoutMs: 20_000 } as never);
      expect(res.ok).toBe(true);
      expect(res.result).toBe("The report is in out/report.md.\n\nThe background check ended well.");
    } finally { process.env.PATH = before; }
  }, 30_000);
});

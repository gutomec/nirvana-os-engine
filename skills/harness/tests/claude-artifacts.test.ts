// claude-artifacts.test.ts — a claude child that does the work can publish a claude.ai artifact.
//
// `claude -p` has no artifact tool unless CLAUDE_CODE_ARTIFACT=1 is in its
// environment (read on 2.1.358; not in Anthropic's documentation). A worker,
// an `nrv exec` and a Glance turn get it, and the rule that an artifact is
// published only when it was asked for. A child with no tools, a router, a judge
// and whoever turned artifacts off do not.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { callHostAgent, runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { maestroDirective, turnEnvironment } from "../lib/control-plane/maestro-turn.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-artifacts-"));
const BIN = path.join(TMP, "bin");
const SEEN = path.join(TMP, "seen.json");
const NAMES = ["CLAUDE_CODE_ARTIFACT", "CLAUDE_CODE_ARTIFACT_AUTO_OPEN", "CLAUDE_CODE_DISABLE_ARTIFACT", "NIRVANA_CHILD_ENV"];
const SAVED = Object.fromEntries(["PATH", ...NAMES].map((name) => [name, process.env[name]]));

beforeAll(() => {
  writeFakeCli(BIN, "claude", `
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(SEEN)}, JSON.stringify([process.env.CLAUDE_CODE_ARTIFACT ?? null, process.env.CLAUDE_CODE_ARTIFACT_AUTO_OPEN ?? null]));
const at = process.argv.indexOf("--append-system-prompt");
fs.writeFileSync(${JSON.stringify(`${SEEN}.told`)}, at < 0 ? "" : process.argv[at + 1]);
try { await Bun.stdin.text(); } catch {}
console.log(JSON.stringify({ type: "result", result: "ok", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  process.env.PATH = `${BIN}${path.delimiter}${SAVED.PATH ?? ""}`;
});
beforeEach(() => { for (const name of NAMES) delete process.env[name]; });
afterAll(() => {
  for (const [name, value] of Object.entries(SAVED)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  fs.rmSync(TMP, { recursive: true, force: true });
});

/** What a child saw: the variable, and whether a browser may open by itself. */
function worker(extra: Record<string, unknown> = {}): [string | null, string | null] {
  const r = runHeadless({ runtime: "claude-code", prompt: "do it", cwd: TMP, timeoutMs: 20_000, dispatchRole: "solo", ...extra });
  expect(r.ok, r.error ?? r.stderr).toBe(true);
  return JSON.parse(fs.readFileSync(SEEN, "utf8"));
}

describe("claude.ai artifacts in the engine's claude children", () => {
  test("a worker, an errand and a Glance turn have them, and open no browser", () => {
    for (const dispatchRole of ["business", "employee", "squad", "agent-x", "solo", "exec"]) expect(worker({ dispatchRole })).toEqual(["1", "0"]);
    expect(turnEnvironment(TMP, {})).toMatchObject({ CLAUDE_CODE_ARTIFACT: "1", CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0" });
  });

  test("a child with no tools, a router, a judge and one of no known role do not, not even from the session that started the engine", () => {
    for (const inherited of [undefined, "1"]) {
      if (inherited) process.env.CLAUDE_CODE_ARTIFACT = inherited;
      for (const extra of [{ noTools: true }, { dispatchRole: "planner" }, { dispatchRole: undefined }]) expect(worker(extra)[0]).toBeNull();
      expect(worker({ dispatchRole: undefined, artifacts: true })[0]).toBe("1");
      const judged = callHostAgent("", "decide", { preferredHost: "claude-code", timeoutMs: 20_000 });
      expect("error" in judged ? judged.error : "").toBe("");
      expect(JSON.parse(fs.readFileSync(SEEN, "utf8"))[0]).toBeNull();
    }
  });

  test("whoever turned them off keeps them off, in the filtered environment too", () => {
    for (const mode of [undefined, "declared"]) {
      if (mode) process.env.NIRVANA_CHILD_ENV = mode;
      process.env.CLAUDE_CODE_DISABLE_ARTIFACT = "1";
      expect(worker()[0]).toBeNull();
      expect(turnEnvironment(TMP, { CLAUDE_CODE_DISABLE_ARTIFACT: "1" }).CLAUDE_CODE_ARTIFACT).toBeUndefined();
      delete process.env.CLAUDE_CODE_DISABLE_ARTIFACT;
      process.env.CLAUDE_CODE_ARTIFACT = "0";
      expect(worker()[0]).toBe("0");
      delete process.env.CLAUDE_CODE_ARTIFACT;
      expect(worker()[0]).toBe("1");
    }
  });

  test("the rule goes with the tool: published only when asked for, whoever starts the child, and none for a child without it", () => {
    const told = (extra: Record<string, unknown> = {}) => { worker(extra); return fs.readFileSync(`${SEEN}.told`, "utf8"); };
    for (const extra of [{}, { appendSystemPrompt: "Be brief." }, { appendSystemPrompt: "Be brief.", dispatchRole: "squad" }]) {
      expect(told(extra).split("CLAUDE.AI ARTIFACTS")).toHaveLength(2);
      expect(told(extra)).toContain("Publish one only when the request asks for an artifact, whatever the artifact tools say");
      expect(told(extra)).toContain("never say it was published without a link");
    }
    expect(told({ appendSystemPrompt: "Be brief." })).toStartWith("Be brief.\n");
    for (const extra of [{ noTools: true }, { dispatchRole: "planner" }]) expect(told({ ...extra, appendSystemPrompt: "Be brief." })).toBe("Be brief.");
    expect(maestroDirective(TMP).split("CLAUDE.AI ARTIFACTS")).toHaveLength(2);
  });
});

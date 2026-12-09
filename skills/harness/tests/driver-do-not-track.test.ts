// driver-do-not-track.test.ts — every agent the engine starts runs with DO_NOT_TRACK=1.
//
// A third-party tool a run brings in may report usage home; the tools that
// honour the convention stop. On by default, and a value the user set in their
// own environment (DO_NOT_TRACK=0 included) is kept.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { writeFakeCli } from "./helpers/fake-cli.ts";
import { runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { childEnvFor, doNotTrack } from "../../_shared/lib/child-env.ts";
import { turnEnvironment } from "../lib/control-plane/maestro-turn.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-dnt-"));
const BIN = path.join(TMP, "bin");
const SEEN = path.join(TMP, "seen.json");
const SAVED = { PATH: process.env.PATH, DO_NOT_TRACK: process.env.DO_NOT_TRACK };

beforeAll(() => {
  writeFakeCli(BIN, "claude", `
import * as fs from "node:fs";
fs.writeFileSync(${JSON.stringify(SEEN)}, JSON.stringify({ DO_NOT_TRACK: process.env.DO_NOT_TRACK ?? null }));
try { await Bun.stdin.text(); } catch {}
console.log(JSON.stringify({ type: "result", result: "ok", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  process.env.PATH = `${BIN}${path.delimiter}${SAVED.PATH ?? ""}`;
});
afterAll(() => {
  process.env.PATH = SAVED.PATH;
  if (SAVED.DO_NOT_TRACK === undefined) delete process.env.DO_NOT_TRACK; else process.env.DO_NOT_TRACK = SAVED.DO_NOT_TRACK;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const seen = () => JSON.parse(fs.readFileSync(SEEN, "utf8")).DO_NOT_TRACK;
const run = () => runHeadless({ runtime: "claude-code", prompt: "x", cwd: TMP, timeoutMs: 20_000 });

describe("the dispatched runtime's environment", () => {
  test("carries DO_NOT_TRACK=1 when the user set nothing", () => {
    delete process.env.DO_NOT_TRACK;
    const r = run();
    expect(r.ok, r.error ?? r.stderr).toBe(true);
    expect(seen()).toBe("1");
  });

  test("keeps the user's own DO_NOT_TRACK=0", () => {
    process.env.DO_NOT_TRACK = "0";
    const r = run();
    expect(r.ok, r.error ?? r.stderr).toBe(true);
    expect(seen()).toBe("0");
  });
});

describe("doNotTrack", () => {
  test("sets 1 on an empty or missing value and keeps any other", () => {
    expect(doNotTrack({}).DO_NOT_TRACK).toBe("1");
    expect(doNotTrack({ DO_NOT_TRACK: " " }).DO_NOT_TRACK).toBe("1");
    expect(doNotTrack({ DO_NOT_TRACK: "0" }).DO_NOT_TRACK).toBe("0");
  });

  test("the user's value survives the declared-mode allowlist", () => {
    expect(childEnvFor({ PATH: "/bin", DO_NOT_TRACK: "0" }, { mode: "declared", declared: [] }).DO_NOT_TRACK).toBe("0");
  });

  test("a control-plane turn gets it too", () => {
    const projectRoot = fs.mkdtempSync(path.join(TMP, "proj-"));
    expect(turnEnvironment(projectRoot, { PATH: process.env.PATH }).DO_NOT_TRACK).toBe("1");
    expect(turnEnvironment(projectRoot, { PATH: process.env.PATH, DO_NOT_TRACK: "0" }).DO_NOT_TRACK).toBe("0");
  });
});

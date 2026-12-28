// codex-whole-reads.test.ts — what Codex is told about reading files.
//
// One tool call on Codex returns about 10,000 tokens and drops the middle, whatever the command inside asks for: a
// worker that opened its skills in one `cat` never saw most of them (2026-12-28). The first line of the call raises
// the limit, and only a run that is told so writes it.
//
// Hermetic: a fake `codex` on a temp PATH keeps what arrives on STDIN. No model, no network.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CODEX_WHOLE_READS, runHeadless } from "../../_shared/lib/host-agent-driver.ts";
import { writeFakeCli } from "./helpers/fake-cli.ts";

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-codex-reads-"));
const BIN = path.join(TMP, "bin");
const GIVEN = path.join(TMP, "stdin.txt");
const SAVED = { PATH: process.env.PATH, GIVEN: process.env.FAKE_STDIN_FILE };

beforeAll(() => {
  writeFakeCli(BIN, "codex", `
import * as fs from "node:fs";
fs.writeFileSync(process.env.FAKE_STDIN_FILE!, await Bun.stdin.text());
const argv = Bun.argv.slice(2), at = argv.indexOf("-o");
if (at >= 0) fs.writeFileSync(argv[at + 1]!, "ok");
console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
`);
  process.env.PATH = `${BIN}${path.delimiter}${SAVED.PATH ?? ""}`;
  process.env.FAKE_STDIN_FILE = GIVEN;
});
afterAll(() => {
  process.env.PATH = SAVED.PATH;
  if (SAVED.GIVEN === undefined) delete process.env.FAKE_STDIN_FILE; else process.env.FAKE_STDIN_FILE = SAVED.GIVEN;
  fs.rmSync(TMP, { recursive: true, force: true });
});

const given = (over: Record<string, unknown>) => {
  runHeadless({ runtime: "codex", prompt: "MAKE THE PAGE", cwd: TMP, appendSystemPrompt: "THE RULES", ...over } as never);
  return fs.readFileSync(GIVEN, "utf8");
};

describe("reading whole files on Codex", () => {
  test("a run, a correction and a judge are told the line that raises the limit, before everything else", () => {
    for (const over of [{}, { sessionId: "01a2-session" }, { yolo: false }]) {
      const text = given(over);
      expect(text.startsWith(CODEX_WHOLE_READS)).toBe(true);
      expect(text).toContain('// @exec: {"max_output_tokens": 60000}');
      expect(text.indexOf("THE RULES")).toBeLessThan(text.indexOf("MAKE THE PAGE"));
    }
  });

  test("a call with no tools reads nothing, and is told nothing", () => {
    expect(given({ noTools: true })).not.toContain("@exec");
  });
});

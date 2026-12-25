// runtime-identity-roster.test.ts — nine runtimes, recognised nine ways.
//
// The engine has to answer three questions about a runtime, and until this cut
// it answered them from three hand-written tables that had each stopped
// growing at a different moment:
//
//   "which runtime am I running inside?"   detectCurrentHost — 7 of 9
//   "what did the user call it?"           RUNTIME_ALIASES   — 7 of 9
//   "did the brief name one?"              MENTION_NAMES     — 7 of 9
//                                          MENTION_CUE       — 5 of 9
//
// The cue is the one that shows how quiet this failure is: `kimi-cli` and
// `grok-cli` were listed in the map next to it, and nothing could ever reach
// them, because the cue's own alternation of names had never been extended.
// `USE_QWEN` was answered with "unknown runtime — rule ignored"; a session
// inside `qwen-code` or `opencode` identified as nobody and the work was handed
// to whichever vendor happened to be first on PATH.
//
// Every case below names its runtime literally. That is deliberate: a test that
// derives its expectations from the same table as the code would have passed
// against all four bugs.
import { describe, expect, test, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  canonicalRuntimeName, detectCurrentHost, detectSessionHost, parseWindowsProcessTable, detectRuntimeMention, hostFromAncestors, loadRuntimeRules,
  type ProcessLookup,
} from "../lib/runtime-rules.ts";
import { listRuntimes, type Runtime } from "../../_shared/lib/host-agent-driver.ts";

// An app folder with no runtime-policy.json: Nirvana Desktop's policy, when
// this machine has one, prevails over every USE_* rule these tests write.
const NO_APP = { NIRVANA_HOST_DIR: fs.mkdtempSync(path.join(os.tmpdir(), "roster-no-app-")) };
import { forwardedEnv } from "../../_shared/lib/orca-worker.ts";

/** The roster as it stands. A tenth adapter makes this list fail, which is the
 *  point: the reminder lands here, where all three answers are stated. */
const ROSTER: Runtime[] = [
  "claude-code", "codex", "antigravity-cli", "pi",
  "kimi-cli", "grok-cli", "qwen-code", "opencode", "muse-code",
];

test("the roster this file speaks for is the driver's roster", () => {
  expect(listRuntimes().map((r) => r.name).sort()).toEqual([...ROSTER].sort());
});

describe("which runtime am I running inside", () => {
  // One real marker per runtime, written out here rather than read from the
  // table the code uses.
  test.each([
    ["claude-code", "CLAUDECODE"],
    ["claude-code", "CLAUDE_CODE_SESSION_ID"],
    ["codex", "CODEX_THREAD_ID"],
    ["codex", "CODEX_SANDBOX"],
    ["antigravity-cli", "ANTIGRAVITY_SESSION_ID"],
    ["antigravity-cli", "AGY_SESSION_ID"],
    ["pi", "PI_CODING_AGENT"],
    ["kimi-cli", "KIMI_SESSION_ID"],
    ["grok-cli", "GROK_SESSION_ID"],
    ["qwen-code", "QWEN_SESSION_ID"],
    ["opencode", "OPENCODE_SESSION_ID"],
    ["muse-code", "MUSE_SESSION_ID"],
    ["muse-code", "MUSE_THREAD_ID"],
  ] as Array<[Runtime, string]>)("%s is identified by %s", (expected, marker) => {
    expect(detectCurrentHost({ [marker]: "1" })).toBe(expected);
  });

  test("a bare shell identifies nobody, and says so", () => {
    expect(detectCurrentHost({})).toBeNull();
    expect(detectCurrentHost({ PATH: "/usr/bin", TERM_PROGRAM: "ghostty" })).toBeNull();
  });

  test("a derivative answers with itself, not with the CLI it forked", () => {
    // qwen-code is a Gemini CLI fork and antigravity-cli is Gemini-family:
    // both can carry the parent's variables, so both are tested first.
    expect(detectCurrentHost({ GEMINI_CLI: "1", QWEN_SESSION_ID: "q" })).toBe("qwen-code");
    expect(detectCurrentHost({ GEMINI_SESSION_ID: "g", ANTIGRAVITY_SESSION_ID: "a" })).toBe("antigravity-cli");
  });

  test("a Muse Code started inside Claude Code answers with Muse", () => {
    // Measured on muse 1.4.25: its commands keep every variable of the agent
    // that started it, CLAUDE_CODE_SESSION_ID included.
    expect(detectCurrentHost({ CLAUDE_CODE_SESSION_ID: "c", CLAUDECODE: "1", MUSE_SESSION_ID: "m" })).toBe("muse-code");
  });

  test("a Gemini CLI session (no longer a runtime) identifies nobody", () => {
    expect(detectCurrentHost({ GEMINI_SESSION_ID: "g" })).toBeNull();
    expect(detectCurrentHost({ GEMINI_CLI: "1" })).toBeNull();
    expect(detectCurrentHost({ NIRVANA_HOST_RUNTIME: "gemini-cli" })).toBeNull();
  });

  test("NIRVANA_HOST_RUNTIME is checked before every vendor marker", () => {
    expect(detectCurrentHost({ NIRVANA_HOST_RUNTIME: "opencode", CLAUDECODE: "1" })).toBe("opencode");
    expect(detectCurrentHost({ NIRVANA_HOST_RUNTIME: "qwen-code", CLAUDECODE: "1" })).toBe("qwen-code");
  });
});

describe("a host that exports no marker is found in the process tree", () => {
  /** A fake process table: pid → [ppid, command line]. */
  const table = (rows: Record<number, [number, string]>): ProcessLookup => (pid) =>
    rows[pid] ? { ppid: rows[pid][0], args: rows[pid][1] } : null;

  test("nrv run from agy's shell answers antigravity-cli", () => {
    const lookup = table({
      40: [30, "bun /Users/u/.nirvana/skills/harness/scripts/dispatch.ts launch-lab-br --exec"],
      30: [20, "bash /Users/u/.local/bin/nrv dispatch launch-lab-br --exec"],
      20: [10, "/bin/zsh -c nrv dispatch launch-lab-br --exec"],
      10: [1, "/Users/u/.local/bin/agy --dangerously-skip-permissions"],
    });
    expect(hostFromAncestors(lookup, 40)).toBe("antigravity-cli");
  });

  test("a CLI run by node is matched on its script", () => {
    const lookup = table({ 20: [10, "/bin/zsh -c nrv find x"], 10: [1, "node /opt/homebrew/bin/grok"] });
    expect(hostFromAncestors(lookup, 20)).toBe("grok-cli");
    // The Gemini CLI is no longer a runtime: its process is nobody's host.
    expect(hostFromAncestors(table({ 20: [10, "/bin/zsh -c nrv find x"], 10: [1, "node /opt/homebrew/bin/gemini"] }), 20)).toBeNull();
  });

  test("the nearest CLI wins, and a plain terminal identifies nobody", () => {
    const nested = table({ 30: [20, "/bin/zsh"], 20: [10, "codex"], 10: [1, "/Users/u/.local/bin/claude"] });
    expect(hostFromAncestors(nested, 30)).toBe("codex");
    const plain = table({ 30: [20, "/bin/zsh -l"], 20: [1, "/Applications/Ghostty.app/Contents/MacOS/ghostty"] });
    expect(hostFromAncestors(plain, 30)).toBeNull();
    expect(hostFromAncestors(() => null, 30)).toBeNull();
  });
});

describe("what the user called it", () => {
  test.each([
    ["claude-code", "claude"], ["claude-code", "claude-code"],
    ["codex", "codex"], ["codex", "codex-cli"],
    ["antigravity-cli", "agy"], ["antigravity-cli", "antigravity"],
    ["pi", "pi"], ["pi", "pi-dev"],
    ["kimi-cli", "kimi"], ["kimi-cli", "kimi-code"],
    ["grok-cli", "grok"],
    ["qwen-code", "qwen"], ["qwen-code", "qwen-code"],
    ["opencode", "opencode"], ["opencode", "open-code"],
    ["muse-code", "muse"], ["muse-code", "muse-code"],
  ] as Array<[Runtime, string]>)("%s answers to '%s'", (expected, typed) => {
    expect(canonicalRuntimeName(typed)).toBe(expected);
  });

  test("a USE_ rule is accepted for every runtime on the roster", () => {
    const suffix = (r: Runtime) => r.toUpperCase().replace(/-/g, "_");
    const env = Object.fromEntries(ROSTER.map((r) => [`USE_${suffix(r)}`, `rule for ${r}`]));
    const rules = loadRuntimeRules(null, { ...NO_APP, ...env } as NodeJS.ProcessEnv);
    expect(rules.map((r) => r.runtime).sort()).toEqual([...ROSTER].sort());
  });

  test("gemini and gemini-cli are no longer runtime names: they pass through, unknown", () => {
    expect(canonicalRuntimeName("gemini")).toBe("gemini" as Runtime);
    expect(canonicalRuntimeName("gemini-cli")).toBe("gemini-cli" as Runtime);
    expect(listRuntimes().some((r) => r.name === ("gemini-cli" as Runtime))).toBe(false);
  });

  test("an unknown suffix is still ignored, not guessed", () => {
    expect(loadRuntimeRules(null, { ...NO_APP, USE_NOTHING: "x" } as NodeJS.ProcessEnv)).toEqual([]);
  });
});

describe("did the brief name one", () => {
  test.each([
    ["claude-code", "use claude for this"],
    ["codex", "run it on codex"],
    ["antigravity-cli", "use agy to research"],
    ["pi", "run it on pi"],
    ["kimi-cli", "use kimi for this"],
    // A Portuguese cue: a runtime is named in any language.
    ["grok-cli", "despache via grok"],
    ["qwen-code", "use qwen for this"],
    ["opencode", "use opencode for this"],
    ["muse-code", "use muse for this"],
    ["muse-code", "run it on muse code"],
    ["hermes", "notify via hermes"],
  ] as Array<[string, string]>)("%s, from: %s", (expected, brief) => {
    expect(detectRuntimeMention(brief)?.runtime).toBe(expected as Runtime);
  });

  test("the name alone is content, not an instruction", () => {
    expect(detectRuntimeMention("write about the statue of Hermes")).toBeNull();
    expect(detectRuntimeMention("an article about the number pi")).toBeNull();
    expect(detectRuntimeMention("a book about Leonardo's codex")).toBeNull();
  });

  test("two runtimes named is ambiguous, and nothing is guessed", () => {
    expect(detectRuntimeMention("use codex and then use qwen")).toBeNull();
  });
});

describe("a dispatched child answers with itself", () => {
  // A CLI exports its session markers to everything it starts, so a child
  // spawned from a Claude Code session inherits CLAUDECODE=1. Without a stamp,
  // any `nrv` that child runs reads the session as claude-code and routes the
  // next step back to a vendor the user is not in.
  const roots: string[] = [];
  afterAll(() => { for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true }); });

  test("the Orca worker terminal is pinned to the runtime it IS", () => {
    const parent = { CLAUDECODE: "1", NIRVANA_HOST_RUNTIME: "claude-code", NIRVANA_TRACE_ID: "t1", PATH: "/bin" };
    const env = forwardedEnv(parent, "codex");
    expect(env.NIRVANA_HOST_RUNTIME).toBe("codex");
    expect(env.NIRVANA_TRACE_ID).toBe("t1");   // the engine's own vars still travel
    expect(env.PATH).toBeUndefined();          // and nothing else does
  });

  test("a real spawned child reads its OWN runtime, not the session's", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "nrv-stamp-")));
    roots.push(root);
    const binDir = path.join(root, "bin");
    const seen = path.join(root, "seen.txt");
    // The fake reports the one variable this test is about and exits clean.
    const { writeFakeCli } = await import("./helpers/fake-cli.ts");
    writeFakeCli(binDir, "grok", `
      import * as fs from "node:fs";
      try { await Bun.stdin.text(); } catch {}
      fs.writeFileSync(${JSON.stringify(seen)}, process.env.NIRVANA_HOST_RUNTIME ?? "<unset>");
      console.log("done");
    `);
    const { runHeadless } = await import("../../_shared/lib/host-agent-driver.ts");
    const previousPath = process.env.PATH;
    const previousHost = process.env.NIRVANA_HOST_RUNTIME;
    // The session this dispatch runs FROM says claude-code, loudly.
    process.env.PATH = `${binDir}${path.delimiter}${previousPath}`;
    process.env.NIRVANA_HOST_RUNTIME = "claude-code";
    try {
      runHeadless({ runtime: "grok-cli", prompt: "oi", cwd: root, yolo: true, timeoutMs: 30_000 });
    } finally {
      process.env.PATH = previousPath;
      if (previousHost === undefined) delete process.env.NIRVANA_HOST_RUNTIME;
      else process.env.NIRVANA_HOST_RUNTIME = previousHost;
    }
    expect(fs.readFileSync(seen, "utf8")).toBe("grok-cli");
  }, 60_000);

  test("outside a dispatch the stamp is not left behind", () => {
    // The spawn context is restored after the runner returns, so an unrelated
    // later spawn does not inherit the last dispatched runtime's name.
    expect(process.env.NIRVANA_HOST_RUNTIME ?? "<unset>").not.toBe("grok-cli");
  });
});

describe("the declarable roster agrees with the executable one", () => {
  // `requirements.minimum[].runtime` is declared in four places: the Zod
  // validator, its Python twin, the generated squad schema and the
  // hand-authored business schema. They had drifted into three different
  // answers — the business schema rejected `pi` and `antigravity-cli` that the
  // squad schema accepted, and none of the four had heard of kimi, grok or
  // qwen, so a squad could not say which runtime it actually needs.
  const REPO = path.resolve(import.meta.dir, "..", "..", "..");
  // `\r` stripped: git checks these files out with CRLF on Windows, and a
  // pattern anchored on "\n\n\nclass " then matches nothing there. A test that
  // only passes on the machine it was written on proves nothing about the code.
  const read = (p: string) => fs.readFileSync(path.join(REPO, p), "utf8").replace(/\r\n/g, "\n");
  const runtimeEnumOf = (schema: string): string[] => {
    const found: string[] = [];
    const walk = (node: any) => {
      if (Array.isArray(node)) return node.forEach(walk);
      if (!node || typeof node !== "object") return;
      for (const [k, v] of Object.entries<any>(node)) {
        if (k === "runtime" && v && typeof v === "object" && Array.isArray(v.enum)) found.push(...v.enum);
        else walk(v);
      }
    };
    walk(JSON.parse(read(schema)));
    return found;
  };

  /** Every exec runtime must be declarable; the extras are hosts that can be
   *  required but never dispatched to, and `gemini-cli`, no longer a runtime
   *  but still accepted so manifests written while it was one keep validating. */
  const DECLARABLE = [...ROSTER, "antigravity", "cursor", "openclaw", "gemini-cli"];

  test("the Zod validator covers every runtime the driver can execute", () => {
    const block = read("skills/_shared/validators/validators.ts").match(/const Runtime = z\.enum\(\[([\s\S]*?)\]\)/)![1];
    const names = [...block.matchAll(/'([a-z0-9-]+)'/g)].map((m) => m[1]);
    expect(names.sort()).toEqual([...DECLARABLE].sort());
  });

  test("the Python twin says the same thing", () => {
    const block = read("skills/_shared/validators/validators.py").match(/class Runtime\(str, Enum\):([\s\S]*?)\n\n\nclass /)![1];
    const names = [...block.matchAll(/= "([a-z0-9-]+)"/g)].map((m) => m[1]);
    expect(names.sort()).toEqual([...DECLARABLE].sort());
  });

  test("both JSON schemas publish that same list, and agree with each other", () => {
    const squad = runtimeEnumOf("skills/_shared/schemas/squad.schema.json");
    const business = runtimeEnumOf("skills/_shared/schemas/business.schema.json");
    expect(squad.sort()).toEqual([...DECLARABLE].sort());
    expect(business.sort()).toEqual(squad);
  });
});

describe("Windows-shaped process trees", () => {
  const table = (rows: Record<number, [number, string]>): ProcessLookup => (pid) =>
    rows[pid] ? { ppid: rows[pid][0], args: rows[pid][1] } : null;

  test("agy.exe with a quoted path that has spaces", () => {
    const lookup = table({
      400: [300, '"C:\\Users\\Ana Souza\\.bun\\bin\\bun.exe" C:\\nrv\\dispatch.ts x'],
      300: [200, 'C:\\Windows\\System32\\cmd.exe /c nrv dispatch x'],
      200: [1, '"C:\\Program Files\\Antigravity\\bin\\AGY.EXE" --yolo'],
    });
    expect(hostFromAncestors(lookup, 400)).toBe("antigravity-cli");
  });

  test("node.exe running a .js launcher or a package directory", () => {
    const codex = table({ 20: [10, "cmd /c nrv"], 10: [1, '"C:\\Program Files\\nodejs\\node.exe" C:\\Users\\a\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js'] });
    expect(hostFromAncestors(codex, 20)).toBe("codex");
    const grok = table({ 20: [10, "cmd /c nrv"], 10: [1, "node.exe C:\\Users\\a\\npm\\node_modules\\@vibe-kit\\grok-cli\\dist\\index.js"] });
    expect(hostFromAncestors(grok, 20)).toBe("grok-cli");
    const gemini = table({ 20: [10, "cmd /c nrv"], 10: [1, "node.exe C:\\Users\\a\\npm\\node_modules\\@google\\gemini-cli\\dist\\index.js --yolo"] });
    expect(hostFromAncestors(gemini, 20)).toBeNull();
  });

  test("a .cmd shim and a plain terminal", () => {
    expect(hostFromAncestors(table({ 20: [1, "C:\\Users\\a\\npm\\claude.CMD --resume"] }), 20)).toBe("claude-code");
    expect(hostFromAncestors(table({ 20: [10, "powershell.exe -NoLogo"], 10: [1, "C:\\Windows\\explorer.exe"] }), 20)).toBeNull();
  });

  test("parses the Get-CimInstance JSON, array or single object, null command lines", () => {
    const rows = parseWindowsProcessTable(JSON.stringify([
      { ProcessId: 5, ParentProcessId: 4, CommandLine: "agy.exe" },
      { ProcessId: 4, ParentProcessId: 0, CommandLine: null },
    ]));
    expect(rows.get(5)).toEqual({ ppid: 4, args: "agy.exe" });
    expect(rows.get(4)?.args).toBe("");
    expect(parseWindowsProcessTable(JSON.stringify({ ProcessId: 9, ParentProcessId: 1, CommandLine: "x" })).size).toBe(1);
    expect(parseWindowsProcessTable("not json").size).toBe(0);
  });
});

describe("detectSessionHost", () => {
  test("markers win; NRV_HOST_ANCESTRY=0 skips the process walk", () => {
    expect(detectSessionHost({ CODEX_THREAD_ID: "x" })).toBe("codex");
    expect(detectSessionHost({ NRV_HOST_ANCESTRY: "0" })).toBeNull();
  });
});

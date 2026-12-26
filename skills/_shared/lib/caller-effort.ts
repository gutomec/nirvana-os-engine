// caller-effort.ts — the effort of the session that started this work, where it can be read.
//
// A worker that runs on the same runtime as the session that started it runs at
// that session's effort: the person chose it there, and a dispatch must not
// work below what the person uses when they work directly. The engine passes it
// only when nothing was set explicitly (the run, execution.effort, the economy
// profile); without either, each CLI reads its own configuration.
//
// Where each runtime says it:
//   claude-code  hands its effort to every command it runs as CLAUDE_EFFORT
//                (claude 2.1.349, measured 2026-12-17: a session started with
//                `--effort low` gives its commands CLAUDE_EFFORT=low).
//   codex        hands no effort, but gives its commands CODEX_THREAD_ID, and
//                writes every turn's settings to the session's rollout file as
//                `{"type":"turn_context","payload":{"effort":…}}` (codex-cli
//                0.177.3, read 2026-12-17). The last one is the effort now, also
//                after a change in the middle of the session.
//   antigravity-cli  hands its commands ANTIGRAVITY_CONVERSATION_ID and no effort;
//                its conversations (~/.gemini/antigravity-cli/conversations/<id>.db)
//                keep a turn's settings only as protobuf blobs with no field names
//                (agy 1.6.4, read 2026-12-26): not read, its own configuration decides.
//   others       nothing measured: the runtime's own configuration decides.
//
// Levels do not mean the same on two runtimes, so an effort is never carried
// from one runtime to another.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isEffortLevel, type EffortLevel } from "./system-model.ts";

type Env = Record<string, string | undefined>;

/** How much of a rollout file is read from its end first: a session where the
 *  person writes has a turn's settings near the end. One long turn (a worker
 *  that runs for an hour) leaves them megabytes back, and then the whole file is
 *  read once; measured: a 32 MB rollout of one turn, 2026-12-17. */
const TAIL_BYTES = 4 * 1024 * 1024;
const CHUNK_BYTES = 1024 * 1024;

/** The rollout file of a codex thread, or null. Its name ends with the thread id. */
export function codexRolloutOf(threadId: string, env: Env = process.env): string | null {
  if (!/^[A-Za-z0-9-]+$/.test(threadId)) return null;
  const root = path.join(env.CODEX_HOME || path.join(env.HOME || env.USERPROFILE || os.homedir(), ".codex"), "sessions");
  const suffix = `-${threadId}.jsonl`;
  // Newest first: a session in use was most likely started recently.
  const down = (dir: string): string[] => {
    try { return fs.readdirSync(dir).filter((n) => /^\d+$/.test(n)).sort().reverse(); } catch { return []; }
  };
  for (const year of down(root)) {
    for (const month of down(path.join(root, year))) {
      for (const day of down(path.join(root, year, month))) {
        const dir = path.join(root, year, month, day);
        let names: string[];
        try { names = fs.readdirSync(dir); } catch { continue; }
        const hit = names.find((n) => n.startsWith("rollout-") && n.endsWith(suffix));
        if (hit) return path.join(dir, hit);
      }
    }
  }
  return null;
}

/** The effort a `turn_context` line carries, or undefined when the line is not one. */
function turnEffort(line: string): string | null | undefined {
  if (!line.includes("\"turn_context\"")) return undefined;
  try {
    const o = JSON.parse(line);
    if (o?.type !== "turn_context") return undefined;
    const effort = o.payload?.effort ?? o.payload?.reasoning_effort;
    return typeof effort === "string" && effort.trim() ? effort.trim().toLowerCase() : null;
  } catch { return undefined; } // a line cut at the edge of the window, or not JSON
}

const lastEffortCache = new Map<string, { size: number; effort: string | null }>();

/** The effort of the last turn recorded in a codex rollout file, or null. */
export function lastCodexTurnEffort(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const size = fs.fstatSync(fd).size;
    const cached = lastEffortCache.get(file);
    if (cached && cached.size === size) return cached.effort;
    const remember = (effort: string | null) => { lastEffortCache.set(file, { size, effort }); return effort; };
    // The end first.
    const length = Math.min(size, TAIL_BYTES);
    const tail = Buffer.alloc(length);
    fs.readSync(fd, tail, 0, length, size - length);
    const lines = tail.toString("utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const effort = turnEffort(lines[i]);
      if (effort !== undefined) return remember(effort);
    }
    if (length === size) return remember(null);
    // Then the whole file, keeping the last one.
    let found: string | null = null;
    let carry = "";
    const chunk = Buffer.alloc(CHUNK_BYTES);
    for (let at = 0; at < size; at += CHUNK_BYTES) {
      const n = fs.readSync(fd, chunk, 0, CHUNK_BYTES, at);
      const parts = (carry + chunk.subarray(0, n).toString("utf8")).split("\n");
      carry = parts.pop() ?? "";
      for (const line of parts) {
        const effort = turnEffort(line);
        if (effort !== undefined) found = effort;
      }
    }
    const effort = turnEffort(carry);
    return remember(effort !== undefined ? effort : found);
  } catch {
    return null;
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* closed */ } }
  }
}

/** The effort of the calling session when it is `runtime` itself, as an engine
 *  level, or null: another runtime called, the runtime says nothing, or it uses
 *  a level the engine does not pass. `caller` is the runtime hosting the
 *  session (runtime-rules detectCurrentHost). */
export function callerEffort(runtime: string, caller: string | null, env: Env = process.env): EffortLevel | null {
  if (!caller || caller !== runtime) return null;
  let raw: string | null = null;
  if (runtime === "claude-code") raw = (env.CLAUDE_EFFORT ?? "").trim().toLowerCase() || null;
  else if (runtime === "codex") {
    const thread = (env.CODEX_THREAD_ID ?? "").trim();
    const file = thread ? codexRolloutOf(thread, env) : null;
    raw = file ? lastCodexTurnEffort(file) : null;
  }
  return raw && isEffortLevel(raw) ? raw : null;
}

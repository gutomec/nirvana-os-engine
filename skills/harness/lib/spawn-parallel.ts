// spawn-parallel.ts — several child processes at once, from synchronous code.
//
// The delivery pipeline is synchronous and judged one session after another: 23
// sessions of a minute each held a finished delivery for 25 minutes. This runs
// a group of them side by side and returns when the last one ends. It starts
// itself as a child, which is the one place that can wait for many at once.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { ENGINE_BUN_ARGS } from "../../_shared/lib/engine-bun.js";

export interface SpawnResult { status: number | null; stdout: string }

/** Runs `bun <argv>` (one of the engine's programs) for each entry, all at the same time, and returns their results in order. */
export function spawnAllSync(calls: readonly (readonly string[])[], env: NodeJS.ProcessEnv): SpawnResult[] {
  const options = { windowsHide: true, encoding: "utf8" as const, env, maxBuffer: 256 * 1024 * 1024 };
  if (calls.length === 1) {
    const one = spawnSync("bun", [...ENGINE_BUN_ARGS, ...calls[0]], options);
    return [{ status: one.status, stdout: one.stdout ?? "" }];
  }
  const r = spawnSync("bun", [...ENGINE_BUN_ARGS, import.meta.path], { ...options, input: JSON.stringify(calls), stdio: ["pipe", "pipe", "inherit"] });
  try {
    const out = JSON.parse(r.stdout);
    if (Array.isArray(out) && out.length === calls.length) return out;
  } catch { /* the group died: no call has a result */ }
  return calls.map(() => ({ status: null, stdout: "" }));
}

function run(argv: string[]): Promise<SpawnResult> {
  return new Promise((resolve) => {
    const child = spawn("bun", [...ENGINE_BUN_ARGS, ...argv], { windowsHide: true, stdio: ["ignore", "pipe", "inherit"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (chunk) => chunks.push(chunk));
    child.on("error", () => resolve({ status: null, stdout: "" }));
    child.on("close", (status) => resolve({ status, stdout: Buffer.concat(chunks).toString("utf8") }));
  });
}

async function main() {
  // Read in one go: on Windows, Bun ends a program whose only pending work is Bun.stdin.text().
  const calls = JSON.parse(readFileSync(0, "utf8")) as string[][];
  process.stdout.write(JSON.stringify(await Promise.all(calls.map(run))));
}

// `main().catch` and not a top-level await: the pipeline is loaded with require() by the supervisor.
if (import.meta.main) main().catch((e) => { console.error(e); process.exit(1); });

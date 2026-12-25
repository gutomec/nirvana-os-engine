// machine-room.ts — whether this computer has room for one more agent session.
//
// Each part of a plan is a whole agent session: a runtime process and what it
// starts. Several of them at once on a computer already short of memory froze a
// Mac twice in December 2026. A plan therefore starts one more part only while
// memory and the processor have room; the first part always starts, since one
// at a time is never worse than the work done by hand.
//
// macOS counts the memory it can give back (inactive, purgeable, compressed)
// as used in os.freemem(), which read 6% on a Mac whose own figure was 60%:
// there the figure comes from `memory_pressure -Q`, the one the system shows.
import { spawnSync } from "node:child_process";
import * as os from "node:os";

export interface MachineRoom {
  room: boolean;
  /** Memory free, in percent; null when it could not be read. */
  freePercent: number | null;
  /** The last minute's load for each processor core; 0 where the system does not report it (Windows). */
  loadPerCore: number;
  reason?: string;
}

/** Below this much free memory no other session starts. */
export const MIN_FREE_PERCENT = 20;
/** Above this load per core no other session starts. */
export const MAX_LOAD_PER_CORE = 2;

/** Free memory in percent, as the system itself reports it. */
export function freeMemoryPercent(platform: NodeJS.Platform = process.platform): number | null {
  if (platform === "darwin") {
    try {
      const r = spawnSync("/usr/bin/memory_pressure", ["-Q"], { encoding: "utf8", timeout: 5_000, windowsHide: true });
      const match = /free percentage:\s*(\d+(?:\.\d+)?)%/i.exec(String(r.stdout ?? ""));
      if (match) return Number(match[1]);
    } catch { /* falls back below */ }
  }
  const total = os.totalmem();
  return total > 0 ? Math.round((os.freemem() / total) * 100) : null;
}

export function machineRoom(read: { freePercent?: () => number | null; load?: () => number; cores?: () => number } = {}): MachineRoom {
  const freePercent = (read.freePercent ?? freeMemoryPercent)();
  const cores = Math.max(1, (read.cores ?? (() => os.cpus().length))());
  const loadPerCore = (read.load ?? (() => os.loadavg()[0] ?? 0))() / cores;
  if (freePercent !== null && freePercent < MIN_FREE_PERCENT) {
    return { room: false, freePercent, loadPerCore, reason: `only ${freePercent}% of memory is free` };
  }
  if (loadPerCore > MAX_LOAD_PER_CORE) {
    return { room: false, freePercent, loadPerCore, reason: `the processor is busy (load ${loadPerCore.toFixed(1)} per core)` };
  }
  return { room: true, freePercent, loadPerCore };
}

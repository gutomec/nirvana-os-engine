// runtime-report.ts — what each installed runtime would get from a dispatch
// started now: its version, the model and the effort passed to it, and whether
// it takes them at all. `nrv doctor` prints one line per runtime and hands the
// same rows to `--json`, so an effort or a model that never reaches a runtime
// shows up in the report instead of in a run that looked obeyed.
import { spawn } from "node:child_process";
import { resolveExecutable, settingsPassedTo } from "../../_shared/lib/host-agent-driver.ts";

export interface RuntimeReport {
  name: string;
  cli: string;
  path: string;
  /** First line of `<cli> --version`, or null when it did not answer in time. */
  version: string | null;
  model: string | null;
  /** "host": the model a host app keeps for this runtime; "pin": execution.model. */
  model_source: "host" | "pin" | null;
  model_taken: boolean;
  /** A pinned model this runtime's adapter does not pass (a Claude model on codex). */
  model_dropped: string | null;
  effort: string | null;
  /** "pin": execution.effort or a profile; "session": the calling session's effort. */
  effort_source: "pin" | "session" | null;
  effort_taken: boolean;
  /** The effort asked for, when this runtime does not take one. */
  effort_not_passed: string | null;
}

/** `<cli> --version`, first line, or null after `timeoutMs`. Never throws. */
export function probeVersion(cli: string, timeoutMs: number): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v: string | null) => { if (!done) { done = true; resolve(v); } };
    try {
      const exe = resolveExecutable(cli);
      const child = spawn(exe.command, exe.args(["--version"]), { windowsHide: true, shell: exe.shell, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout?.on("data", (d) => { out += d; });
      child.stderr?.on("data", (d) => { err += d; });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* gone */ } finish(null); }, timeoutMs);
      child.on("error", () => { clearTimeout(timer); finish(null); });
      child.on("close", () => {
        clearTimeout(timer);
        const line = (out.trim() || err.trim()).split(/\r?\n/)[0]?.trim().slice(0, 80) ?? "";
        finish(line || null);
      });
    } catch { finish(null); }
  });
}

/** One row per installed runtime; the version probes run side by side. */
export async function runtimeReport(installed: Array<{ name: string; cli: string; path: string }>, timeoutMs = 5000): Promise<RuntimeReport[]> {
  const versions = await Promise.all(installed.map((rt) => probeVersion(rt.cli, timeoutMs)));
  return installed.map((rt, i) => {
    const s = settingsPassedTo(rt.name);
    return {
      name: rt.name, cli: rt.cli, path: rt.path, version: versions[i],
      model: s.model, model_source: s.modelSource, model_taken: s.modelTaken, model_dropped: s.modelDropped,
      effort: s.effort, effort_source: s.effortSource, effort_taken: s.effortTaken,
      effort_not_passed: s.effortTaken ? null : s.effortAsked,
    };
  });
}

/** The doctor's note for one runtime. */
export function runtimeReportNote(r: RuntimeReport): string {
  const model = !r.model_taken
    ? "model: not taken by this runtime"
    : r.model
      ? `model: ${r.model} (${r.model_source === "host" ? "kept by the host app" : "pinned"})`
      : r.model_dropped
        ? `model: none, the program's own (the pin ${r.model_dropped} is not one of its models)`
        : "model: none, the program's own";
  const effort = !r.effort_taken
    ? `effort: not taken by this version${r.effort_not_passed ? ` (${r.effort_not_passed} asked, not passed)` : ""}`
    : r.effort
      ? `effort: ${r.effort} (${r.effort_source === "session" ? "the session's" : "pinned"})`
      : "effort: none, the program's own";
  return [r.path, r.version ?? "version: no answer", model, effort].join(" · ");
}

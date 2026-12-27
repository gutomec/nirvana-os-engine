// fake-dispatch.ts — a stand-in for scripts/dispatch.ts, shared by the
// multi-target tests (adapters and CLI). It records argv, the Nirvana env keys,
// cwd and the brief it received into the outputs root, appends one
// agent_executed cost event exactly where the legacy paths write it, leaves the
// worker's account in _STATUS.json as a delivery does, and exits with the
// configured code. Zero LLM, zero network.
//
// The cost event lands where the real dispatch puts it: HARNESS_LOGS_DIR when
// the parent set it, else the harness log of the scaffold the dispatch creates
// (`<cwd>/outputs/<project>/.nirvana/logs/harness`), never the parent's own
// `.nirvana/logs/harness`. A parent that reads the latter without pinning the
// former sees no cost, which is the drift the first real smoke run exposed.
//
// Knobs, read from the environment of the spawned process:
//   FAKE_DISPATCH_SPAWN_LOG        append the outputs root on every spawn
//   FAKE_DISPATCH_SLEEP_MS         wait before finishing
//   NIRVANA_TEST_PART_ORDER        a folder: parts started by the same parent end
//                                  in the reverse of the order they started, so a
//                                  test that expects the order of parts run side by
//                                  side fails (scripts/check-parallel-order.ts). Not
//                                  a FAKE_ key, which the tests strip from the
//                                  environment they hand down.
//   FAKE_DISPATCH_COST_USD         cost_usd of the audit event (0 = no event)
//   FAKE_DISPATCH_EXIT_CODE        exit code for every node (default 0)
//   FAKE_DISPATCH_EXIT_CODE_FOR    "<nodeId>=<code>[,...]" exit code per node
//   FAKE_DISPATCH_QUOTA_RESET_AT   with exit 75, the reset time the node's
//                                  _STATUS.json names, as a spent quota leaves it
//   FAKE_DISPATCH_KILL_PARENT_FOR  "<nodeId>": SIGKILL the parent process, then
//                                  carry on to the end, simulating the engine
//                                  crashing while that node is running
//   FAKE_DISPATCH_SCORECARD        act as a Gauntlet evaluator: read the
//                                  evaluation-request.json the adapter wrote
//                                  beside the outputs root (the outputs root is
//                                  `<evaluationDir>/outputs/`) and write
//                                  scorecard.json at the request's scorecardPath as
//                                  pass | revise | missing | invalid-json |
//                                  foreign-dimension | implicit-pass
//   FAKE_DISPATCH_SCORECARD_FOR    "<revision>=<mode>[,...]" mode per candidate
//                                  revision number, over FAKE_DISPATCH_SCORECARD
//
// The node id comes from --business / --squad, or from the outputs root for
// agent-x and judge-x nodes (<workspace>/<kind>/<nodeId>/outputs). The cost
// event names the executor the way the real dispatch does: `squad_slug`,
// `business_slug`, or `employee` "agent-x" / "judge-x" (`--judge-x`). Like
// runAgentX, an agent-x cost event copies NIRVANA_MULTI_TARGET_NODE_ID as
// `node_id` when the parent set it.
//
// Started as a job (NIRVANA_JOB_ID set, as a plan's part is), it records its
// end in the job store the way the real dispatch does (adoptJob).
import * as fs from "node:fs";
import * as path from "node:path";

const JOB_LAUNCH = path.join(import.meta.dir, "..", "..", "lib", "job-launch.ts");

export const FAKE_DISPATCH_SOURCE = String.raw`
import * as fs from "node:fs";
import * as path from "node:path";
import { adoptJob } from ${JSON.stringify(JOB_LAUNCH)};
const argv = Bun.argv.slice(2);
const VALUE_FLAGS = new Set(["--brief-file", "--project", "--outputs-root", "--runtime", "--max-budget", "--business", "--squad", "--run-id", "--part-of"]);
const value = (name) => {
  const index = argv.findIndex((item) => item === name || item.startsWith(name + "="));
  if (index < 0) return undefined;
  return argv[index].includes("=") ? argv[index].slice(name.length + 1) : argv[index + 1];
};
const positional = argv.filter((item, index) => !item.startsWith("--") && !(index > 0 && VALUE_FLAGS.has(argv[index - 1])));
const outputsRoot = value("--outputs-root");
const nodeId = value("--business") ?? value("--squad") ?? path.basename(path.dirname(outputsRoot));
adoptJob(["dispatch", ...argv], () => outputsRoot);
const brief = fs.readFileSync(value("--brief-file"), "utf8");
fs.mkdirSync(outputsRoot, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(NIRVANA_|HARNESS_|FAKE_)/.test(key)));
fs.writeFileSync(path.join(outputsRoot, "dispatch-capture.json"), JSON.stringify({ argv, positional, env, cwd: process.cwd(), brief }));
if (process.env.FAKE_DISPATCH_SPAWN_LOG) fs.appendFileSync(process.env.FAKE_DISPATCH_SPAWN_LOG, outputsRoot + "\n");
// The plan's process dies under a running part; the part, a job of its own, goes on to its end.
if (process.env.FAKE_DISPATCH_KILL_PARENT_FOR === nodeId) process.kill(process.ppid, "SIGKILL");
// In the order check, each part takes the next number of its parent's parts, and the earlier it started the
// longer it waits: parts started together end the other way round.
let reversed = 0;
if (process.env.NIRVANA_TEST_PART_ORDER) {
  const folder = process.env.NIRVANA_TEST_PART_ORDER;
  fs.mkdirSync(folder, { recursive: true });
  let index = 0;
  for (;; index++) {
    try { fs.closeSync(fs.openSync(path.join(folder, process.ppid + "-" + index), "wx")); break; } catch { /* taken: the next */ }
  }
  reversed = Math.max(0, 4 - index) * 300;
}
const sleepMs = Number(process.env.FAKE_DISPATCH_SLEEP_MS ?? 0) + reversed;
if (sleepMs > 0) await Bun.sleep(sleepMs);
const cost = Number(process.env.FAKE_DISPATCH_COST_USD ?? 0);
if (cost > 0) {
  const multiTargetNodeId = process.env.NIRVANA_MULTI_TARGET_NODE_ID;
  const target = value("--business") ? { business_slug: value("--business"), employee: "intake" }
    : value("--squad") ? { squad_slug: value("--squad"), employee: "squad:" + value("--squad") }
    : multiTargetNodeId ? { employee: argv.includes("--judge-x") ? "judge-x" : "agent-x", node_id: multiTargetNodeId }
      : { employee: argv.includes("--judge-x") ? "judge-x" : "agent-x" };
  const project = value("--project");
  const logsDir = process.env.HARNESS_LOGS_DIR ?? path.join(process.cwd(), "outputs", project, ".nirvana", "logs", "harness");
  const day = path.join(logsDir, new Date().toISOString().slice(0, 10));
  fs.mkdirSync(day, { recursive: true });
  fs.appendFileSync(path.join(day, "audit.jsonl"), JSON.stringify({ ts: new Date().toISOString(), event: "agent_executed",
    trace_id: project, project_id: project, ...target, cost_usd: cost }) + "\n");
}
const requestFile = path.join(path.dirname(outputsRoot), "evaluation-request.json");
if ((process.env.FAKE_DISPATCH_SCORECARD || process.env.FAKE_DISPATCH_SCORECARD_FOR) && fs.existsSync(requestFile)) {
  const request = JSON.parse(fs.readFileSync(requestFile, "utf8"));
  const perRevision = (process.env.FAKE_DISPATCH_SCORECARD_FOR ?? "").split(",").map((item) => item.split("=")).find(([revision]) => Number(revision) === request.revision);
  const mode = perRevision?.[1] ?? process.env.FAKE_DISPATCH_SCORECARD ?? "pass";
  const dimension = (requirement, passed) => ({ id: requirement.id, score: passed ? 1 : 0.5, confidence: 1, blocking: requirement.blocking, passed,
    evidenceRefs: ["fake:" + request.revisionId + ":" + requirement.id] });
  const scorecard = mode === "pass"
    ? { verdict: "pass", dimensions: request.requirements.map((requirement) => dimension(requirement, true)), revisionRequests: [], regressions: [] }
    : mode === "revise"
      ? { verdict: "revise", dimensions: request.requirements.map((requirement) => dimension(requirement, false)),
        revisionRequests: request.requirements.map((requirement) => ({ requirementId: requirement.id, evidenceRefs: ["fake:" + request.revisionId + ":" + requirement.id] })), regressions: [] }
      : mode === "foreign-dimension"
        ? { verdict: "revise", dimensions: [dimension({ id: "not-in-contract", blocking: true }, false)], revisionRequests: [], regressions: [] }
        : mode === "implicit-pass"
          ? { verdict: "pass", dimensions: request.requirements.map((requirement) => ({ ...dimension(requirement, true), score: 0.2 })), revisionRequests: [], regressions: [] }
          : null;
  if (mode === "invalid-json") fs.writeFileSync(request.scorecardPath, "{ not json", "utf8");
  else if (scorecard) fs.writeFileSync(request.scorecardPath, JSON.stringify(scorecard, null, 2), "utf8");
}
const perNode = (process.env.FAKE_DISPATCH_EXIT_CODE_FOR ?? "").split(",").map((item) => item.split("=")).find(([id]) => id === nodeId);
const code = Number(perNode?.[1] ?? process.env.FAKE_DISPATCH_EXIT_CODE ?? 0);
if (code === 75 && process.env.FAKE_DISPATCH_QUOTA_RESET_AT) {
  fs.writeFileSync(path.join(outputsRoot, "_STATUS.json"), JSON.stringify({ state: "quota_wait", exit_code: 75, quota_reset_at: process.env.FAKE_DISPATCH_QUOTA_RESET_AT, quota_step: "worker" }));
} else if (code === 0) {
  fs.writeFileSync(path.join(outputsRoot, "_STATUS.json"), JSON.stringify({ state: "delivered", gate: "pass", exit_code: 0, summary: "# Summary\n\n" + nodeId }));
}
if (code !== 0) console.error("fake dispatch stopped with exit " + code);
process.exit(code);
`;

/** Writes the fake to `<dir>/fake-dispatch.ts` and returns its path. */
export function writeFakeDispatch(dir: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "fake-dispatch.ts");
  fs.writeFileSync(file, FAKE_DISPATCH_SOURCE, "utf8");
  return file;
}

// test-preload.ts — no test writes into the owner's real audit.
//
// Measured 2026-09-04: the machine's global audit held 134 events for the day
// and NOT ONE was a real dispatch — `p-handoff`, `p-broken-ledger`, webhook
// deliveries with `subject: run_1`, sixteen gate_passed paired with sixteen
// gate_failed. All of it fixture data from `bun test`, and all of it counted by
// `nrv doctor` as activity and mined by `nrv baseline` as signal.
//
// The cause is ordinary: a test that does not pin `HARNESS_LOGS_DIR` gets the
// resolver's fallback, which is the user's home. One line here removes the
// whole class, and a test that wants its own root still sets it and wins.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll } from "bun:test";

// Every temporary folder of a run goes under one of the run's own, removed when
// the run ends. Measured 2026-12-24: 4,277 nrv-* folders in the system's
// temporary folder, one nrv-test-logs per run (made below) and the rest the
// fixtures of tests that never removed theirs. os.tmpdir() reads the variable at
// each call, so every folder a test makes lands here, and so do those of the
// programs it starts with this environment. A run stopped before its end leaves
// its folder: the next run removes it once the run that made it is gone.
const RUN_PREFIX = "nrv-test-run-";
const RUN_OWNER = "run.pid";
for (const name of fs.readdirSync(os.tmpdir()).filter((item) => item.startsWith(RUN_PREFIX))) {
  try {
    const owner = Number.parseInt(fs.readFileSync(path.join(os.tmpdir(), name, RUN_OWNER), "utf8"), 10);
    let alive = false;
    try { process.kill(owner, 0); alive = true; } catch (error) { alive = (error as NodeJS.ErrnoException).code === "EPERM"; }
    if (!alive) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
  } catch { /* one being made, or that cannot be read now: the next run sees it */ }
}
const RUN_TMP = fs.mkdtempSync(path.join(os.tmpdir(), RUN_PREFIX));
fs.writeFileSync(path.join(RUN_TMP, RUN_OWNER), String(process.pid));
for (const key of ["TMPDIR", "TEMP", "TMP"]) process.env[key] = RUN_TMP;
// A hook of the preload runs once, after the last test file. On Windows a file still open in the folder (a
// store or a child process not yet closed) refuses the removal: the folder then stays, and the next run removes it
// once this one is gone, as it does for a run stopped before its end.
afterAll(() => {
  try { fs.rmSync(RUN_TMP, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* left to the next run */ }
});

if (!process.env.HARNESS_LOGS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nrv-test-logs-"));
  process.env.HARNESS_LOGS_DIR = dir;
}
// Same for the signing key: a test run must not create or read the install's.
// The floor a deleted HARNESS_LOGS_DIR falls to. A test that unsets the
// override is testing a real branch; it should not thereby gain a path to the
// owner's audit.
process.env.NIRVANA_TEST_LOGS_HOME = process.env.HARNESS_LOGS_DIR;

// And the SQLite mirror of the same audit. Every event is written to the JSONL
// above AND to state.db, which resolves on its own (NIRVANA_STATE_DB, else the
// project's, else the global one in the user's home), so pinning only the logs
// left each event a test emitted landing in the user's real state.db.
if (!process.env.NIRVANA_STATE_DB) {
  process.env.NIRVANA_STATE_DB = path.join(process.env.HARNESS_LOGS_DIR!, "state.db");
}

// And the run ledger, whose run-signals live beside it. A test that opens its
// ledger at a temp path still gets its signals from this resolution, not from
// the handle, so every terminal run it marked landed in the user's
// ~/.nirvana/run-signals: run_a.json, run_glance.json and a pile of
// `"trace_id":"t"` withheld runs, all fixtures.
if (!process.env.NIRVANA_RUN_LEDGER_DB) {
  process.env.NIRVANA_RUN_LEDGER_DB = path.join(process.env.HARNESS_LOGS_DIR!, "run-ledger.sqlite");
}

// And the squads' state (verify.json, activated.json). It is a variable and not
// a floor because the paths.js a test loads is the INSTALLED one when the engine
// is installed (bun-helpers.ts), and only the environment reaches both copies:
// a gate run on a fixture squad named my-squad kept rewriting the owner's
// ~/.nirvana/squads-state/my-squad/verify.json.
if (!process.env.NIRVANA_STATE_DIR) {
  process.env.NIRVANA_STATE_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "squads-state");
}

// And the seats' lessons (seat-lessons.ts): a fixture revision must not propose
// or accept lessons in the owner's ~/.nirvana/state/seat-lessons.
if (!process.env.NIRVANA_SEAT_LESSONS_DIR) {
  process.env.NIRVANA_SEAT_LESSONS_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "seat-lessons");
}

// And the library's gap log (clone-gaps.ts): a fixture seat that writes its
// own card must not land in the owner's ~/.nirvana/state/clone-gaps.jsonl.
if (!process.env.NIRVANA_CLONE_GAPS) {
  process.env.NIRVANA_CLONE_GAPS = path.join(process.env.HARNESS_LOGS_DIR!, "clone-gaps.jsonl");
}

// The LLM judge runs by default on report deliverables, through whatever
// runtime is on PATH. On a machine that has a real one installed, every test
// that reaches the gate would call it (and spend) where CI, with none installed,
// runs the heuristics. A test that exercises the judge sets its own value.
if (process.env.NIRVANA_JUDGE_ENABLED === undefined) process.env.NIRVANA_JUDGE_ENABLED = "false";

// The HTML layout check starts a real browser; a test that gates an HTML file
// is not about layout. A test that exercises the check sets its own value.
if (process.env.NIRVANA_HTML_LAYOUT === undefined) process.env.NIRVANA_HTML_LAYOUT = "0";

// The performance profile the installer recorded in the user's global config
// moves effort, the context ceiling and the review policy at once; under test
// the engine defaults hold. A test that exercises a profile sets its own.
if (process.env.NIRVANA_PROFILE === undefined) process.env.NIRVANA_PROFILE = "none";

// Host detection walks the process tree when no session marker is set, and a
// test is a descendant of whatever CLI started the suite. A test that exercises
// the walk injects its own process lookup.
if (process.env.NRV_HOST_ANCESTRY === undefined) process.env.NRV_HOST_ANCESTRY = "0";

// The environment changes by keys, never as a whole: `process.env = {...}`
// leaves every later test file of the run with a plain object, on which setting
// TZ no longer moves the time zone (helpers/env.ts has the measurement and
// restoreEnv). A replacement now throws in the test that writes it.
Object.defineProperty(process, "env", { value: process.env, writable: false, configurable: false, enumerable: true });

// And the Orca terminal the suite may run in. Its markers (TERM_PROGRAM=Orca,
// ORCA_WORKTREE_ID, ORCA_TERMINAL_HANDLE, the pane keys) make the engine an
// Orca host, so a test that inherits them projected its fixture runs onto the
// developer's real workspace card and failed where CI, outside Orca, passed.
// A test that exercises Orca sets its own markers.
if (process.env.TERM_PROGRAM === "Orca") delete process.env.TERM_PROGRAM;
for (const key of Object.keys(process.env)) {
  if (key.startsWith("ORCA_")) delete process.env[key];
}

// And the effort of the session the suite runs in (0.19.36): a worker on the
// caller's runtime takes it, so a suite started from Claude Code at xhigh, or
// from a Codex thread, put `--effort xhigh` in argv a test expected without it.
// A test of that inheritance sets its own.
delete process.env.CLAUDE_EFFORT;
delete process.env.CODEX_THREAD_ID;

if (!process.env.NIRVANA_AUDIT_KEY) {
  process.env.NIRVANA_AUDIT_KEY = path.join(process.env.HARNESS_LOGS_DIR!, "audit-key");
}

// The keys the owner keeps (`nrv keys`): a test neither reads nor writes them.
if (!process.env.NIRVANA_KEYS_FILE) {
  process.env.NIRVANA_KEYS_FILE = path.join(process.env.HARNESS_LOGS_DIR!, "keys.json");
}

// TypeSafe's Jev is on wherever the owner has a TYPESAFE_API_KEY in the shell,
// and every dispatch test would then send
// its request text to TypeSafe and pay for it. Off for the suite, and the
// endpoint points at a closed local port so a call that slips through fails
// here instead of leaving the machine. A test that exercises the Jev sets both.
if (process.env.NIRVANA_ROUTING_JEV === undefined) process.env.NIRVANA_ROUTING_JEV = "off";
if (process.env.TYPESAFE_ENDPOINT === undefined) process.env.TYPESAFE_ENDPOINT = "http://127.0.0.1:9/v1/systemone";

// And the decision models: the owner's machine may hold real API keys, and no
// test may spend them. A test that exercises a provider passes it explicitly
// with a fake fetch.
if (!process.env.NIRVANA_DECISION_PROVIDER) process.env.NIRVANA_DECISION_PROVIDER = "off";

// A dispatch or a revision a test runs to its end would otherwise put a
// desktop notification on the developer's screen. A test that exercises the
// notice builds its command and never spawns it. The dispatches a test spawns
// with the NIRVANA_ variables stripped are covered by NODE_ENV=test, which
// `bun test` sets and finish-notice.ts reads.
if (process.env.NIRVANA_NOTIFY_ON_FINISH === undefined) process.env.NIRVANA_NOTIFY_ON_FINISH = "off";

// And Orca's bots. `nrv dispatch`, `nrv init`, `nrv doctor` and `nrv setup`
// prepare every bot under ~/.orca/bots on their own, so a test that runs any of
// them wrote the engine's note into the owner's real bots. A test that
// exercises the bots names its own home or sets its own value.
if (process.env.NIRVANA_ORCA_BOTS_DIR === undefined) {
  process.env.NIRVANA_ORCA_BOTS_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "orca-bots");
}
// A host's files for the engine (a model gateway, the models it keeps per
// runtime): a test reads its own, never a host app running on this machine.
if (process.env.NIRVANA_HOST_DIR === undefined) {
  process.env.NIRVANA_HOST_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "host");
}

// And Hermes Agent's profiles: `nrv team sync --host hermes` writes a profile's
// SOUL.md and `profile.yaml`, and with --create runs `hermes profile create`.
if (process.env.NIRVANA_HERMES_HOME === undefined) {
  process.env.NIRVANA_HERMES_HOME = path.join(process.env.HARNESS_LOGS_DIR!, "hermes");
}
// And the engine's record of the Hermes profiles it repaired.
if (process.env.NIRVANA_HERMES_STATE === undefined) {
  process.env.NIRVANA_HERMES_STATE = path.join(process.env.HARNESS_LOGS_DIR!, "hermes-clean-profiles.json");
}
// The same for OpenMausBot's bots under ~/.openmausbot.
if (process.env.NIRVANA_OPENMAUSBOT_DIR === undefined) {
  process.env.NIRVANA_OPENMAUSBOT_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "openmausbot");
}
// And OpenBot's agents under ~/OpenBot, with the engine's record of them and
// the app's database it reads names from.
if (process.env.NIRVANA_OPENBOT_DIR === undefined) {
  process.env.NIRVANA_OPENBOT_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "openbot");
}
if (process.env.NIRVANA_OPENBOT_STATE === undefined) {
  process.env.NIRVANA_OPENBOT_STATE = path.join(process.env.HARNESS_LOGS_DIR!, "openbot-state.json");
}
if (process.env.NIRVANA_OPENBOT_DB === undefined) {
  process.env.NIRVANA_OPENBOT_DB = path.join(process.env.HARNESS_LOGS_DIR!, "openbot.db");
}
if (process.env.NIRVANA_OPENBOT_AUTOMATION_DIR === undefined) {
  process.env.NIRVANA_OPENBOT_AUTOMATION_DIR = path.join(process.env.HARNESS_LOGS_DIR!, "openbot-automation");
}
// And the job store every `nrv dispatch` records itself in (job-store.ts).
if (process.env.NIRVANA_JOB_DB === undefined) {
  process.env.NIRVANA_JOB_DB = path.join(process.env.HARNESS_LOGS_DIR!, "jobs.sqlite");
}

// The skill catalog (0.19.23): a test reads its own, never the person's Atlas catalog or Nirvana's store.
if (process.env.NVA_HOME === undefined) {
  process.env.NVA_HOME = path.join(process.env.HARNESS_LOGS_DIR!, "atlas");
}
if (process.env.NIRVANA_SKILLS_CATALOG === undefined) {
  process.env.NIRVANA_SKILLS_CATALOG = path.join(process.env.HARNESS_LOGS_DIR!, "skills-catalog");
}

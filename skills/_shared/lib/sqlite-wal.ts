// Opening a SQLite file that several processes open at the same moment: two parts of a plan, a dispatch under the
// cockpit's server. Every shared store of the engine opens through here, so none of them dies of
// "database is locked" for having arrived second.
import type { Database } from "bun:sqlite";

/** How long an opener waits for whoever is converting the file to WAL. */
const WAL_CONVERSION_TIMEOUT_MS = 5000;

function journalMode(db: Database): string {
  return String((db.query("PRAGMA journal_mode").get() as { journal_mode?: string } | null)?.journal_mode ?? "").toLowerCase();
}

/**
 * Waits for others (`busy_timeout`) and writes ahead (WAL).
 *
 * `busy_timeout` goes FIRST, and it is not a style choice: a connection with no busy handler yet gets SQLITE_BUSY
 * the instant a second process is writing. Measured on macOS with the journal of the runs before this: 18 of 20
 * concurrent open pairs died with "database is locked"; after, 0 of 200.
 *
 * `journal_mode = WAL` is not an ordinary write: it takes an EXCLUSIVE lock and, when it cannot get one, returns
 * SQLITE_BUSY WITHOUT consulting the busy handler, so `busy_timeout` does not cover this one statement, and only
 * this one. The mode is a property of the FILE and survives every close, so exactly one opener ever has to
 * convert; the rest only have to wait for it. Retry until the mode reads `wal`, whoever set it.
 *
 * `:memory:` answers `memory` and stays there: an in-memory database has no file to write a WAL beside, and no
 * second process to race. That is a settled mode, not a conversion still pending.
 */
export function shareDatabase(db: Database): void {
  db.exec("PRAGMA busy_timeout = 5000");
  const settled = () => ["wal", "memory"].includes(journalMode(db));
  const deadline = Date.now() + WAL_CONVERSION_TIMEOUT_MS;
  let lastError: unknown = null;
  for (;;) {
    if (settled()) return;
    try { db.exec("PRAGMA journal_mode = WAL"); } catch (error) { lastError = error; }
    if (settled()) return;
    if (Date.now() >= deadline) break;
    Bun.sleepSync(15);
  }
  throw lastError ?? new Error("the journal never switched to WAL");
}

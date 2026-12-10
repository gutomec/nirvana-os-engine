// zip-oracle.ts — read a zip in a test with a program that is not the engine's.
//
// A zip the engine's own reader accepts proves nothing about the engine's
// writer, so the tests ask `unzip`. The windows-latest image 20261207 comes
// without `unzip` on PATH, and every test that called it failed there reading
// the output of a program that never started. Windows carries bsdtar as
// System32\tar.exe: it reads zip, and checks each entry's CRC when it extracts
// (listing alone does not). It answers where `unzip` is missing. Two things
// differ and are handled here: its list ends lines with CRLF, and it extracts
// only into a folder that exists.
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const HAS_UNZIP = !spawnSync("unzip", ["-v"], { encoding: "utf8" }).error;
const SYSTEM_TAR = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");

function run(unzipArgs: string[], tarArgs: string[]): SpawnSyncReturns<string> {
  if (!HAS_UNZIP && process.platform !== "win32") throw new Error("unzip is not on PATH, and the zip tests read a zip with it");
  const r = HAS_UNZIP ? spawnSync("unzip", unzipArgs, { encoding: "utf8" }) : spawnSync(SYSTEM_TAR, tarArgs, { encoding: "utf8" });
  if (r.error) throw new Error(`no program read the zip: ${r.error.message}`);
  return r;
}

function ok(r: SpawnSyncReturns<string>, what: string): SpawnSyncReturns<string> {
  if (r.status !== 0) throw new Error(`${what} failed (${r.status}): ${r.stderr}`);
  return r;
}

/** The names of the entries, in the order they were stored. */
export function zipNames(zip: string): string[] {
  return ok(run(["-Z1", zip], ["-tf", zip]), "listing the zip").stdout.split(/\r?\n/).filter(Boolean);
}

/** The text of one entry, or of every entry one after the other. */
export function zipBody(zip: string, entry?: string): string {
  const which = entry ? [entry] : [];
  return ok(run(["-p", zip, ...which], ["-xOf", zip, ...which]), "reading the zip").stdout;
}

/** Whether every entry reads back with the CRC the zip states. */
export function zipIsSound(zip: string): boolean {
  return run(["-t", zip], ["-xOf", zip]).status === 0;
}

/** Extract every entry into `dest`, made when missing. */
export function zipExtract(zip: string, dest: string): void {
  if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
  ok(run(["-o", "-q", zip, "-d", dest], ["-xf", zip, "-C", dest]), "extracting the zip");
}

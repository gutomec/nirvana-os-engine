// archive.ts — the whole delivery of a run, as one zip.
//
// The API could hand a client one file at a time and nothing else: `/artifacts`
// listed the paths, `/artifacts/{path}` returned one of them, and a run where
// four businesses and nine squads each delivered meant thirteen round trips the
// caller had to orchestrate from a listing it had to walk itself. `/result`
// helped only in the single-artifact case; the moment a run produced two files
// it degraded into the same listing. So the complete work of a run — the thing
// the client actually bought — had no representation in this API at all.
//
// Three properties this module exists to keep, none of them optional:
//
//   · It ships the WORK, never the instrumentation. Same `run-plumbing.ts` the
//     listing, the renderer, the verifier and `nrv export` read. A private
//     exclusion list is how the employee prompt, the mind-clone library and the
//     firm's permanent memory reached a client the last time.
//   · Text is REDACTED on the way in, exactly as `/artifacts/{path}` redacts it.
//     A zip that skipped that step would be a hole punched straight through the
//     secret-redaction work, and a bigger one, because it is a bundle the client
//     keeps rather than a response they read.
//   · It writes the zip ITSELF. `nrv export` shells out to `python3` (or `tar`),
//     which is fine for a developer machine and wrong for a server: a customer
//     VPS need not have either, and a download route that 500s because an
//     interpreter is missing is worse than no route. `node:zlib` is already
//     there — Bun ships it — so the format is written by hand (in
//     `_shared/lib/zip.ts`, which blueprints share): no dependency, no
//     subprocess, no temp file.
import * as fs from "node:fs";
import * as path from "node:path";
import { writeZip, type ZipEntry } from "../../../_shared/lib/zip.ts";
import { listArtifacts } from "./artifacts.ts";
import { redactForClient } from "./runs.ts";

export { writeZip, type ZipEntry };

/** Text goes out masked; binaries go out as they are. Same rule as `/artifacts/{path}`. */
const TEXTUAL = /\.(md|markdown|txt|json|ya?ml|html?|css|ts|js|jsx|tsx|py|rb|sh|csv|tsv|xml|svg|toml|ini|sql|log)$/i;

export interface ArchiveResult {
  zip: Uint8Array;
  files: { path: string; bytes: number }[];
  redactions: number;
}

/**
 * The complete delivery of one run, organized the way the org chart produced
 * it: a multi-business run keeps `businesses/<slug>/deliverables/…`, a squad
 * keeps its own folder, and everything sits under a single top directory named
 * for the run so extracting it never sprays files into the client's cwd.
 *
 * `MANIFEST.json` rides along, generated here rather than read off disk. It
 * answers the question a bundle of loose files cannot — what this is, which run
 * produced it, whether the gate passed — and it is the reason the archive of a
 * run that delivered nothing is still a valid zip with an honest explanation
 * inside, instead of a 404 for work that really did finish.
 */
export function buildRunArchive(opts: {
  outputsRoot: string;
  sessionDir: string;
  rootName: string;
  manifest: Record<string, unknown>;
  includeAudit?: boolean;
}): ArchiveResult {
  const entries: ZipEntry[] = [];
  const files: { path: string; bytes: number }[] = [];
  let redactions = 0;

  const add = (rel: string, abs: string) => {
    let raw: Buffer;
    let mtime: Date | undefined;
    try { raw = fs.readFileSync(abs); mtime = fs.statSync(abs).mtime; } catch { return; }
    let data: Uint8Array = raw;
    if (TEXTUAL.test(abs)) {
      const r = redactForClient(raw.toString("utf8"), opts.sessionDir);
      redactions += r.redactions;
      data = Buffer.from(r.text ?? "", "utf8");
    }
    entries.push({ name: `${opts.rootName}/${rel}`, data, mtime });
    files.push({ path: rel, bytes: data.length });
  };

  for (const a of listArtifacts(opts.outputsRoot)) {
    // listArtifacts already refuses plumbing and never leaves the root; the
    // join here is the same relative path it just handed back.
    add(a.path, path.join(opts.outputsRoot, ...a.path.split("/")));
  }

  // The audit trail is a deliberate ask, exactly as it is in `nrv export`: it
  // is the proof of what ran, and it is never in the bundle by default.
  if (opts.includeAudit) {
    for (const name of ["audit.jsonl", "HANDOFF.json"]) {
      const abs = path.join(opts.outputsRoot, name);
      if (fs.existsSync(abs)) add(`_audit/${name}`, abs);
    }
  }

  const manifest = { ...opts.manifest, files, redactions };
  entries.unshift({
    name: `${opts.rootName}/MANIFEST.json`,
    data: Buffer.from(JSON.stringify(manifest, null, 2) + "\n", "utf8"),
  });

  return { zip: writeZip(entries), files, redactions };
}

#!/usr/bin/env bun
// release-notes.ts — the notes of one engine release, from the two changelogs.
//
//   bun scripts/release-notes.ts v0.19.20 > dist/release-notes.md
//
// Prints the English section of the version (CHANGELOG.md), a `---` line, then
// the Portuguese one (CHANGELOG.pt-BR.md). The release workflow puts it in the
// release's body, where `nrv update --check --json` reads what is new. A
// version missing from a changelog leaves that part out; none at all prints
// nothing, and the release goes out without notes rather than not at all.
// A GitHub handle (@name) is put in code, so the release notifies nobody.
import * as fs from "node:fs";
import * as path from "node:path";
import { changelogSection, releaseNotes } from "../skills/nirvana/scripts/engine-release.ts";

const ROOT = path.join(import.meta.dir, "..");
const version = (process.argv[2] ?? "").trim();
if (!version) {
  console.error("usage: bun scripts/release-notes.ts <version or tag>");
  process.exit(2);
}
const read = (file: string) => { try { return fs.readFileSync(path.join(ROOT, file), "utf8"); } catch { return ""; } };
const notes = releaseNotes(changelogSection(read("CHANGELOG.md"), version), changelogSection(read("CHANGELOG.pt-BR.md"), version));
// A handle written in a release body notifies that person on every release; in code it is only text.
const quiet = notes.replace(/(^|[\s(])@([A-Za-z0-9][A-Za-z0-9-]{0,38})\b/g, "$1`@$2`");
if (quiet) process.stdout.write(quiet + "\n");

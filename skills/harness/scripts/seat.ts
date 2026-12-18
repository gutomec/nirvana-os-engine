#!/usr/bin/env bun
// seat.ts — `nrv seat`: the worker says which member of its business or squad it works as now.
//
//   nrv seat plan <slug> [<slug>...]   the members it expects to play for this request, in order
//   nrv seat <slug>                    it now works as this member; the one before is finished
//   nrv seat done                      it works as no member any more
//
//   --now "<sentence>"                 what this member does now (with a slug)
//   --did "<sentence>"                 what the member before did (with a slug, or done)
//
// Whoever follows the run reads it in `_EVENTS.jsonl`, and the tool hook signs
// each activity with the member (run-seat.ts holds the logic). A slug outside
// the run's roster (`_TEAM.json`) exits 2 and names the known ones. Outside a
// run nothing is recorded and it exits 0: a worker started some other way
// never breaks on it.
import { EXIT } from "../../_shared/lib/bun-helpers.ts";
import { RUN_WORKSPACE_ENV } from "../../_shared/lib/run-workspace.ts";
import { endSeat, isRunFolder, planTeam, startSeat, type SeatRefusal, type SeatWords } from "../../_shared/lib/run-seat.ts";

const USAGE = [
  "usage: nrv seat plan <slug> [<slug>...]   the members you expect to play for this request, in order",
  "       nrv seat <slug>                    you now work as this member",
  "       nrv seat done                      you work as no member any more",
  "",
  '  --now "<sentence>"   what this member does now (with a slug)',
  '  --did "<sentence>"   what the member before did: the result, not the tool (with a slug, or done)',
  "",
  "A slug is a seat of the business or an agent of the squad, as the run's _TEAM.json lists it.",
].join("\n");
/** A slug the run does not know. */
const UNKNOWN_EXIT = 2;

// Plain text on stderr, as ask-person writes it: a worker reads these lines.
const note = (line: string) => process.stderr.write(`${line}\n`);

const args: string[] = [];
const words: SeatWords = {};
let misused = false;
const given = process.argv.slice(2).filter((a) => a.trim());
if (given.includes("--help") || given.includes("-h")) { console.log(USAGE); process.exit(EXIT.OK); }
for (let i = 0; i < given.length; i++) {
  const flag = /^--(now|did)(?:=([\s\S]*))?$/.exec(given[i]!);
  if (!flag) { args.push(given[i]!); continue; }
  const text = (flag[2] ?? given[++i] ?? "").replace(/\s+/g, " ").trim();
  if (text) words[flag[1] as keyof SeatWords] = text;
  else misused = true;
}
const plan = args[0] === "plan";
if (misused || !args.length || (plan && args.length < 2) || (!plan && args.length > 1)) { note(USAGE); process.exit(EXIT.INVALID_ARGS); }

const runFolder = process.env[RUN_WORKSPACE_ENV] ?? "";
if (!isRunFolder(runFolder)) {
  console.log("nrv seat: not inside a run, nothing was recorded.");
  process.exit(EXIT.OK);
}

function refused(r: SeatRefusal): never {
  const named = r.unknown.map((s) => `"${s}"`).join(", ");
  note(r.known
    ? `nrv seat: unknown member ${named}; known: ${r.known.length ? r.known.join(", ") : "none"}`
    : `nrv seat: ${named} is not a slug (lowercase letters, digits, '.', '_' and '-', starting with a letter or digit)`);
  process.exit(UNKNOWN_EXIT);
}

if (plan) {
  const r = planTeam(runFolder, args.slice(1), process.env.NIRVANA_HOST_RUNTIME || "worker");
  if (!r.ok) refused(r);
  console.log(`Planned: ${r.members.map((m) => m.id).join(", ")}.`);
} else if (args[0] === "done") {
  const ended = endSeat(runFolder, new Date(), words);
  console.log(ended ? `Done as ${ended.id}.` : "No member was at work.");
} else {
  const r = startSeat(runFolder, args[0]!, new Date(), words);
  if (!r.ok) refused(r);
  console.log(r.changed ? `Working as ${r.member.id} (${r.member.name}).` : `Already working as ${r.member.id}.`);
}
process.exit(EXIT.OK);

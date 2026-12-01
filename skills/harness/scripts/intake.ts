#!/usr/bin/env bun
// intake.ts — `nrv intake`: the questions a squad or business declares for its
// user, so the orchestrator can ask them before it dispatches. Read-only.
//
//   nrv intake <business|squad>[:<capability>] [--kind squad|business] [--format=json]
//
// Exit 0 for every read, including a target that declares nothing; 4 on wrong
// arguments or a target that does not exist.
import * as fs from "node:fs";
import * as path from "node:path";
import { EXIT, parseArgs } from "../../_shared/lib/bun-helpers.ts";
import { resolveEntityDir } from "../../_shared/lib/entity-resource-map.ts";
import { parseSquadTarget } from "../lib/capability-resolver.ts";
import { businessIntake, renderIntake, squadIntake } from "../lib/intake.ts";

const USAGE = [
  "usage: nrv intake <business|squad>[:<capability>] [--kind squad|business] [--format=json]",
  "",
  "Prints the intake questions a target declares: each capability input with",
  "`ask` (squad.yaml) or each `intake:` entry (business.yaml), with its options",
  "and default. Ask the user only those the request does not already answer,",
  "then pass the answers to dispatch with --intake <name>=<value>.",
  "When a slug is both a squad and a business, --kind picks one (business by default).",
].join("\n");

const { positional, flags } = parseArgs();
const usageError = (line: string): never => { console.error(`intake: ${line}`); console.error(USAGE); process.exit(EXIT.INVALID_ARGS); };
if (flags.help || flags.h) { console.log(USAGE); process.exit(EXIT.OK); }

const [spec, extra] = positional;
if (!spec) usageError("name a squad or a business.");
if (extra) usageError(`unexpected argument: ${extra}`);
const kindFlag = typeof flags.kind === "string" ? flags.kind : null;
if (kindFlag && kindFlag !== "squad" && kindFlag !== "business") usageError(`--kind is squad or business (got '${kindFlag}')`);
const parsed = parseSquadTarget(spec);
if (!parsed) usageError(`expected <slug>[:<capability>], got '${spec}'`);
const { slug, capabilityId } = parsed!;

const cwd = process.cwd();
const squadDir = resolveEntityDir("squads", slug, cwd);
const bizDir = resolveEntityDir("businesses", slug, cwd);
const isSquad = fs.existsSync(path.join(squadDir, "squad.yaml"));
const isBusiness = fs.existsSync(path.join(bizDir, "business.yaml"));
const kind = kindFlag ?? (capabilityId ? "squad" : isBusiness ? "business" : isSquad ? "squad" : null);
if (!kind || (kind === "squad" ? !isSquad : !isBusiness)) usageError(`no ${kind ?? "squad or business"} named '${slug}'.`);
if (kind === "business" && capabilityId) usageError("a capability names a squad's, not a business's: drop it or pass --kind squad.");

const questions = kind === "squad" ? squadIntake(squadDir, capabilityId) : businessIntake(bizDir);
if (flags.format === "json" || flags.json) {
  console.log(JSON.stringify({ schema: "nirvana.intake/v1", kind, target: slug, capability: capabilityId ?? null, questions }, null, 2));
} else {
  console.log(renderIntake(kind as "squad" | "business", capabilityId ? `${slug}:${capabilityId}` : slug, questions));
}
process.exit(EXIT.OK);

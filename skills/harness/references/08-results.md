# Reading a result

Every field of `_STATUS.json` and what to say of it. `SKILL.md` has the exits
and the report.

Read `<outputs>/_STATUS.json` first (`state`, `gate`, `serious`,
`reservations`, `own_calls`, and `summary`, the worker's account, which the end
of the dispatch also prints), and `_QA-RESERVATIONS.md` when it exists. `gate` is `pass`, `not_assessed`, `fail`
or `skipped`. With `part_of`, the run is one part of a larger work: say that
part is ready, never that the work is done, and go on to the next one; the
report below is for after `nrv work judge`, whose `judged_with` marks each part.
`skipped` on any other delivered run means the user keeps `delivery.check` off:
no review, verification or judge ran, so say it was delivered without being
checked and never call it approved. `not_assessed` means the judge was asked and gave no verdict on
some file (its call failed, or its answer was not the schema) while the
heuristic rubrics passed it: the delivery goes out with reservations,
`not_assessed[]` names each file and why, and it is never reported as approved.
`judge_no_verdict[]` names the failed files the judge gave no verdict on: the
offline rules failed them without reading the brief, so tell the user the
judge did not look and that what they flag may be no defect.
Several verdicts on one delivery resolve to the most severe (fail >
not_assessed > pass). `own_calls[]` lists the choices the brief did not make,
each `{ text, file, line }`: the brief's decisions marked "(assumed)", and the
assumptions and premises sections of the delivered files (any language), plus
a JSON file's root `premises[]`. Show them to the user; one they want changed
goes back with `nrv revise` (§7), like any other change. `measures[]` is what
the worker measured in `_MEASURES.json`, checked by the engine, each with its
`factor` (truncated, never rounded up) and `gain_from` (`work`, or `reuse` for a
cache or something already prepared); report the factor as written and say
which gains came from reuse. `measures_invalid[]` names the entries it did not count. `_GATE-FINDINGS.md` holds each gate round's findings in full: read
it when the run was withheld or is still correcting, and tell the user what
the gate asked for. That is all you read: the engine already decided and ran the review,
the quality gate and the delivery. The summary is a report, not proof; the
proof is what the engine checked on disk (`verify-deliverable`, the gate) and
the audit. A notification you noticed and did not act on is the same failure
as a receipt you mistook for a result: the run is finished and nobody knows.

## After a revise

When no session can be continued it still runs, in a fresh session
seeded with the brief, the delivery and the gate findings, and says so. The
same goes, once, for a session that cannot go on (past what its runtime will
carry, or a resume that ended at once without writing a file); the fresh
session gets every file by path, type and size, never its content.

A revision that changed no deliverable did not apply the change: it exits 1,
nothing is judged or delivered, `_STATUS.json` says state "no_changes_applied"
with `changed_files` empty, and its account says so at its top, above the
earlier delivery's account. Tell the user the change was not applied, never
that it was done. Any other revision lists what it changed in `changed_files`.

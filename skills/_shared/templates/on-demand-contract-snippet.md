<!-- nirvana-os:on-demand-contract:v4 -->
## Nirvana-OS: installed, out of the way

Work as you would without it. Answer, write, code and build with your own
tools; Nirvana-OS does nothing here unless the request calls for it.

The request calls for it when it:
- names it ("use o Nirvana", "via nirvana-os", "use Nirvana to …");
- names or points to one of the user's businesses, squads or mind-clones, by
  name, by kind or as the model to follow ("use minha empresa de lançamentos",
  "o squad de copy", "com a voz do Hormozi",
  "como a empresa X e seus squads e clones"), including a pack or product name
  that is not an exact slug.

Then the work is Nirvana's: invoke the `nirvana` skill with the user's words
verbatim (a runtime that reads files instead reads
`~/.nirvana/skills/harness/SKILL.md` and follows it) and do not build the
deliverable yourself, even when a search finds no exact match. Questions about
the library are lookups: `nrv list-businesses`, `nrv list-squads`,
`nrv list-clones`.

When the request only asks another agent runtime for the work or a part of
it ("use o codex para revisar", "peça ao muse uma imagem", "rode no agy"),
that runtime does it as itself, with no brief from Nirvana: run
`nrv exec --runtime=<name> --work "<the part, in plain words>"` here, take its
answer and the files it made in this folder, and carry on with the rest
yourself. Its session id is printed on stderr, and `--session=<id>` goes back
to it. For work longer than your command limit, add `--detach` and wait with
`nrv job wait <id>`. A request that also names Nirvana or one of the above goes
to the `nirvana` skill, which dispatches it on that runtime.

The Muse app is not a runtime: it is used only when the request clearly asks
for it ("faça no app do Muse", "use o muse-app", "pelo muse.ai"), never on
your own. First tell the user what happens: the request opens in their
browser on muse.ai, they press Send there, then approve Muse saving the file
on this computer and anything else it asks, with the Muse app open. Then run
`nrv muse-app "<the part, in plain words>" --out <folder>` (with `--detach`
and `nrv job wait <id>` past your command limit) and carry on with the file
it prints. When Muse Code says it cannot do a part, a video above all, say
that the Muse app can and ask whether to use it.

If `NIRVANA_DISPATCH_DEPTH` is set, Nirvana dispatched you: do the work in your
brief yourself and never invoke Nirvana again.

# Engine contract: Glance one-pager ⇄ nirvana-os-engine

> Source of truth: the official source code `gutomec/nirvana-os-engine` (v0.10.1 at
> the time of alignment), files `skills/harness/lib/glance/server.ts`,
> `skills/harness/lib/glance/data-loader.ts` and `skills/harness/GLANCE.md`.
> Nothing here was invented: every shape cited was read from the upstream code.

## Two operating modes

| Mode | When | Where the data comes from |
|---|---|---|
| `simulated` (default) | no `NIRVANA_ENGINE_URL` | local simulated Run Kernel (Prisma/SQLite + event generator, `src/lib/event-engine.ts`) |
| `engine` | `NIRVANA_ENGINE_URL=http://127.0.0.1:<port>` pointing at `nrv glance` | the real upstream, normalized by `src/lib/engine-client.ts`; unavailable field ⇒ `null` ⇒ UI shows `—` |

The TopBar shows the **"Live engine" / "Engine ao vivo"** chip only in
`engine` mode (field `health.source`). If the upstream goes down, each route falls back to
simulated mode without a 500 error (honest degradation).

## Running against the real engine

```bash
# terminal 1: official engine (any free port)
bun ~/.nirvana/skills/harness/scripts/glance.ts --port 4242

# terminal 2: this cockpit
NIRVANA_ENGINE_URL=http://127.0.0.1:4242 bun run dev
```

Writes (`POST /api/v1/…`) are still subject to the engine's rule: without
`--allow-actions` upstream, 405 responses are translated into a `NO_MATCH`
turn with the detail `upstream read-only` (nothing is simulated as success).

## Route map

| Cockpit route | Upstream endpoint (engine ≥ 0.10) | Normalization |
|---|---|---|
| `GET /api/health` | `GET /api/health` | `{ok, version, uptime_ms, idle_ms, idle_timeout_ms, allow_actions, scope:{mode…}}` ⇒ `HealthDTO` (`scope.mode: merge→global`) |
| `GET /api/squads` | `GET /api/squads` | `{squads:[{slug, source, dir, version, protocol, capabilities, domains, manifest_path, manifest_hash}]}` ⇒ `EntityDTO(kind=SQUAD)`; `runsToday/successRate/lastSeenAt = null` |
| `GET /api/squads/:slug` | `GET /api/squads/:slug` (detail) or business list | `getSquadDetail` ⇒ `EntityDetailDTO` + `audit.jsonl` events that mention the slug |
| `GET /api/businesses` | `GET /api/businesses` | `{businesses:[{slug, source, version, domains, employee_count, business_type, manifest_path}]}` ⇒ `BusinessDTO`/`EntityDTO(kind=BUSINESS)` |
| `GET /api/logs?limit=N` | `GET /api/logs?type=harness&date=<today>&limit=N` | `{events:[raw jsonl], total_in_day, source, date, type}` ⇒ `WireEvent` (classification `RUN/GATE/SYSTEM/ENTITY` by regex on the event name; deterministic id = `ts_ms*10+occurrence`) |
| `GET /api/events` (SSE) | 4s poll over `GET /api/logs` (same cadence as the official 3s `/api/logs/stream`) | re-emits `timeline` with monotonically deduplicated ids + `pulse` (10s) through `/api/health`+`/api/squads`+`/api/businesses`+`/api/logs` |
| `GET /api/pulse` | composition of the 4 endpoints above | real stats (`agents`, `eventsToday`); metrics the engine does not expose (`successRate`, `avgResponseMs`, `uptimePct`) ⇒ `null` |
| `POST /api/v1` (turn) | `GET /api/v1/projects` → `GET|POST /api/v1/projects/:id/conversations` → `POST /api/v1/conversations/:cnv/messages` with `Idempotency-Key` and `{project_id, role:"user", content, mode:"turn"}` | response `{message, turn, session, queued, events_url}` ⇒ `TurnDTO` (state mapped by `TURN_STATE_MAP`, e.g. `withheld→ROLLED_BACK`, `unavailable→NO_MATCH`) |
| `GET /api/v1?turnId=` | `GET /api/v1/conversations/:cnv` (`active_turn`) | `turnPayload` ⇒ `TurnDTO` (numeric id = stable hash of `turn_id`) |
| `POST /api/events/:seq/cancel` | `POST /api/v1/conversations/:cnv/turns/:trn/:cancel` with `{project_id}` | `202 {accepted}` ⇒ ok; `405` ⇒ `403 ACTIONS_GATED`; `409` ⇒ state |

### The deterministic id (SSE resume)

The cockpit's `Last-Event-ID` is numeric and derived from the timestamp: `id = ts_ms*10 +
(occurrence within the same ms)`. Reconnections repeat the same calculation over the
same file, so the replay is stable and has no duplicates (the same principle as the
engine: "Event pagination and SSE use the Project sequence, not timestamps").

## What does NOT come from the engine (and is marked as such)

- Simulated tier 3 (ROUTER/SUPERVISOR/…): in `engine` mode the 8 cells
  are derived from real values (registry counts, scope, allow-actions, uptime).
- Hero metrics `successRate/avgResponseMs/uptimePct`: engine 0.10.1 does not
  expose aggregates; we show `—` instead of inventing numbers.
- The turn's `budgetPct`: a notion of the simulated cockpit; in engine mode it stays `0`.

## i18n conventions followed

The engine's rule: code, comments, identifiers, logs and commit messages are
English, and English is the default for everything the engine shows. Text
addressed to the user follows the user's own language. Here: code and
identifiers in English, UI localized `en`/`pt-BR` (`src/lib/i18n/`), and
engine data labels stay as the engine emits them.

## Maestro v2 · Agentic Forms (simulated kernel)

The Ask bar chat evolved into a conversation with **forms generated in real time**
by the maestro: the operator clicks and selects instead of typing (a paradigm the
author validated in a parallel system). It has its own protocol, **with no dependency on the
upstream engine's a2ui** (which is unstable there); if the upstream ever exposes a stable
a2ui, the card renderer can be extended.

- **Contract**: `MaestroReply { text, form?, actions? }` in `src/lib/types.ts`.
  Forms: `choice` (chips/list), `multi`, `confirm`, `text`. The `form.id`
  is a **continuation token** (15 min TTL, single use) kept in
  `src/lib/maestro-flows.ts` (global memory, same as the engine).
- **Turns**: `Turn.meta` (JSON) holds `{ locale, intent, formToken, answers,
  reply }`; the rich reply is built in `finalize` with **live** data
  (entities/events/subsystems/settings) and returned by `POST/GET /api/v1`
  as `reply`. Flow turns are deterministic (no random rolled_back);
  budget is still consumed per turn (honest budget_exhausted).
- **UI actions**: `open_entity` / `open_timeline` / `open_projects`. The maestro
  drives Glance (drawer, scroll) after replying.
- **Guided flows**: `status` (snapshot + agent drill-down), `diagnose`
  (target → 60 min diagnosis with real numbers → corrective action), `route` (squad →
  generated task field → dispatch), `gate` (today's pending items → reprocess).
  Free text matches PT/EN keywords and starts flows; entry chips
  sit at the top of the thread.
- **Gated writes**: every dispatch, corrective action or gate respects `--allow-actions`;
  without the gate, the reply is honest ("nothing was dispatched").
- **Engine mode (real upstream)**: the conversation stays **text-only** (`reply: null`).
  Flows and forms belong to the simulated kernel; this is a deliberate boundary.

# Baselines

Snapshots of system KPIs produced by `skills/harness/scripts/baseline.ts`.

Each file `<YYYY-MM-DD>.json` is a point-in-time capture conforming to `schema.json` in this directory. Every later phase of the evolution plan reports its delta against the oldest baseline (usually the Phase 0 one).

## How to generate one

```bash
# Default window (30 days), saved to <today>.json
nrv baseline --days=30 --save

# Shorter window, ad-hoc output
nrv baseline --days=7

# Plain JSON dump (for diffs and automation)
nrv baseline --days=30 --json

# Override the logs root
nrv baseline --root=/path/to/.harness-logs --days=14
```

## Format (summary)

```json
{
  "meta": {
    "computed_at": "ISO-8601",
    "window_days": 30,
    "window_start": "ISO-8601",
    "window_end": "ISO-8601",
    "audit_logs_root": "/Users/.../.harness-logs",
    "schema_version": "1.0.0",
    "git_sha": "abc123…",
    "notes": "warnings about trace_id fragmentation, gaps, etc."
  },
  "kpis": {
    "<kpi_name>": {
      "value": 0.935,
      "sample_size": 31,
      "confidence": "high",
      "raw": { /* KPI-specific counters */ },
      "unmeasurable_reason": null
    }
  },
  "event_counts": { "cost_emission": 35109, "gate_passed": 55, /* ... */ },
  "trace_summary": {
    "distinct_traces": 447,
    "traces_with_dispatch": 31,
    "traces_with_gate_decision": 31,
    "orphan_event_lines": 725,
    "dispatched_with_cost": 0,
    "dispatched_without_cost": 31
  }
}
```

### Confidence levels

- `high` — `sample_size ≥ 30`
- `medium` — `10 ≤ sample_size < 30`
- `low` — `1 ≤ sample_size < 10`
- `unmeasurable` — `sample_size = 0`, or the KPI depends on a phase not implemented yet

## Measured KPIs

| KPI | How it is computed | Depends on |
|---|---|---|
| `gate_pass_rate` | Traces with `gate_passed` AND without `gate_failed`/`validation_failed` ÷ traces with a gate decision | current events |
| `first_pass_pass_rate` | Passes with no `revision` event in the same trace ÷ traces with a decision | current events |
| `mean_dispatch_cost_usd` | Median of `total_cost_usd` summed per trace, limited to traces with a dispatch | current events (fragile today, see fragmentation below) |
| `mean_dispatch_latency_seconds` | Median of `last_ts − first_ts` per trace with a dispatch | current events |
| `brief_amplification_uplift` | Pass rate of traces with `brief_amplified` − pass rate without | current events (fragile) |
| `observability_recall` | % of dispatches visible in the trace viewer | **Phase 2** |
| `regression_smoke_pass_rate` | % of smoke tests passing | **Phase 1** |
| `revision_loop_efficacy` | % of `gate_failed` that converge in ≤ 2 revisions | **Phase 3** |
| `memory_retrieval_precision_at_5` | Precision@5 against the golden set | **Phase 6** |
| `self_improver_proposals_accepted` | % of improver proposals approved | **Phase 8** |

## Known findings in the current baseline (`2026-05-12.json`)

1. **`trace_id` fragmentation.** `cost_emission` events emitted by the Claude Code hook carry the session's `session_id` as their `trace_id`, while the `dispatch_business`/`dispatch_squad` events emitted by the harness use a `trace_id` of their own. Result: **0 of the 31 dispatched traces had a cost_emission in the same trace** in the 30-day window. That makes `mean_dispatch_cost_usd` unmeasurable even though both signals exist on their own.
   - **Address in:** Phase 2 (Observability). The trace builder should correlate session_id ↔ harness trace_id, possibly through the `target_plan_committed` payload.
2. **725 orphan lines** (no `trace_id`) in 30 days. Most are pre-dispatch hook events (`tool_invoked`, `bash_completed`). They are not errors, only events whose scope is a tool call rather than a dispatch.
3. **`brief_amplification_uplift` is unmeasurable** because the 38 `brief_amplified` events sit in traces separate from the gate decision events. Same root cause as the cost fragmentation.
4. **31 dispatches in 30 days** looks low next to 4408 `tool_invoked`. It reflects that most recent Claude Code use did not go through the harness dispatcher (it was direct coding). Expected to change as the `harness` becomes the default path.

## How to read deltas

Every later phase creates its own baseline (`<today>.json`). Compare field by field:

```bash
# KPI diff
diff <(jq '.kpis' baselines/2026-05-12.json) <(jq '.kpis' baselines/2026-07-01.json)
```

When `confidence` drops (sample_size drops), the delta is not reliable even if the value seems to move. Always read value, sample_size and confidence together.

## Operational notes

- The script is **read-only** over `~/.harness-logs/`. It never mutates the audit.
- Malformed JSONL lines are counted in `parseErrors` (not visible in the snapshot, only on stderr) and skipped.
- The parser ignores events with no `event` field.
- No external dependency beyond the runtime (Bun + node:fs). Runs offline.

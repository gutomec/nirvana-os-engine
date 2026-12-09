# Nirvana Glance — Design Reference (M1 "Clean Operations")

![Canonical M1 reference](../assets/glance-onepager-ref.png)

This directory documents the visual baseline of the **PRD v2.0, Nirvana Glance One-Pager**.
The image above is the **canonical visual reference** for milestone M1/M2
(`docs/assets/glance-onepager-ref.png`). Any future implementation or generation
must be compared against it.

## Canonical prompt (recorded from the PRD v2.0 appendix)

> Minimal clean web dashboard UI, one-page hierarchical bento layout.
> Off-white background (#FAFAF9), single green accent, thin 1px borders,
> generous whitespace, no gradients, no glow. Three aligned tiers on a
> strict grid: top tier one wide hero module with large light typography
> and a thin stat row; middle tier two asymmetric columns — left column a
> clean event timeline with monospace timestamps and tiny status dots,
> right column a stack of medium entity cards; bottom tier a full-width
> row of small uniform cells. Fixed bottom input bar as one rounded text
> field integrated into the grid. Alignment itself implies hierarchy, no
> connecting lines, no arrows, no org chart. Inter typography, small caps
> labels, muted gray secondary text. Linear and Stripe aesthetic, flat
> design, bento grid discipline, subtle shadows only, Figma presentation
> mockup, straight-on full page view, 8k, ultra minimal

## Tokens (PRD §4)

| Token | Value | Use |
|---|---|---|
| `--bg` | `#FAFAF9` | general background |
| `--surface` | `#FFFFFF` | cards |
| `--border` | `#E7E5E4` 1px | hairlines |
| `--ink` | `#1C1917` | headline, numbers |
| `--ink-2` | `#78716C` | subtitles |
| `--accent` | `#16A34A` | dots, SUCCESS badges, ↑ button |
| `--warn` | `#D97706` | WARNING |
| `--info` | `#A8A29E` | INFO |
| `--radius` | 8px cards · 999px ask bar | |
| `--font` | Inter (300/400/500) | display + UI |
| `--mono` | JetBrains Mono | timestamps, values |

Theme `apple-dark` = same layout with dark tokens (RF-10).
Theme `awwwards` (WebGL/3D) is left for M3.

## Recorded product decisions (open questions from PRD §7)

- **Q2 (tier 3):** adopted the **recommended option: engine subsystems**
  (`ROUTER · SUPERVISOR · QUALITY GATE · GAUNTLET · RUN KERNEL · EMBEDDINGS · SETTINGS · UPDATES`),
  removing the redundancy with the image's "Agent entities" column.
  The data comes from `/api/pulse` (the same SSE as the timeline, which also answers Q5).
  Reverting to businesses is a change of data source, not of layout.
- **Q3 (AGENTS 12):** `active squads/tools (6) + active businesses (6) = 12`.
- **Q4 (avatar with dot):** yes. The "AD" avatar dot reflects the state of the
  current conversation (green when idle, pulsing amber during a turn, red on failure).
- **Q5 (tier 3 cadence):** the same SSE as the timeline, with `pulse` events
  every 10s on `GET /api/events` (named events: `timeline`,
  `timeline-update`, `pulse`).

## Smoke

```bash
bun scripts/glance-smoke.ts   # 16 checks (acceptance criterion #7: 13+ endpoints)
```

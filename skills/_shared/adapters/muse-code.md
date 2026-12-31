# Adapter · Muse Code (Meta Muse)

> Runtime adapter for Squad Protocol v6 + Business Protocol v2 + Harness Protocol v1.
> Covers the 3 protocols in a single doc. Canonical sections per Squad Protocol v6 §18.5.
> System identity + capabilities (what Nirvana-OS is and can do): see `../NIRVANA-OS.md` (single source).
> Sub-process dispatch, same family as `grok-cli.md` and `pi.md`. Every flag below was read from `muse exec --help` of `muse 1.4.25` and run against it on 2026-12-06; anything the engine does not pass is marked as such. Read again on `muse 1.5.1` on 2026-12-21: `muse exec --help` still has every flag the driver passes, and runs with Muse's offline `--provider echo` measured the stream and workspace trust (§5).

---

## 1. Adapter metadata

| Field | Value |
|---|---|
| `runtime` | `muse-code` |
| `vendor` | Meta (Meta Superintelligence Labs) |
| `cli` | `muse`. The launcher in `~/.local/bin/muse` updates itself (it checks the release channel once an hour) and runs the versioned binary beside it. |
| `min_version` | Not pinned. The driver's argv needs `exec --json --prompt-file --session-id --contributor-mode --disable-request-user-input`, all present in 1.4.25. |
| `tested_against` | `muse 1.4.25`, 2026-12-06: a fresh run that wrote a file, then a second run on the same `--session-id` that remembered it. `muse 1.5.1`, 2026-12-21, with `--provider echo` (no model call): a fresh run and a second one on the same `--session-id` give the same session id, and `museStreamResult` reads the text and the `completed` terminal. The echo provider emits no `run.model.configured`, so the `startup`/`replay` signal of §8 was not re-measured. |
| `media` | Muse Code makes images with its `image_generation` tool, which saves them under `generated_images/` in the working folder; `nrv exec --runtime=muse-code --work` hands it that kind of request as it is. 1.4.25 had no video generation tool; 1.5.5 carries one, `video_generation` (clips of 4 to 30 seconds), which shows in its tool list only where the account has it. Where it does not, videos are made in the Muse app, which `nrv muse-app` reaches through muse.ai when the person asks for it (they press Send and approve the file). |
| `account` | Muse Code runs on a Meta subscription (the CLI signs in with `muse login`) or a pay-as-you-go key in `META_API_KEY`. The free Muse in the browser and the Muse app for macOS are not this runtime: they run in Meta's cloud and reach Nirvana as a cloud agent, through a connector. |
| `default_model` | Inherited from the runtime. The engine never sets a model; it comes from the `muse-code:<model>` entry of `execution.fallbacks` or `opts.model`. `muse exec --list-models` lists what the account can use (`muse-wonder-1.0`, `muse-spark-1.3` and others, 2026-12-06). |
| `config_paths` | `$XDG_CONFIG_HOME/muse/` (else `~/.config/muse/`): `settings.json` (MCP servers under `mcpServers`, contributor mode, permissions), `auth.json`, `trust.json`. Sessions in `~/.local/share/muse/`. |
| `skills_root` | `$XDG_CONFIG_HOME/muse/skills` (Muse's own, where the installer links `nirvana`), `.agents/skills` in the project and `~/.agents/skills`, plus `~/.claude/skills` and `~/.codex/skills` as "foreign" roots a preference can turn off. A skill found twice is skipped as shadowed. |
| `memory_root` | `AGENTS.md`, then `CLAUDE.md`, at each folder level up to the repository root. |
| `audit_log` | Muse: the session event log under `~/.local/share/muse/sessions/` (`muse trace`, `muse export`). Engine: jsonl under `~/.harness-logs/` via `runMuse`. |
| `protocol_versions` | Squad 5.0, Business 1.0, Harness 1.0 (gaps in §13) |

---

## 2. Feature support matrix

`✓` = native · `~` = workaround/partial · `✗` = not supported. "Engine" means what `runMuse` passes today.

| Feature (Business v2 §6.5) | Squad v6 | Business v2 | Harness v1 | Notes |
|---|---|---|---|---|
| `max_turns` | ~ | ~ | ~ | The CLI has `--max-model-steps <N>`. The engine does not pass it; the only bound is the caller's optional `timeoutMs`. |
| `tool_whitelist` | ~ | ~ | ~ | Switches, not a list: `--disable-shell`, `--disable-write`, `--disable-web-tools`. The engine passes all three for an answer-only call (`noTools`) and `--disable-web-tools` for `webSearch: "disabled"`. `allowedTools` is ignored. |
| `subagent_spawning` | ✓ | ✓ | ✓ | Native subagents. The CLI has no switch to turn them off (§7). |
| `audit_trail` | ✓ | ✓ | ✓ | The session event log, plus the engine's jsonl. |
| `hooks` | ✓ | ✓ | ✓ | `PreToolUse`, `PostToolUse`, `Stop`, `SessionStart` and others, in `settings.json` and `.muse/hooks.json`. The engine installs none yet (§10). |
| `sandboxing` | ✓ | ✓ | ✓ | On by default (filesystem and network). `--yolo` turns it off with approvals; `--safe` keeps it (§5). |
| `session_memory` | ✓ | ✓ | ✓ | `--session-id <uuid>` creates a session under that id or continues it (§8). |
| `project_memory` | ✓ | ✓ | ✓ | `AGENTS.md` and `CLAUDE.md`, read natively. |
| `handoff_artifacts` | ✓ | ✓ | ✓ | `--json` prints a JSONL event stream (§11). `--output-schema <FILE>` shapes the final answer; the engine passes it when the caller gives `outputSchema`. |
| `effort` | ✓ | ✓ | ✓ | `--reasoning-effort none\|minimal\|low\|medium\|high\|xhigh\|max\|ultra`. The engine passes the engine levels (low to max) when one is asked for, and nothing otherwise. |
| `mcp` | ✓ | ✓ | ✓ | `muse mcp add`; `nrv mcp register` writes the engine's server there (`mcp.md` §5). |

---

## 3. Concept mapping

| Concept (Protocol) | Muse Code equivalent | Implementation |
|---|---|---|
| Squad / Business | Skills + AGENTS.md | The run folder's `AGENTS.md`, read only when the workspace is trusted (§5); the `nirvana` skill in Muse's own skills directory |
| Employee (seat) | Persona in the prompt file | A business runs as ONE solo agent (`business-solo.ts`) that plays the seats; persona and DNA go in the prompt file |
| Handoff artifact | JSONL on stdout | The model's last message, persisted by the harness |
| Session memory | Session under `~/.local/share/muse/sessions/` | Continued with the same `--session-id` on `nrv revise` |

---

## 4. Frontmatter mapping

Muse reads `AGENTS.md` and `CLAUDE.md` natively. The employee's persona, the mind-clone DNA and the brief travel in ONE temp file passed with `--prompt-file`, so a prompt of any size never travels as an argv element. `withPreamble` puts the autonomous-mode directive at the top of that file, separated by `---`; it is user-turn text, not system text.

---

## 5. Tool whitelist mechanics

Muse has switches, not a tool list. What the engine passes:

| Engine | Muse flags |
|---|---|
| default (yolo) | `--yolo`: no approval prompts, no sandbox, the workspace trusted for this run |
| `--safe` / `NIRVANA_HEADLESS_SKIP_PERMISSIONS=0` | nothing: Muse keeps its sandbox and its AI approval judge (`--approval-judge on`, the default) |
| answer-only (`noTools`) | `--disable-shell --disable-write --disable-web-tools`, no `--yolo` |
| `webSearch: "disabled"` | `--disable-web-tools` |
| every run | `--contributor-mode off --disable-request-user-input` |

Workspace trust decides whether Muse loads the folder's own rules. `--yolo` trusts the workspace for that run. `--safe` and answer-only calls pass no `--yolo`, so in a folder the person never trusted in Muse (`trust.json`), Muse skips the folder's `AGENTS.md`, its project MCP servers (`.mcp.json`) and agent delegation, and says so on stderr: "rules file at …/AGENTS.md exists, but the workspace is untrusted, so it is skipped for this session; restart with --trust-workspace to load project rules" (measured on 1.5.1, 2026-12-21; not known for 1.4.25). `--trust-workspace` trusts the workspace for one run without saving it; the engine does not pass it, as it does not pass grok's `--trust` under `--safe` (`grok-cli.md` §5). A folder trusted once in Muse loads its rules on every path.

Contributor mode, on by default for subscriptions, lets Meta use a session to improve its models. A dispatched run carries the person's clients' work, so every run turns it off for that run only (the flag is never persisted). `--disable-request-user-input` withholds the tool that asks the person a question: nobody is there to answer.

---

## 6. Max-turns mechanics

Not bounded by the engine. `--max-model-steps` exists and is not passed. A supervised run (the dispatch ledger) is ended by the stall guard, as on every runtime.

---

## 7. Subagent spawning

Native subagents exist (`SubagentStart` / `SubagentStop` hooks) and the CLI has no switch to turn them off, so a Muse worker may open its own. The engine's depth counter does not see them.

---

## 8. Memory storage

A fresh run passes `--session-id <uuid>` with an id the engine chose; Muse creates the session under it in `~/.local/share/muse/sessions/`. A revise passes the same flag with the earlier id, and Muse continues that conversation (measured: the second run named the file the first one wrote). An id Muse no longer has creates a NEW session under it without an error. The stream tells the two apart: `run.model.configured` carries `source: "startup"` for a new session and `"replay"` for a continued one. A resume that reads `"startup"` returns `resumeLost: true` and a warning, so the caller knows the turn ran without the earlier context.

`ephemeral` passes `--no-session-log` on a fresh run, and nothing is left to resume.

---

## 9. Context window and compaction

Muse compacts on its own (`--context-compaction-strategy` and the soft and hard thresholds). The engine passes none of them.

---

## 10. Hook system

Muse has hooks (`PreToolUse`, `PostToolUse`, `Stop`, `SessionStart` and others) in `settings.json` and `.muse/hooks.json`, but the payload a hook command receives is not documented yet, so the engine installs no audit hook for Muse sessions. The engine's own jsonl still records every run it dispatches.

---

## 11. Invocation examples

What `runMuse` runs for a fresh dispatch:

```bash
muse exec --json --prompt-file /tmp/nrv-prompt-….md \
  --session-id 591b7ea1-… --contributor-mode off --disable-request-user-input --yolo
```

The stream (abridged): every event carries `stream: {kind: "session", id}`. The model's text arrives in `run.output.delta` events; each message is the output of one model task (`task.lifecycle.proposed` with `task_kind: "model.meta.response"`, then `task.lifecycle.started`). Tokens arrive in `run.usage` (`models[]` with `input_tokens`, `cached_tokens`, `output_tokens`, `reasoning_tokens`), and one `run.terminal.<state>` event closes the run with `terminal` and `reason`.

The result is the model's LAST message. Muse's own terminal text joins every message of the run, and after an answer a reminder agent can send the model back to work: measured, the same answer twice in one terminal text.

---

## 12. Runtime-specific validators

The result is checked on the stream, not on the exit code (§13). Cost: Muse Code is paid by an allowance (a five-hour window and a weekly one), not per call, so the result has no USD figure (`costUnavailable: true`) and carries the tokens in `usage` and the model in `model`. `muse usage` shows what is left. A small task already sends tens of thousands of input tokens, most of them cached, because Muse loads its skills catalog into every session.

---

## 13. Known limitations

- Exit 0 is not the verdict: the terminal event is. A run whose terminal is not `completed`, or a stream that ends without one, fails with Muse's reason.
- No directory-grant flag. `--workspace <PATH>` moves the root of the tools instead of adding one, so `addDirs` is reported as not granted.
- No subagent switch (§7).
- No audit hook installed (§10).
- `--safe` and answer-only runs in a folder Muse does not trust skip that folder's `AGENTS.md` (§5).
- No Orca worker: Orca has no agent id for Muse, so a dispatch inside Orca runs as the headless child.
- Host detection: Muse's commands see `MUSE_SESSION_ID` and `MUSE_THREAD_ID`, and also every variable of the agent that started Muse, so Muse is tested before the others.

---

## 14. Source references

- `muse exec --help`, `muse mcp add --help`, `muse skills list --source all` (1.4.25, 2026-12-06)
- dev.meta.ai/docs/muse-code: configuration, permissions, extending (read 2026-12-06)
- `muse exec --help` and `muse --help` (1.5.1, 2026-12-21); dev.meta.ai/docs/muse-code/changelog, 1.4.28 and 1.5.0 (read 2026-12-21)

---

## 15. Version history

- Engine 0.19.17 (2026-12-06): first adapter; `nrv muse-app` for the Muse app.
- 2026-12-21: read again on 1.5.1. The driver's argv and the stream it reads are unchanged. Recorded: video since 1.5.0 (§1) and the workspace trust that `--safe` and answer-only runs do not get (§5).

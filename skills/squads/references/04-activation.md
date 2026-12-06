# Squad Activation

## When to load
Intent: ACTIVATE (keywords: activate, register, install, deps, enable, ative, instale, prepare)

## Protocol Reference
`SQUAD_PROTOCOL_V6.md` §5 (Squad Structure), §16 (Security), §18 (Runtime Compatibility), §22 (Capabilities).

## Sidecar `dependencies.yaml` (v5 install model)

Each squad declares external install needs in a sidecar file at `<squad>/dependencies.yaml`. This is **separate from `squad.yaml`** because the v5 SquadManifest is StrictModel and rejects extra fields. The sidecar pattern preserves the manifest schema while letting squads describe arbitrarily complex install requirements.

Template: `~/.nirvana/skills/squads/templates/dependencies.template.yaml`. Reference implementation: `~/.nirvana/skills/squads/lib/activator.js`.

### Eight categories

| Category | Purpose | Example item |
|---|---|---|
| `system` | OS-level CLIs that must be on PATH | `ffmpeg`, `git`, `uv` — checked then installed via brew/apt/choco per-platform |
| `python` | Python packages | installed into the squad's own venv, `~/.nirvana/envs/<slug>/.venv`, through a discovered interpreter, 3.10 or newer when the machine has one (`python3.14` … `python3.10` are tried before `python3`; uv when present, asked for `>=3.10`; `python -m venv` and pip otherwise); a venv made with 3.8 or 3.9 is remade once something newer is there; installed again only when the declared packages change; `target_dir` and `use_squad_venv` are ignored (every squad is isolated); no usable Python is a warning, not a failure |
| `node` | Node packages | installed with `bun install` into the squad's own environment, `~/.nirvana/envs/<slug>/` (sub-apps under `subapps/<dir>/`), versions as declared; the squad dir gets only a `node_modules` link to it, and the worker resolves packages through `NODE_PATH`, a Node ESM hook and an `npx` shim; `cwd` is ignored. `global: true` still goes through npm for packages that must be a command on PATH |
| `services` | Long-lived daemons (cloned + installed, NOT started) | Pixelle-Video, ComfyUI, Ollama |
| `custom_nodes` | ComfyUI-specific custom node repos | `kijai/ComfyUI-WanVideoWrapper`, etc. |
| `models` | HuggingFace / URL downloads | `Wan-AI/Wan2.1-T2V-14B`. Items with `size_gb > 1` require user consent. The file is `filename` (never `file`); a `url` item needs one, and a Hugging Face item without one downloads the whole repository. URL downloads fail on an HTTP error (`curl -f`) and leave no partial file; Hugging Face uses `hf`, or `huggingface-cli` |
| `env_vars` | Existing env vars to verify (NEVER written) | `GEMINI_API_KEY`, `RUNNINGHUB_API_KEY` — surfaced as set / missing_required / missing_optional |
| `mcps` | MCP servers the squad needs or works better with (NEVER installed: the host runtime configures and runs them) | `- name: comfyui`, `purpose: "…"`, `required: false` — surfaced as host_configured / host_missing with the host file that names the server |
| `post_install` | Hooks run after everything else, in the squad folder, with the squad's venv and node_modules CLIs first on PATH | re-index registry, ping a service, run a smoke test. Each item is a shell line (a map with `command` and `optional: true` is read from 0.19.11 on) |

### Synthesis fallback

### `system` entries: install, manual, optional

```yaml
system:
  - name: blender
    check: "blender --version"
    install:                     # only real commands, per platform: darwin, linux, win32
      darwin: "brew install --cask blender"
      linux: "sudo snap install blender --classic"
    manual:                      # what a person does where no command installs it
      win32: "Download it from https://www.blender.org/download/"
  - name: godot
    check: "godot --version"
    optional: true               # reported when missing, never installed
    manual:
      darwin: "brew install --cask godot"
```

- A platform with neither `install` nor `manual` is one the squad does not need the tool on: `install_unsupported_platform`, not a failure.
- A missing tool with a `manual` line is a warning that carries the instruction.
- Since 0.19.11 an install line that only opens a page (`open`, `start`, `xdg-open`), a no-op (`true`), a lone `echo` or a sentence is treated as `manual` and never run, and `windows`/`macos` read as `win32`/`darwin`. Older engines run those lines and report a failure, so `nrv validate squad` flags them (`dependencies_unrunnable`). Since 0.19.18 it also flags an install or post_install line written as an instruction to a person ("build whisper.cpp with cmake and put whisper-cli on PATH"), which a shell runs as written, and an install value that is not text, which the activator skips.

If a squad has no `dependencies.yaml` but contains `package.json`, `pyproject.toml`, or `requirements.txt`, the activator auto-synthesizes one. Cached at `~/.nirvana/squads-state/<slug>/synth-deps.yaml` for the user to review and optionally promote to a proper sidecar.

## Activation Flow (`*squad activate {name}`)

The squads skill spawns the conversational driver `~/.nirvana/skills/squads/agents/squad-activator.md`. That persona:

1. Runs `bun scripts/activate-squad.ts status <slug>` first.
2. If not yet active: runs `--dry-run`, translates the JSON into a human-readable scope summary, asks `AskUserQuestion` for any item >1 GB or sudo install.
3. After consent: runs `bun scripts/activate-squad.ts activate <slug> [--confirm-heavy]`.
4. Reports the final state plus start commands for any long-running services.

### Step 1: Resolve squad path
```
if exists ${SQUADS_DIR}/{name}/squad.yaml → use ${SQUADS_DIR}/{name}
else → ERROR "Squad '{name}' not found in ${SQUADS_DIR}"
```

### Step 2: Validate squad
Run full validation (see `03-validation.md`). If any Core blocking check fails → STOP.

### Step 3: Resolve target runtime

Inspect `runtime_requirements`:

- Missing `policy` means `declared`. The active runtime must appear in `minimum` or `compatible`.
- `policy: active` selects the runtime hosting the session without list membership.
- Prefer its registered adapter. Without one, require an explicit runtime bridge that proves every required semantic feature.
- Never install, start, or switch runtimes. `incompatible` is always a hard denial.
- Harness detects active runtime.
- Verify it appears in `minimum` or `compatible`.
- If runtime matches `incompatible` → STOP with error.
- Load the corresponding adapter (`adapters/{runtime_id}.yaml`).

### Step 4: Check feature compatibility

For each feature in `features_required`:
- Verify adapter lists it in `features_supported`.
- If missing → STOP with error (fail-closed per P5).

For each feature in `features_optional`:
- If adapter does not support it → log degradation, continue.

### Step 5: Check dependencies

#### Package dependencies (if declared)

Squad may declare language-ecosystem dependencies via adapter-specific namespaces or a generic `dependencies:` block. Package installation is runtime-neutral:

```bash
# Node-based
node -e "try { require('{pkg}') } catch(e) { process.exit(1) }"
# Python-based
python3 -c "import {pkg}" 2>/dev/null
```

Install missing packages via the appropriate package manager if the adapter supports automated dependency resolution.

#### Environment variables

Read `env_required` from `squad.yaml`. Verify each variable is set. Missing variables → fail or warn per squad policy.

#### Secrets

Resolve secret references via the adapter's secret resolution mechanism. Never inline secrets.

### Step 6: Register with runtime

Registration is adapter-specific. The harness delegates to the adapter's invocation documentation (§11 in each adapter doc). Common patterns:

- Copy agent definitions to a runtime command directory.
- Generate slash-command stubs.
- Register subagent types with the runtime.

### Step 7: Report

```
Squad '{name}' v{version} activated for runtime '{runtime_id}'.

Runtime Compatibility:
  protocol: 4.0 ✓
  runtime_requirements.minimum: satisfied ✓
  features_required: all supported ✓
  features_optional: N/M supported, K degraded

Dependencies:
  {package manager}: installed ✓
  env_required: all set ✓

Registration:
  {adapter-specific registrations}

Ready to use.
```

## Deactivation Flow (`*squad deactivate {name}`)

1. Remove runtime registrations (adapter-specific).
2. Do NOT remove squad source files.
3. Do NOT uninstall dependencies (other squads may use them).
4. Report: "Squad '{name}' deactivated. Source files preserved."

## Common Errors

- Permission denied → check directory permissions.
- Package install fails → check network, suggest package manager alternative.
- Runtime not found in `runtime_requirements` → squad incompatible with current runtime.
- Feature missing → consult adapter's Feature Support Matrix.

---

## Runtime-Specific Details

Adapter invocation and registration specifics live in each adapter's §11:

| Runtime | See |
|---------|-----|
| Claude Code | [_shared/adapters/claude-code.md §11](../../_shared/adapters/claude-code.md#11-invocation-examples) |
| Codex | [_shared/adapters/codex.md §11](../../_shared/adapters/codex.md#11-invocation-examples) |
| Antigravity | [_shared/adapters/antigravity-cli.md §11](../../_shared/adapters/antigravity-cli.md#11-invocation-examples) |
| Kimi | [_shared/adapters/kimi-cli.md §11](../../_shared/adapters/kimi-cli.md#11-invocation-examples) |
| Grok | [_shared/adapters/grok-cli.md §11](../../_shared/adapters/grok-cli.md#11-invocation-examples) |
| Muse Code | [_shared/adapters/muse-code.md §11](../../_shared/adapters/muse-code.md#11-invocation-examples) |
| Pi | [_shared/adapters/pi.md §11](../../_shared/adapters/pi.md#11-invocation-examples) |

# Running `nrv serve` with secrets

**Status:** existing
**Language:** English

`nrv serve` receives briefs over HTTP and runs them as `nrv dispatch --auto --exec` in a child process, inside a session directory the server itself creates. The dispatched agent is a full runtime (Claude Code, Codex, Antigravity…) with a shell: it reads what the process user reads and sees what the process environment carries. The operational question is therefore a single one: **what can the server's user and environment reach?** What is outside that reach does not get to the agent no matter what the brief asks; what is inside is what the layers below restrict.

The concrete case that motivated this page: the project the agent works on has a `.env` the agent must not read, and a brief can ask for exactly that file's content. Three layers answer, in order of strength.

## 1. The file is out of reach (the guarantee)

A secret the process cannot open does not leak. That is a property of the operating system, and the engine has no way to replace it.

- **One uid for `nrv serve`, another for the application.** The project's `.env` belongs to the application user, with mode `0600`. `nrv serve` runs as `nirvana`, and the agent it dispatches inherits that uid. `cat .env`, `python -c "open('.env')"`, a clever symlink: all of them end in `EACCES`.
- **The session does not contain the `.env`.** The agent works in `~/.nirvana/serve/sessions/<id>/`, a directory the server creates. What goes in there is what the operator puts there (a checkout of the project without the environment files, a `git clone` that respects `.gitignore`). Never point a session at the application's live directory.
- **No `sudo`, no `docker.sock`, no SSH keys in `nirvana`'s home.** Any of these is a bridge out of the uid.

Example systemd unit (checked against the systemd documentation; not run on this machine, which is macOS):

```ini
[Unit]
Description=Nirvana-OS control plane (nrv serve)
After=network-online.target
Wants=network-online.target

[Service]
User=nirvana
Group=nirvana
WorkingDirectory=/home/nirvana
Environment=PATH=/home/nirvana/.bun/bin:/home/nirvana/.local/bin:/usr/local/bin:/usr/bin:/bin
Environment=NIRVANA_SERVE_CHILD_ENV=declared
# The runtime credential is read by systemd (root). The file is root:root 0600:
# the nirvana user never opens it, it only receives the variable.
EnvironmentFile=/etc/nirvana/serve.env
ExecStart=/home/nirvana/.local/bin/nrv serve --port 7777
Restart=on-failure

# Filesystem isolation
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=full
ProtectHome=tmpfs
BindPaths=/home/nirvana
InaccessiblePaths=/srv/app/.env
```

`ProtectHome=tmpfs` hides every home and `BindPaths=` gives back only `nirvana`'s; `InaccessiblePaths=` covers the application's `.env` even if the file's ownership is wrong some day. Instead of `EnvironmentFile=`, the runtime's file-based login (`claude login` done once as `nirvana`) removes the need for the variable in the environment.

## 2. The child's environment is a list, not a copy

Up to 0.13.13 every child received the server's entire `process.env`. An agent with a shell had `printenv`, and with it every credential of the operator who started the service, needed or not.

`nrv serve` now dispatches with `execution.child_env = declared`. The child receives:

- the base the system and tools need (`PATH`, `HOME`, `LANG`, `TERM`, proxies, certificates…);
- the engine scope (`NIRVANA_*`, `HARNESS_*`);
- the credentials of the runtime that will run (`ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN` for Claude Code, `OPENAI_API_KEY` for Codex, and so on; with no fixed runtime, all of them, because the cascade picks later);
- the `env_vars` that installed squads declare in `dependencies.yaml`, read from the registry;
- whatever `NIRVANA_CHILD_ENV_EXTRA=NAME_A,NAME_B` adds.

Everything else is absent. The child receives `NIRVANA_CHILD_ENV=declared` and filters its own children the same way. `NIRVANA_SERVE_CHILD_ENV=inherit` restores the old behavior for the server; outside `serve`, the local default is still `inherit`, and `nrv config set execution.child_env declared` turns the list on for any dispatch.

What this layer does not do: hide from the agent the credential of the runtime that runs it. The process needs it to exist. The mitigation is a key dedicated to the server, with a spending cap in the provider's dashboard, and rotation.

## 3. Nothing leaves with a secret (the exit gate)

Even with the two layers above, an agent can echo into a file the value of a variable it legitimately received. The quality gate covers that case, and the server covers what the gate does not reach.

- **The `secret-leak` rubric** on every text artifact (`.md`, `.txt`, `.json`, `.yaml`, `.html`, `.css`, code). If the artifact contains the **value** of a secret the machine knows (a credential-named variable in the process environment, a key kept with `nrv keys`, a line of the project's or the user's `.env` whose name says credential or whose value has a credential's shape: a vendor token, a key block, a password in a URL, a long run of letters and digits nobody types). What the business publishes from `.env.local` (its trade name, city, domain, website) is no secret, and neither is a `NEXT_PUBLIC_`, `VITE_`, `PUBLIC_` or `EXPO_PUBLIC_` variable or a `USE_*` / `NOT_USE_*` runtime rule, the rubric fails, the delivery is withheld and the verdict names the **variable**, never the value. Content that only **looks like** a credential (a private key block, a vendor token prefix, a dump of `KEY=value` lines) passes with a reservation, because documentation and `.env.example` have that shape on purpose.
- **Redaction on `nrv serve` output.** The envelope (`summary`, `reservations`), the event stream and text artifact downloads go out with known values masked as `[redacted:NAME]` and credential shapes as `[redacted:type]`. The `X-Nirvana-Redactions` header says how many masks were applied to an artifact. Binaries go out as they are.

The gate is never skipped: the rubric runs on the same path as the others, and `gate_passed` is still the proof of delivery.

## What `nrv init` does in the project

For someone working with Claude Code in their own project, without `serve`, `nrv init` writes to `<project>/.claude/settings.json`:

```json
{ "permissions": { "deny": ["Read(./.env)", "Read(./.env.*)", "Read(./**/.env)", "Read(./**/.env.*)"] } }
```

The write is an idempotent merge: what the project already had in `permissions` stays, a rule already present is not duplicated, and an invalid `settings.json` is left as it is with a warning. The rule applies without folder trust and is the first layer, not the guarantee: the shell has many ways to read a file, and the file's ownership is still what decides.

## Effect on delivery

None, for legitimate work. An agent that needs a declared key gets it; an agent that needs the system base has it; an artifact that carries no secret passes as before. What changes is the result of a brief that asks for the content of an out-of-reach `.env`: the honest answer is "I don't have access to that file", and the engine now proves that this answer is the only possible one.

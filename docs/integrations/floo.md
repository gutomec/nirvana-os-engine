# Nirvana-OS with Floo

**Status:** not yet verified end to end. This page documents the Floo surface
as published and separates it from what still needs a live run to confirm,
the same way the [OpenAI Agents API page](./openai-agents-api.md) does.

A Nirvana squad can build a web app, but the engine does not host what the
squad builds. Floo is where that app runs: it gives an agent hosting,
Postgres, sign-in, scheduled jobs and file storage for production web apps,
managed through a remote MCP server. The connection point is the host
runtime Nirvana dispatches to (Claude Code, Codex, or another MCP client):
register Floo there once, and the workers that runtime starts can deploy
and operate the app they just built, in the same session that built it.

## What is documented

These are Floo's published surfaces, from its
[MCP guide](https://getfloo.com/docs/guides/mcp). They are stated here as
documented, not as measured in a Nirvana run.

| Item | Documented surface |
|---|---|
| MCP endpoint | `https://api.getfloo.com/mcp`, Streamable HTTP, a remote server. Nothing to install locally. |
| Authentication | OAuth, or an `Authorization: Bearer` header carrying the user's Floo API key. Keep the key in an environment variable (`FLOO_KEY` below), never in a squad, business, or project file. |
| Tools | 40 MCP tools covering the app lifecycle: create and deploy apps, managed Postgres, sign-in for people and agents, scheduled jobs, file storage, secrets and environment variables, and logs. |
| What the agent gets back | A deployed app running in production, operated through the same tools, instead of files that stop at the delivery gate. |

## What has NOT been verified yet

Nothing below was observed in a Nirvana run. It is not "should work": it is
unmeasured.

| Item | Why not |
|---|---|
| A squad dispatch that builds an app and deploys it to Floo in one run | Not tried. It needs a Floo account and API key, and a host runtime with the server registered. |
| Whether every host runtime Nirvana dispatches to passes the Floo tools through to dispatched workers | Hosts differ in how they expose MCP servers to child sessions. Each host needs its own check. |
| The deployed URL landing in the run's audit trail | The worker can report the URL in its delivery, but nothing in the engine records it as a structured field today. |

## How to set it up

Register Floo in the host runtime, next to where `nrv mcp register` writes
the `nirvana` server. For Claude Code:

```bash
export FLOO_KEY="<your Floo API key>"
claude mcp add --scope user --transport http floo https://api.getfloo.com/mcp \
  --header "Authorization: Bearer $FLOO_KEY"
```

For Codex, in `~/.codex/config.toml`:

```toml
[mcp_servers.floo]
url = "https://api.getfloo.com/mcp"
bearer_token_env_var = "FLOO_KEY"
```

For a host that reads the common JSON shape:

```json
{
  "mcpServers": {
    "floo": {
      "type": "http",
      "url": "https://api.getfloo.com/mcp",
      "headers": { "Authorization": "Bearer ${FLOO_KEY}" }
    }
  }
}
```

OAuth is the alternative where the host supports it: register the same URL
without the header and sign in when the host prompts. Either way, the key
or the sign-in belongs to the person, in their host configuration and
environment. It does not belong in this repository, in a squad or business
manifest, or in a brief: the engine ships content-free and holds no
service keys, and a brief is read by every worker in the run.

## Using it in a run

Ask for the deployment as part of the request, so the brief carries it:

> Build the inventory tracker as a web app, deploy it to Floo, and report
> the live URL in the delivery.

The squad builds the app as usual. The worker with the Floo tools then
creates the app on Floo, sets any secrets through the tools rather than in
code, deploys, and reads the logs back if the first deploy fails. The
delivery is still judged the Nirvana way: the gate checks the files, and
the reported URL is a claim the person can open, not proof by itself.
Until the audit records deployments, treat the URL the way this page
treats Floo's surface: stated, then checked by opening it.

Two boundaries worth keeping:

- **Deploys are writes to a person's account.** A run that can deploy can
  also change a live app, its data, and its secrets. Scope the request to
  the app being built, and let the person approve anything that touches an
  app already in production.
- **The engine knows no service.** This page is documentation, not a
  dependency: no engine code calls Floo, and removing the server from the
  host configuration removes the whole integration.

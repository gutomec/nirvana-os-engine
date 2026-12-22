# Cloud agents on your server

English · [Português](cloud-agents.pt-BR.md) · [Español](cloud-agents.es.md)

Muse, Grok, ChatGPT and Claude can hand work straight to the Nirvana-OS of your VPS. You ask on your phone, the work runs on the server and the result comes back in the conversation. Nirvana Desktop and your own computer may be off.

A command of Nirvana-OS on the server does this: `nrv cloud`. It opens a **door**: an HTTPS address of yours that each agent enters with its own key, only in the projects you choose. The door exists since Nirvana-OS 0.19.47.

## Choose the right way

| Where the work should run | What to use |
|---|---|
| On your computer | Nirvana in cloud agents, in Nirvana Desktop |
| On the server, asked for by Muse, Grok, ChatGPT or Claude | This page: `nrv cloud` |
| On the server, asked for by you in Nirvana Desktop | Your servers, over SSH, with nothing open to the internet |
| On the server, asked for by an agent that already runs there (Hermes Agent, OpenClaw) | `nrv hosts add hermes` or `nrv hosts add openclaw`, on the server |

## What you need

- A VPS with Linux and Nirvana-OS 0.19.47 or newer. To check, run `nrv --version`. To update, `nrv update`.
- At least one AI program installed and signed in **on the server**, such as Claude Code or Codex. It is what does the work.
- An HTTPS address that reaches the server. A subdomain of yours is best; with no domain, Tailscale Funnel gives you one for free.

> **Use a user of its own.** Each work runs with the permissions of the Linux user Nirvana-OS is installed for. If that user is `root`, the work can change the whole server, so `nrv cloud` does not open as `root`. Create an ordinary user, without `sudo`, with its own Nirvana-OS, AI programs and projects.

### Create the user

Enter the server as an administrator and run:

```bash
adduser nirvana
loginctl enable-linger nirvana
su - nirvana
```

The second line keeps the door open with nobody signed in. Now as `nirvana`, install Nirvana-OS and sign in to your AI program:

```bash
curl -fsSL https://gutomec.github.io/nirvana-os-engine/install.sh | bash
exec bash -l
nrv doctor
```

If your library belongs to `root`, copy it to the new user, as an administrator:

```bash
cp -r /root/squads /root/businesses /home/nirvana/
chown -R nirvana: /home/nirvana/squads /home/nirvana/businesses
su - nirvana -c '~/.local/bin/nrv index'
```

## Open the door

1. **Create the project** the agents will work in, if you do not have one yet:

   ```bash
   mkdir -p ~/projects/shop && cd ~/projects/shop && nrv init .
   ```

2. **Open the door** with your address. Replace `nirvana.yoursite.com` with yours:

   ```bash
   nrv cloud open --address https://nirvana.yoursite.com
   ```

   The door now runs as a service of the user and comes back by itself when the server restarts. It listens only inside the server, on `127.0.0.1:7788`. The first time, the command says the address does not answer yet and shows what is missing: the next step.

3. **Make the address reach it**, in one of the [three ways below](#the-https-address).

4. **Check it**:

   ```bash
   nrv cloud check
   ```

   It goes out to the internet, comes back through your address, confirms that this door is what answered, and that nobody enters without a key.

### The HTTPS address

#### With a domain of yours (recommended)

1. In your domain's panel, create a record of type **A** with the name `nirvana` and the IP of the VPS.
2. Install [Caddy](https://caddyserver.com/docs/install), which takes care of the certificate by itself. On Ubuntu and Debian: `sudo apt install caddy`.
3. In the file `/etc/caddy/Caddyfile`, write:

   ```
   nirvana.yoursite.com {
       reverse_proxy 127.0.0.1:7788
   }
   ```

4. Run `sudo systemctl reload caddy`. Ports 80 and 443 of the VPS must be open. Port 7788 stays closed.

If you already use **nginx**, with the certificate in place, put this in the site of that name:

```nginx
location / {
    proxy_pass http://127.0.0.1:7788;
    proxy_set_header Host $host;
    proxy_read_timeout 120s;
}
```

If your proxy runs in a container (Traefik, Coolify, EasyPanel, Nginx Proxy Manager), it does not see the server's `127.0.0.1`. Make the door listen on Docker's internal address, usually `172.17.0.1`, and point the proxy to `http://172.17.0.1:7788`:

```bash
nrv cloud open --address https://nirvana.yoursite.com --bind 172.17.0.1
```

The door accepts only the server itself or a private address of it. A public address is refused.

#### Without a domain, with Tailscale Funnel

Install [Tailscale](https://tailscale.com/download) on the server, sign in to your account and run, as an administrator:

```bash
tailscale funnel --bg 7788
```

It shows an address that ends in `.ts.net`. Use that address in `nrv cloud open --address`. It is free, and Tailscale cannot read what goes through.

#### With ngrok

This fits if you already use ngrok. You need a fixed domain of your account and ngrok running [as a service](https://ngrok.com/docs/agent/config/v3), pointed at `127.0.0.1:7788`. ngrok decrypts the traffic on its own servers, so it can read briefs and results.

## Let an agent in

Each agent enters with one command. This one lets Grok work in the project `shop`:

```bash
nrv cloud add grok --project ~/projects/shop
```

The command shows the **key** once, and that agent's steps with your address already in them. Keep the key like a password. If you lose it, make another with `nrv cloud key grok`.

### Grok

1. On [grok.com](https://grok.com), open **Settings**, **Connect Apps**, and add an MCP server called **Nirvana**.
2. In **Server URL**, paste `https://nirvana.yoursite.com/mcp`.
3. In **Headers**, write `Authorization` as the key and, as the value, `Bearer`, a space and the key the command showed.
4. Click **Add MCP**.

In **Grok Bot**, add a custom connector of the kind **Remote HTTPS** with the same address and the same header.

### Muse

```bash
nrv cloud add muse --project ~/projects/shop
```

1. On [muse.ai](https://muse.ai) or in the app, write: `Connect the remote MCP server https://nirvana.yoursite.com/mcp as a custom connector called Nirvana.`
2. Click **Connect** on the card that appears, and **Connect** again in the window that explains custom connectors.
3. A page of your door opens. Paste Muse's key and click **Connect**.
4. When Muse asks whether it may share information with the address, choose to always allow the site. Allowed only once, it stops after the first step.

### ChatGPT, Claude and others

- **ChatGPT**: `nrv cloud add chatgpt --project <folder>`. In ChatGPT, under **Plugins**, **+**, **Add custom MCP server**, paste the address, choose **OAuth** and paste the key on the page that opens.
- **Claude**: `nrv cloud add claude --project <folder>`. In Claude, under **Settings**, **Connectors**, **Add custom connector**, paste the address, connect and paste the key on the page that opens.
- **Another agent** that accepts a remote MCP server (Streamable HTTP): `nrv cloud add other --name <name> --project <folder>`. It sends the key in the header `Authorization: Bearer`, or in `x-api-key`.

### Try it

Ask the agent, in your own words:

- "Which squads do I have in Nirvana?"
- "Ask Nirvana to write the launch page of the summer collection."
- "How is that work going?" and then "Show me the result."

## What the agents can do

| Tool | What it does |
|---|---|
| `project_list` | Names the projects you gave it. Never the folder. |
| `library_list` | Lists the businesses and squads that can do the work. |
| `work_start` | Hands a brief to a business, a squad or whoever Nirvana chooses. |
| `work_status` | Follows the work and shows a question it asks you. |
| `work_answer` | Passes your answer to that question. |
| `work_result` | Gives the summary, what the quality gate found and the text of each file. |
| `work_change` | Asks the same work for a correction, running or already delivered. |
| `work_cancel` | Stops a work. |
| `work_list` | Lists the works **it** asked for. |
| `inbox_read` | Gives what happened after it asked: a request you answered, a work that ended or asks you something. |

An agent sees only the works it asked for itself, never another agent's nor the ones you started.

A file that is not text, such as a PDF or an image, comes as a **link** that opens for 30 minutes. Whoever has the link downloads the file, so do not pass it on.

The agents create no schedules through this door. For work that repeats, use the agent's own scheduled task, or `nrv schedule add` on the server.

### Its inbox

What happens after an agent asked waits for it in its inbox for a week: a request you allowed, refused or let lapse, a work that ended, and a question a work asks you, with the id `work_answer` takes. `inbox_read` gives each notice once. While some wait, every answer of the door ends with a line such as "(You have 1 new notice from Nirvana: read it with inbox_read.)". The door looks at the works its agents asked for once a minute, and goes on after a restart.

Nobody calls the agent: it reads its inbox only while it talks to you or when a task of its own runs. To hear of a finished work while you are away, ask the agent for a scheduled task, for example: "Every 15 minutes, call inbox_read on my Nirvana server and tell me what came."

Each agent keeps up to 200 notices. A notice of a project you took from it is dropped, and `nrv cloud remove` deletes all of its notices. The log shows each one as `notice`.

## Set each one's limits

The limits hold on the server. No agent can change them.

| What you want | Command |
|---|---|
| Another limit of works in 24 hours (the default is 20) | `nrv cloud set grok --daily 5` |
| A cost ceiling for each work, in US dollars, in the AI programs that take one, such as Claude Code | `nrv cloud set grok --budget 3` |
| To say yes to each work before it starts | `nrv cloud set grok --ask` |
| Other projects (the new list replaces the old one) | `nrv cloud set grok --project ~/projects/shop --project ~/projects/blog` |
| What it may do besides looking: start work, ask for changes, stop work, pass your answers (all of it by default) | `nrv cloud set grok --can start,answer` |
| Only look at its projects, the library and the works it asked for | `nrv cloud set grok --can none` |
| All of it again | `nrv cloud set grok --can all` |
| In one of its projects, less (or more) than in the others | `nrv cloud set grok --in shop --can start` |
| That project as the others again | `nrv cloud set grok --in shop --can default` |
| Another limit of calls a minute (the default is 120) | `nrv cloud set grok --rate 60` |
| No limit of calls a minute | `nrv cloud set grok --rate off` |

A correction to a work already delivered counts as one work. Each agent runs at most three at the same time. A project given again in a new `--project` list keeps what you set for it with `--in`. Past its calls a minute, the agent is told to wait and for how long, and the log notes it once a minute.

With `--ask`, a request waits for you for up to 24 hours. You see the whole brief and decide on the server:

```bash
nrv cloud pending
nrv cloud approve <id>
nrv cloud refuse <id>
```

> Without `--ask`, the work starts at once: your permission was giving the key and choosing the projects and the limit. For sensitive data, or an agent you are trying out, start with `--ask` and a low limit.

## Follow them and cut them off

| What you want | Command |
|---|---|
| See the address, the agents and the limits | `nrv cloud status` |
| See what each agent did, refusals included | `nrv cloud log` |
| Save the whole log as CSV, for a spreadsheet, or as JSON Lines (by the file's name) | `nrv cloud log --export ~/cloud-log.csv` |
| Only one agent's calls, on the screen or in the file | `nrv cloud log --agent grok --export ~/grok.jsonl` |
| Cut an agent off now | `nrv cloud remove grok` |
| Replace a key that leaked | `nrv cloud key grok` |
| Close the door to everyone | `nrv cloud close` |

The file is written only for you, and never over one that exists. In the CSV, a cell that a spreadsheet would run as a formula begins with a quote mark, so opening it runs nothing.

Cutting an agent off or replacing its key holds from the next request, and ends the sign-ins made on the page too. Cutting it off also deletes what waited in its inbox. A work that was already running goes on: the command shows how to stop it. After `close`, `nrv cloud open` opens again with the same agents and the same keys.

## What protects you

- **Nobody enters without a key.** Each key has 256 random bits and is shown once. Only its digest stays on disk, and the key cannot be worked out from it.
- **A key belongs to one agent.** Muse's key does not sign Grok in, and a sign-in goes back only to the agent's own sites.
- **A sign-in is short.** Access lasts an hour and renews itself. A renewal that was copied and used twice ends the sign-in.
- **The door is not on the internet.** It listens inside the server. What faces the internet is your proxy, with the certificate.
- **Only the projects you chose.** The agent calls each one by name. A folder path is refused.
- **Approvals do not go through the agent.** When a work asks permission to spend, send or publish, only you give it, on the server. The agent gets the command to show you.
- **The works do not become administrators.** What the door starts on Linux gains no privileges with `sudo`.
- **The server's secrets stay out.** The work gets only the variables the AI program needs, and known passwords are masked in the answers.

### What the door does not do

This part depends on you:

- **The work reaches what the Linux user reaches.** The door limits the project a work starts in, and builds no wall around the folder. A work can read what that user can read. Hence the user of its own, without `sudo` and without files of other systems.
- **The agent reads other people's text.** A page or an e-mail may try to talk it into asking for harmful work. The daily limit, the cost ceiling, `--ask` and `--can` contain the damage.
- **The agent's maker sees the conversation.** The brief and the result go through its cloud.

## When something does not work

- **`nrv cloud check` says the address does not answer**
  Check that the A record points to the VPS and that ports 80 and 443 are open in the firewall of the VPS and in your hosting panel. A new record may take a few minutes.
- **The address answers, but it is not this door**
  Another site answers at that name. The proxy must send everything of that name to `127.0.0.1:7788`.
- **The door is not running**
  Run `nrv cloud open` again and look at `~/.nirvana/cloud/service.log`.
- **systemd has no session for…**
  The user has no services of its own yet. As an administrator, run `loginctl enable-linger nirvana` once and try again.
- **Another program uses port 7788**
  Choose another: `nrv cloud open --port 7789`, and change the number in the proxy.
- **The agent says it is not authorized (401)**
  The key is wrong or was replaced. In Grok, the header's value must start with `Bearer` and a space. If needed, make a new one with `nrv cloud key`.
- **The page says the key is not of this agent**
  Each agent has its own. Check that you pasted the right one.
- **The agent says it reached the limit**
  It is the 24-hour limit. Raise it with `nrv cloud set <agent> --daily <number>`.
- **The work stopped before it began**
  Usually the AI program is not signed in on the server. Run `nrv doctor` as the door's user.
- **Muse stops after the first step**
  Under **Settings**, **Permissions**, **Sites**, leave the address as always allowed.

## Update and remove

`nrv update` updates Nirvana-OS. The door notices the new version and restarts by itself within a minute, when it is answering nobody. The works that are running go on.

`nrv uninstall --engine` closes the door before removing Nirvana-OS. The keys and the history stay in `~/.nirvana/cloud`: delete the folder to leave nothing.

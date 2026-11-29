# Mainworks

**Give AI coding agents a goal. Get tested, reviewed, deployed code — on your own server.**

An open-source software assembly line. Claude Code, Codex and Gemini build your goals, another agent reviews them, every change is tested against latest main before merge, and bad releases roll back. You keep only the decisions that are yours.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE) [![Node 24+](https://img.shields.io/badge/node-%3E%3D24-green)](package.json)

[![A goal built, reviewed, merged and shipped live](docs/media/hero.gif)](docs/media/hero.mp4)

*One goal, start to live, hands-off.*

## Why this exists

Coding agents write fast but shouldn't merge unchecked, break main, or leave you reviewing midnight pull requests.

Mainworks surrounds the agent:

- **Second opinion.** Writers never approve their own changes; another agent reads the diff and runs the proof.
- **Nothing merges untested.** Every change is tried on latest main before it lands.
- **Self-protecting deploys.** Failed release checks revert and reopen automatically.
- **You decide what matters.** Goals, money, and access; agents settle the rest.

## What it looks like

![Work page listing changes through every stage](docs/media/work.png)

**Work** shows every change's stage.

![One change with goal, checks, files and review](docs/media/change.png)

**Each change carries its proof** — requirement, test, and reviewer.

![Lead page with conversation, decisions and waiting approval](docs/media/lead.png)

**Lead** summarizes progress and what needs you.

## How it works

![Pipeline from goal through build to watch](docs/media/pipeline.svg)

1. **Goal** — you state the goal; Lead writes checkable requirements.
2. **Build** — an agent writes the change and tests in a sandbox.
3. **Review** — another agent reads the diff and runs the proof.
4. **Merge trial** — tested on latest main.
5. **Deploy** — verified main runs `delivery.deploy.uat`, UAT cases, then `delivery.deploy.production` (`~/.config/mainworks/<install>/deploy.env`, mode 0600).
6. **Watch** — failed releases roll back and reopen.

## Try it

Requires a Linux server with Docker, Git, Node 24, and a Claude Code, Codex or Gemini account.

```sh
git clone https://github.com/cryptob1/mainworks.git && cd mainworks
npm ci && npm run build
node bin/mainworks.mjs up --repo OWNER/NAME
```

`up` prints a link to connect an agent and type your first goal.

`mainworks doctor` checks prerequisites; see the [setup guide](docs/setup.md).

## How fast is it?

Mainworks building itself:

| | |
|---|---|
| Changes merged per day | about 60 |
| Start to merged, typical | about 25 minutes |
| Merged on the first attempt | about 7 in 10 |
| Machines | one 24-core coordinator and two test machines |

These are our own measurements; your tests set your speed.

## What to run it on

**Use a dedicated server, not a shared virtual one.** Shared CPUs get throttled; our shared 8-core server lost 60 to 75 percent of its CPU.

A good fit is a [Hetzner dedicated server](https://www.hetzner.com/dedicated-rootserver/) from the AX line with 64 GB RAM — roughly 50 to 110 US dollars a month; check the current price. (No affiliation with Hetzner.)

Add more machines with `mainworks host add` below.

## Run Mainworks on several machines

Mainworks runs one coordinator per project. The heavy work, building, testing and reviewing, goes to any machine you add, so more machines means more changes at once.

1. Put your machines in one Tailscale tailnet.
2. From the coordinator, add each machine. It asks for that machine's sudo password once.

   ```sh
   mainworks host add you@build-1
   ```

3. Let it run builders as well as tests:

   ```sh
   mainworks host sessions gy-compute@build-1:2222 3
   ```

4. Running another project on the same machines? Share them, then add them from that project's coordinator. No sudo needed.

   ```sh
   mainworks host share build-1 "$(cat other-project-key.pub)"
   ```

Each project gets a fair share of every machine. A machine that goes away or runs hot is skipped until it is back.

To keep coordinators from reaching anything but the build machines, tag them in your tailnet policy:

```json
{ "src": ["tag:mainworks-server"], "dst": ["build-1", "build-2"], "ip": ["tcp:2222"] }
```

## Is it safe to let agents do this?

- Sandboxed agents cannot push to main; only reviewed, tested changes merge.
- Writers never approve or prove their own changes.
- Code and secrets stay on your server, reaching only Git and agent providers.
- Every decision is recorded.

## Work with a factory from Slack

Create a Slack app from [the manifest](integrations/slack/manifest.json) with Socket Mode on, invite it to a channel, and pipe its app and bot tokens into:

```sh
mainworks lead slack connect CHANNEL-ID YOUR-SLACK-ID
```

`mainworks lead slack allow SLACK-ID` adds people.

## Learn more

- [Setup guide](docs/setup.md)
- [How the parts fit together](docs/architecture.md)
- [Running several projects on one server](docs/shared-server.md)
- [Contributing](AGENTS.md) · [Apache 2.0](LICENSE)

Mainworks was previously called Graphyard; the `graphyard` command and settings still work.

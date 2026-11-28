# Mainworks

**Give AI coding agents a goal. Get tested, reviewed, deployed code — on your own server.**

Mainworks is an open-source assembly line for software. You say what you want; agents like Claude Code, Codex and Gemini build it, a different agent reviews it, every change is tested against the latest code before it merges, and a bad release rolls itself back. You stay out of the loop except for the decisions that are really yours.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE) [![Node 24+](https://img.shields.io/badge/node-%3E%3D24-green)](package.json)

[![A goal typed in, then built, reviewed, merged and shipped live](docs/media/hero.gif)](docs/media/hero.mp4)

*One goal, start to live. No one touched the code in between.*

## Why this exists

Coding agents are good at writing code and bad at being trusted with it. Left alone they mark their own work as done, merge things that break each other, and leave you reviewing a pile of pull requests at midnight.

Mainworks is the part around the agent:

- **A second opinion on everything.** The agent that writes a change never approves it. A different one reads the diff and runs the proof.
- **Nothing merges untested.** Each change is tried on top of the latest main, on real test machines, before it lands.
- **Production protects itself.** Main deploys itself. If the release check fails, the change is reverted and reopened — automatically.
- **You decide what matters.** Goals, money, and who gets access. Everything else, the agents settle among themselves.

## What it looks like

![Work page listing changes as they build, get reviewed, test and ship](docs/media/work.png)

**Work** shows every change and exactly where it is.

![One change with its goal, passing checks, changed files and review](docs/media/change.png)

**Each change carries its own proof** — the requirement, the test that shows it, and who checked.

![Lead page with its conversation, decisions and one approval waiting](docs/media/lead.png)

**Lead** tells you, in plain words, what happened and the few things that need you.

## How it works

![The pipeline from goal to build, review, merge trial, deploy and watch](docs/media/pipeline.svg)

1. **Goal** — you write what you want and why. A lead agent turns it into checkable requirements.
2. **Build** — a coding agent writes the change and its tests in a sandbox.
3. **Review** — a different agent reads the diff and runs the proof for each requirement.
4. **Merge trial** — the change is tested on top of the latest main.
5. **Deploy** — each verified main runs `delivery.deploy.uat`, the UAT cases, then `delivery.deploy.production`.
   Variables live in `~/.config/mainworks/<install>/deploy.env` (mode 0600).
6. **Watch** — a release that fails its check is rolled back and the change reopened.

## Try it

You need a Linux server with Docker, Git and Node 24, and an account with at least one coding agent (Claude Code, Codex or Gemini).

```sh
git clone https://github.com/cryptob1/mainworks.git && cd mainworks
npm ci && npm run build
node bin/mainworks.mjs up --repo OWNER/NAME
```

`up` prints a link. Open it, connect an agent account, and type your first goal.

`mainworks doctor` names anything missing and its fix. The full list is in the [setup guide](docs/setup.md).

## How fast is it?

Numbers from Mainworks building itself, in the week this was written:

| | |
|---|---|
| Changes merged per day | about 60 |
| Start to merged, typical | about 25 minutes |
| Merged on the first attempt | about 7 in 10 |
| Machines | one 24-core coordinator and two test machines |

These are our own measurements on our own repository, not a benchmark. Your project's tests decide your speed.

## What to run it on

**Use a dedicated server, not a shared virtual one.** Shared CPUs get throttled when neighbours are busy; one of our installs on a shared 8-core server regularly lost 60 to 75 percent of its CPU and was the bottleneck for days.

A good fit is a [Hetzner dedicated server](https://www.hetzner.com/dedicated-rootserver/) from the AX line with 64 GB RAM — roughly 50 to 110 US dollars a month; check the current price. (We have no affiliation with Hetzner.)

When tests become the limit, add another machine with one command:

```sh
mainworks host add you@other-machine
```

## Is it safe to let agents do this?

- Agents work in sandboxes and cannot push to main. Only the merge step can, and only after review and a passing trial.
- The agent that wrote a change cannot approve it or produce its proof.
- Your code and secrets stay on your server. The only outside parties are your Git host and the agent providers you connect.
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

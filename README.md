<p align="center">
  <a href="https://devchain.cc"><img src=".github/assets/hero-banner.png" alt="DevChain — run a team of AI coding agents, on your machine" width="100%"></a>
</p>

<p align="center">
  <a href="https://github.com/twitech-lab/devchain/releases"><img src="https://img.shields.io/github/v/release/twitech-lab/devchain?style=flat-square&color=6366f1" alt="Latest release"></a> <a href="https://www.npmjs.com/package/devchain-cli"><img src="https://img.shields.io/npm/v/devchain-cli?style=flat-square&color=8b5cf6" alt="npm version"></a> <a href="LICENSE"><img src="https://img.shields.io/badge/license-Elastic--2.0-blue?style=flat-square" alt="License: Elastic 2.0"></a> <a href="https://devchain.cc"><img src="https://img.shields.io/badge/docs-devchain.cc-6366f1?style=flat-square" alt="Documentation"></a>
</p>

<p align="center">
  <b><a href="#quick-start">Quick Start</a></b> · <b><a href="#remote-vms">Remote VMs</a></b> · <b><a href="https://devchain.cc/docs/quick-start-guide/">Docs</a></b> · <b><a href="#mobile-app">Mobile App</a></b> · <b><a href="https://github.com/twitech-lab/devchain/releases">Releases</a></b>
</p>

DevChain runs teams of AI coding agents in parallel on your own hardware. Claude Code, Codex, OpenCode, Antigravity, GitHub Copilot, and Devin work together, each agent in its own real terminal.

You describe the work. The agents plan it, build it in parallel, and hand it to you for review. Run them on your PC, or move a project to your own VM and let your laptop sleep.

## Key features

- **Tracks.** Give each feature its own Git branch, worktree, team, board and code review. Switch tracks without stopping the others.
- **Fork into a new track.** Continue a copy of a live conversation on another branch while the original stays open in Main.
- **Operator MCP.** Connect Codex, ChatGPT, Dot or another compatible app to check progress and coordinate teams across projects. Choose which workspaces it can access and what it can do.
- **Live agent questions.** Answer in the web terminal or mobile Chat. You can also let the Operator answer an individual question.
- **Self-managing teams.** The Planning team researches a plan from several angles before you approve it. The Builders team adds Coders when work piles up and picks a cheaper or stronger model for each task.
- **Real terminals, live.** Every agent runs in its own tmux session, streamed to your browser. Watch it work, scroll back, or take over at any time.
- **A board agents use.** Agents pick up epics and sub-epics and update their status themselves through MCP tools.
- **Built-in code review.** A live pre-commit diff with inline comments, `@mentions`, and threads, wired into the agent workflow.
- **Remote VMs.** Move a project to a Proxmox VM or any Ubuntu or Debian VM you own. The agents keep working when you close the laptop.
- **Transcripts and costs.** A session reader for all six providers, with token usage, cost, and a live context bar for every agent.
- **ClickUp and Jira.** Import assigned tasks as epics, keep statuses and subtasks in sync, and log time without leaving the app.
- **Skills and MCP.** Sync community skill packs (Anthropic, OpenAI, Vercel, and more) for your agents. DevChain configures its MCP tools before each session.
- **Local-first.** Your data stays in a local SQLite database on your machines, and agents use your own provider accounts.

<p align="center">
  <img src=".github/assets/screenshot-chat-terminal.png" alt="DevChain chat with agent teams on the left and a Brainstormer session streaming in a real terminal on the right" width="100%">
</p>

## Quick start

Requirements: **Node.js 24 or newer**, **tmux** (`brew install tmux` / `sudo apt install tmux`), and at least one [provider CLI](#supported-providers).

```bash
npm install -g devchain-cli
devchain start
```

DevChain opens in your browser:

1. Create a project.
2. Import the `teams-dev` template: a Planning team (Brainstormer and Architects), a Builders team (Epic Manager and Coders), and a Code Review team (Code Reviewer, with optional Peer Reviewers).
3. Start the Brainstormer and describe what you want to build.

- `devchain start --help` lists the port, host, and foreground options.
- `devchain stop` stops the server.
- The install checks that SQLite loads on your platform. If SQLite does not load, the install stops. `DEVCHAIN_SKIP_POSTINSTALL=1` skips all install steps, including this check.

## Supported providers

| Provider                                                | CLI        |
| ------------------------------------------------------- | ---------- |
| [Claude Code](https://claude.ai/claude-code)            | `claude`   |
| [Codex](https://github.com/openai/codex)                | `codex`    |
| [OpenCode](https://opencode.ai)                         | `opencode` |
| [Antigravity](https://antigravity.google)               | `agy`      |
| [GitHub Copilot](https://github.com/github/copilot-cli) | `copilot`  |
| [Devin CLI](https://github.com/CognitionAI/devin-cli)   | `devin`    |

Every provider gets live terminal sessions and full transcripts. Provider configs give access to other model families, such as GLM. You can change the provider or the model of any agent at any time.

## Remote VMs

https://github.com/user-attachments/assets/5ec85c19-f407-43bc-bb44-4da7f899702f

Move a project to your own VM and keep working from the same app. The agents keep running when your laptop sleeps, and the mobile app can tell you when the work is done.

1. **Add a VM.** Create one on a connected Proxmox server, or add an Ubuntu or Debian VM over SSH from **Cloud → Remote VMs** (or with `devchain host install`). DevChain sets up the VM with itself, the provider CLIs, and the logins you choose.
2. **Connect a project.** DevChain copies the project to the VM and keeps its files in sync both ways with Syncthing.
3. **Work as usual.** The board, chat, and agent terminals stay in the home app, and the agents run on the VM. **Disconnect** brings the project back to your PC.

Before you start:

- Install [Syncthing v2](https://syncthing.net) on your PC. DevChain installs it on the VM.
- For your own VM, use a dedicated headless VM: Ubuntu 22.04+ or Debian 12+, amd64, and at least 4 GiB of RAM.
- To follow a VM's projects in the mobile app, sign the VM in to DevChain Cloud from the **Cloud** page.

## How it works

```mermaid
graph LR
    Browser["Web UI<br/>(React)"] -->|HTTP + Socket.IO| App["Local App<br/>(NestJS + Fastify)"]
    App --> DB[("SQLite<br/>local storage")]
    App <-->|tmux / PTY| Sessions["Agent terminal sessions"]
    Sessions --- CLIs["Provider CLIs<br/>claude · codex · opencode · agy · copilot · devin"]
    CLIs <-->|MCP tools| App
    Mobile["Mobile app<br/>(iOS / Android)"] <-->|E2EE relay<br/>sealed data only| App
    App <-->|pinned TLS + Syncthing| VM["Remote VM<br/>(DevChain host)"]
```

- The Local App serves the web UI and keeps all state in a local SQLite database.
- Agents run as provider CLIs in tmux sessions. They coordinate through DevChain's MCP tools: epics, chat, reviews, skills, and team management.
- A Remote VM runs its own DevChain. The Local App sends a connected project's requests to it over TLS that is pinned to the VM's certificate.
- Syncthing keeps the project files in sync over its own encrypted connection.
- The optional mobile app connects through an end-to-end-encrypted relay. The relay forwards only sealed data, and it cannot read that data.

## Mobile app

<p align="center">
  <img src=".github/assets/mobile-app-phones.png" alt="The DevChain mobile app: the Board, Agents and chat, and Notifications screens" width="100%">
</p>

<p align="center">
  <a href="https://apps.apple.com/app/devchain/id6778791584"><img src=".github/assets/badge-app-store.png" alt="Download on the App Store" height="72"></a>
  <a href="https://play.google.com/store/apps/details?id=com.twitech.devchain.mobile"><img src=".github/assets/badge-google-play.png" alt="Get it on Google Play" height="72"></a>
</p>

Follow and steer your agent teams from your phone, on iPhone and Android.

- Chat with agents, and answer their questions when they ask.
- Reassign epics and comment on the board.
- Watch a live terminal.
- Get a push notification when a session stops or needs you.

Review and merge stay on the web. Everything between your PC and your phone is end-to-end encrypted.

## Resources

- [Homepage](https://devchain.cc): product overview and screenshots
- [Quick start guide](https://devchain.cc/docs/quick-start-guide/): step-by-step visual setup
- [Releases](https://github.com/twitech-lab/devchain/releases): release notes for each version
- [GitHub Issues](https://github.com/twitech-lab/devchain/issues): questions, bug reports, and feature requests
- [Contributing](CONTRIBUTING.md): development setup and project structure; issues and pull requests are welcome

## License

Free and source-available under the [Elastic License 2.0](LICENSE). You may use, copy, and modify DevChain freely. You may not provide it as a managed service or a competing commercial offering.

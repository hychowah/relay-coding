# Relay coding sessions

A Relay app for running coding agents — **Claude Code**, **Codex** and **Antigravity** — from
one screen, with a code browser one click from the conversation. The browser reads files
and writes only new design snapshots when you choose **Save version**.

Claude Code sessions run as Claude Code's own background sessions. Codex
conversations go through Codex's own shared app-server. Antigravity (`agy`)
conversations go through `agy acp`, one process per conversation.

![The screen on a desktop: the sidebar lists sessions from Claude Code, Codex and Antigravity, and one conversation is open with its tool steps, a Markdown reply and the composer.](docs/images/desktop.png)

<img src="docs/images/phone.png" alt="The same conversation on a phone: one header row, the request, tool steps and the reply, and a Message button for the composer." width="300">

## What it does

- **Drafts, then you start.** The Relay agent can list your repositories and
  save a draft request. Nothing runs until you read the draft on the screen and
  press **Start**.
- **One place for your sessions.** See every Claude Code, Codex and Antigravity session,
  including ones started in a terminal, with live status: working, waiting for
  your reply, needs approval, idle or stopped.
- **Talk to the agent.** Send messages and files, answer questions and
  approvals, change model or effort, resume or stop a run.
- **Browse code while you work.** Open files, search, and review uncommitted
  changes in any worktree, without opening a session. Select code and choose
  **Ask agent** to quote it in your next message.
- **A terminal when you need one.** Open a shell in any worktree.
- **Other machines too.** Browse a laptop's or robot's workspace over SSH, and let Codex work there
  while its sign-in and conversations stay on this server.

The agent never acts on its own: only your clicks on this app's screen start,
send, resume or stop anything. You can also let another app of yours start
sessions in one workspace, and stop the ones it started, and turn on automatic
handover or an assistant that only reads.

## Quick start

Needs Node 24 (24.9 or later), with Claude Code, Codex or Antigravity (agy 1.5.10 or later) installed.

```sh
npm install
cp targets.example.json targets.json   # list your repositories
npm start
```

Then add the app to Relay's apps file and restart Relay:

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

## Docs

- [Coding mailbox](packages/coding-mailbox/README.md): standalone MCP server for agents to send and reply by session ID, including when the Relay app is closed
- [Setup](docs/setup.md): settings, targets, devices and remote clients
- [Remote devices](docs/remote-devices.md): how workspaces on other machines work, and what is not built yet
- [Using the screen](docs/using.md): layouts, sessions, code browser, terminal
- [Protocol and screen API](docs/api.md): Relay operations and HTTP routes
- [Development](docs/development.md): tests, checks and what is verified
- [Architecture map](docs/architecture.md): where code belongs

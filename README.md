# Relay coding sessions

A Relay app for running coding agents — **Claude Code** and **Codex** — from
one screen, with a read-only code browser beside the conversation.

Claude Code sessions run as Claude Code's own background sessions. Codex
conversations go through Codex's own shared app-server.

## What it does

- **Drafts, then you start.** The Relay agent can list your repositories and
  save a draft request. Nothing runs until you read the draft on the screen and
  press **Start**.
- **One place for your sessions.** See every Claude Code and Codex session,
  including ones started in a terminal, with live status: working, waiting for
  your reply, needs approval, idle or stopped.
- **Talk to the agent.** Send messages and files, answer questions and
  approvals, change model or effort, resume or stop a run.
- **Browse code while you work.** Open files, search, and review uncommitted
  changes in any worktree, without opening a session. Select code and choose
  **Ask agent** to quote it in your next message.
- **A terminal when you need one.** Open a shell in any worktree.

The agent never acts on its own: only your clicks on this app's screen start,
send, resume or stop anything.

## Quick start

Needs Node 24 (24.9 or later), a running hapi hub and its source checkout (by
default `../hapi`).

```sh
npm install
cp targets.example.json targets.json   # list your repositories
HAPI_SETTINGS_FILE=/path/to/hapi/settings.json npm start
```

Then add the app to Relay's apps file and restart Relay:

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

## Docs

- [Setup](docs/setup.md): settings, targets and remote clients
- [Using the screen](docs/using.md): layouts, sessions, code browser, terminal
- [Protocol and screen API](docs/api.md): Relay operations and HTTP routes
- [Development](docs/development.md): tests, checks and what is verified
- [Architecture map](docs/architecture.md): where code belongs

# Setup

With Node 24 (24.9 or later), install dependencies with `npm install`. The PTY
of the terminal and of Claude Code's model and effort picker comes prebuilt for
Linux and macOS (`@lydell/node-pty`), and the picker reads Claude Code's screen
with `@xterm/headless`, plain JavaScript, so no compiler is needed. Copy
`targets.example.json` to `targets.json` and list your repositories. Then:

```sh
npm start
```

| Setting | Purpose and default |
| --- | --- |
| `PORT` | Loopback listener. Defaults to 3263. |
| `CODING_BROWSER_URL` | This app's origin as reached from the user's device: the `browserUrl` in Relay's apps file. Requests must name `127.0.0.1:PORT`, `localhost:PORT` or this origin's host. Not needed when the client uses loopback. |
| `RELAY_ALLOWED_ORIGINS` | Comma-separated Relay client origins that may show the screen. Defaults to localhost and 127.0.0.1 over HTTP on ports 3210 and 3250. |
| `CODING_TARGETS_FILE` | Targets file. Defaults to `targets.json`. |
| `CODING_DATA_DIR` | Folder for drafts, added folders, configured targets hidden from the menu (`hidden-targets.json`), conversation names, conversation pins, set-aside questions, dismissed Codex follow-up questions, Claude Code attachments and Codex attachments, the mode and chosen model of each Antigravity conversation this app runs (`antigravity-runs.json`), agy's last good model list and usage reading with when each was read, served after a restart for at most a day (`antigravity-kept.json`, at most 256 KiB, ignored when it cannot be read; nothing of any conversation), and the socket `claude-permissions/hook.sock` for Claude Code's permission hook. Defaults to `data`. |
| `CODEX_PATH` | Codex CLI for Codex conversations, its model list and account usage. Defaults to `codex`. The app searches the service's `PATH` first, then `~/.local/bin`. Conversations go through Codex's shared app-server (`codex app-server daemon`), the one the Codex app and CLI use. When it is not running, the user's first Codex action on the screen starts it with `systemd-run --user --scope` so that it outlives this app's service; the app never stops, restarts or updates it. Its socket must belong to the service's user, in a folder no one else can write. |
| `AGY_PATH` | The Antigravity command for Antigravity conversations. Defaults to `agy`, found on the service's `PATH`, then in `~/.local/bin`. The user's start or send on the screen runs `agy acp` (with `--dangerously-skip-permissions` only for a conversation in Always proceed) in the conversation's folder, one process per conversation, closed when idle. It gets the service's environment without the settings above, the launcher markers `src/config.ts` lists and npm's `PATH` entries, as the Terminal dock's shell does, with `~/.local/bin` on `PATH`; nothing is set or removed for agy's sign-in (no `GEMINI_FORCE_FILE_STORAGE`, no SSH variables dropped), so agy signs in as it does on its own. The same command lists agy's models: `agy --output-format=json models`, run in the home folder with the same environment, for the + form, a model change and a conversation page's choices, at most once every ten minutes (a minute after a failed read), and reads its account usage: `agy --output-format json -p /usage`, the same way, for Weekly usage, at most once a minute. Needs agy 1.5.10 or later. |
| `CLAUDE_PATH` | The Claude Code command for its session list, background sessions and account usage. Defaults to `claude` on `PATH`. |
| `SHELL` | The Terminal dock's login shell. Defaults to the user's shell from the system, else `/bin/sh`. The shell inherits this server's environment without the settings above and without the launcher markers `src/config.ts` lists: agent, systemd, terminal multiplexer, Node (`NODE_OPTIONS`) and npm variables, and npm's `PATH` entries. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | The tools' own folders, where their transcripts are read. Default `~/.claude` and `~/.codex`. A stale Claude Code process record in `sessions/` is removed there only when the user confirms it on **Resume** (see [using](using.md)). |

Antigravity's conversations are read from `~/.gemini/antigravity-cli`, agy's own data folder, which no setting
moves: agy names no variable for it; agy writes there itself when this app drives it. Only its `conversation_summaries.db` (read only; SQLite keeps its `-wal` and `-shm` files beside it, as agy does) and
each conversation's `brain/<id>/.system_generated/logs/transcript_full.jsonl` are opened and watched; its sign-in token
there is never read. Reading needs no set-up, and without that folder no Antigravity conversation is listed.
Driving one needs agy 1.5.10 or later (`AGY_PATH`), signed in as the service's user.


**Rebuild.** `npm run build` (run before start, test and check) bundles the
screen into the ignored `build/`. The server does not start without it.

## Claude Code permission hook

To answer a Claude Code background session's tool permission requests on the
screen, add this hook to Claude Code's user settings, `~/.claude/settings.json`,
by hand. The app never edits Claude Code's settings. Use absolute paths: Node
24, this app's `src/claude-permission-hook.ts`, and the socket in the app's
data folder (`CODING_DATA_DIR`, `data` in this app's folder by default).

```json
{
  "hooks": {
    "PermissionRequest": [
      { "matcher": "*", "hooks": [{ "type": "command", "timeout": 3600,
        "command": "/path/to/node /path/to/relay-coding-sessions/src/claude-permission-hook.ts /path/to/relay-coding-sessions/data/claude-permissions/hook.sock" }] }
    ]
  }
}
```

Merge it into any `hooks` you already have. Quote a path that contains spaces
inside the command string (`\"/path with spaces/…\"`). Claude Code runs the
hook in every session; for any session that is not a background session this
app shows, and whenever the app is not running, the hook answers nothing at
once and Claude Code asks in its own prompt as before. `timeout` is how long a
request waits on the screen, in seconds.

## Targets

A target is `{id, name, description, directory, agents, permissionMode?}`.
`directory` is the repository's main worktree. `agents` lists one or more of
`claude`, `codex` and `antigravity`. `permissionMode` defaults to `default`. A Claude Code draft uses it
only when Claude Code has that mode, else `auto`. Codex uses it when it is one
of this app's Codex modes, else `default`: `default` (asks before leaving the
workspace sandbox), `read-only`, `autoReview` (Codex's own reviewer answers its
approvals) or `yolo` (full access, no approvals). Antigravity uses it when it
is one of agy's modes, else `default`: `default`, `accept-edits`, `plan` or
`always-proceed` (agy's own `--dangerously-skip-permissions`; a draft started on
the screen gets it, but a conversation this app never ran never sends in it). The
folder is never shown to the agent.

## Add the app to Relay

Add this entry to Relay's apps file and restart Relay. For a remote client, set
`browserUrl` and `CODING_BROWSER_URL` to this app's origin as reached from that
device, and include the client's Relay origin in `RELAY_ALLOWED_ORIGINS`.

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

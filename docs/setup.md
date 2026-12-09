# Setup

With Node 24 (24.9 or later), install dependencies with `npm install`. The PTY
of the terminal and of Claude Code's model and effort picker comes prebuilt for
Linux and macOS (`@lydell/node-pty`), and the picker reads Claude Code's screen
with `@xterm/headless`, plain JavaScript, so no compiler is needed. Copy
`targets.example.json` to `targets.json` and list your repositories. Then:

```sh
HAPI_SETTINGS_FILE=/path/to/hapi/settings.json npm start
```

| Setting | Purpose and default |
| --- | --- |
| `PORT` | Loopback listener. Defaults to 3263. |
| `CODING_BROWSER_URL` | This app's origin as reached from the user's device: the `browserUrl` in Relay's apps file. Requests must name `127.0.0.1:PORT`, `localhost:PORT` or this origin's host. Not needed when the client uses loopback. |
| `RELAY_ALLOWED_ORIGINS` | Comma-separated Relay client origins that may show the screen. Defaults to localhost and 127.0.0.1 over HTTP on ports 3210 and 3250. |
| `HAPI_URL` | hapi origin as reached from this server. Defaults to `http://127.0.0.1:3006`. |
| `HAPI_SETTINGS_FILE` | Required. hapi's settings file. The app reads only `cliApiToken` and `machineId` from it, at startup and at each sign-in. |
| `HAPI_SOURCE_DIR` | hapi's source checkout for `npm run build`: the clean checkout the running hub was built from, not a working copy with other changes. Defaults to `../hapi` beside this app. |
| `CODING_TARGETS_FILE` | Targets file. Defaults to `targets.json`. |
| `CODING_DATA_DIR` | Folder for drafts, added folders, conversation names, conversation pins, set-aside questions and Claude Code attachments, and the socket `claude-permissions/hook.sock` for Claude Code's permission hook. Defaults to `data`. |
| `CODEX_PATH` | Codex CLI for account usage. Defaults to `codex`. The app searches the service's `PATH` first, then `~/.local/bin`. |
| `CLAUDE_PATH` | The Claude Code command for its session list, background sessions and account usage. Defaults to `claude` on `PATH`. |
| `SHELL` | The Terminal dock's login shell. Defaults to the user's shell from the system, else `/bin/sh`. The shell inherits this server's environment without the settings above and without the launcher markers `src/terminal.ts` lists: agent, systemd, terminal multiplexer, Node (`NODE_OPTIONS`) and npm variables, and npm's `PATH` entries. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | The tools' own folders, where their transcripts are read. Default `~/.claude` and `~/.codex`. A stale Claude Code process record in `sessions/` is removed there only when the user confirms it on **Resume** (see [using](using.md)). |


**Rebuild with hapi.** `npm run build` (run before start, test and check)
bundles the screen, and hapi's chat code and transcript readers from `HAPI_SOURCE_DIR`, into the ignored `build/`.
The server does not start without the built screen.
That checkout must be the source the running hub was built from. After either
changes, rebuild and restart this app.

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
`directory` is the repository's main worktree. `agents` lists `claude` and/or
`codex`. `permissionMode` is a hapi permission mode for those agents and
defaults to `default`; a Claude Code draft uses it only when Claude Code has
that mode, else `auto`. The folder is never shown to the agent.

## Add the app to Relay

Add this entry to Relay's apps file and restart Relay. For a remote client, set
`browserUrl` and `CODING_BROWSER_URL` to this app's origin as reached from that
device, and include the client's Relay origin in `RELAY_ALLOWED_ORIGINS`.

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

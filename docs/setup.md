# Setup

With Node 24 (24.9 or later), install dependencies with `npm install`. The PTY
of the terminal and of Claude Code's model and effort picker comes prebuilt for
Linux and macOS (`@lydell/node-pty`), and the picker reads Claude Code's screen
with `@xterm/headless`, plain JavaScript, so no compiler is needed. Copy
`targets.example.json` to `targets.json` and list your repositories. Then:

```sh
npm start
```

Open [http://127.0.0.1:3263/](http://127.0.0.1:3263/) on the same computer. If you set `PORT`, use that port
in the URL. You can also [add the app to Relay](#add-the-app-to-relay).

| Setting | Purpose and default |
| --- | --- |
| `PORT` | Loopback listener. Defaults to 3263. |
| `CODING_BROWSER_URL` | This app's origin as reached from the user's device: the `browserUrl` in Relay's apps file. Requests must name `127.0.0.1:PORT`, `localhost:PORT` or this origin's host. Not needed when the client uses loopback. |
| `RELAY_ALLOWED_ORIGINS` | Comma-separated Relay client origins that may show the screen. Defaults to localhost and 127.0.0.1 over HTTP on ports 3210 and 3250. |
| `CODING_TARGETS_FILE` | Targets file. Defaults to `targets.json`. |
| `CODING_DEVICES_FILE` | Other machines whose workspaces this app reaches over SSH ([Devices](#devices)). Defaults to `devices.json`, read only when it exists. |
| `CODING_SSH_PATH` | The OpenSSH client for devices. Defaults to `ssh` on `PATH`. |
| `CODING_DATA_DIR` | Folder for drafts, added folders, configured targets hidden from the menu (`hidden-targets.json`), conversation names, generated Codex titles (`codex-titles.json`), conversation pins, the model and effort of each agent's last start from **+** or the report form (`last-models.json`, ignored when it cannot be read), OpenCode's model list as last read (`opencode-models.json`), which app started each session that another app started (`app-starts.json`), manual Finish and Restore choices and the optional inactivity period in days (`session-cleanup.json`), set-aside questions, which reply of a Claude Code conversation Claude Code itself last said asks something (`claude-asked.json`, only the reply's position), the sessions the user put off or closed in the graph (`graph-choices.json`), after how many hours a session at rest leaves the graph (`graph-hide-after.json`, 24 when it is missing or cannot be read), the projects hidden from the graph (`graph-hidden.json`, none when it is missing; when it cannot be read, the graph shows all and no choice is saved), which projects the user moved to the graph or to the row of those at rest (`graph-places.json`, none when it is missing; when it cannot be read, no such choice counts and none is saved), when the user last had the app on a screen, the session they were at, and what happened in their latest absence with the titles of its sessions (`visits.json`, none when it is missing or cannot be read), this app's own OpenCode server: its port, process and the folders it was used in (`opencode-server.json`), its password (`opencode-server.key`, readable only by you, new at each start), its output (`opencode-server.log`) and the empty folder it runs in (`opencode/`), which message this app last sent to each OpenCode conversation and whether it arrived (`opencode-sends.json`, only ids), the model, effort or mode chosen for its next message (`opencode-choices.json`), the messages of other sessions that wait for an OpenCode conversation, with their texts, each until it is sent or removed (`opencode-queued.json`, readable only by you), the mailbox questions the user answered or dismissed there (`settled-questions.json`), what else the user put off or dismissed in **For you** and whether new decisions show on the graph (`for-you.json`, none when it is missing or cannot be read, so it shows again), the requests to other projects the user sent, kept or dismissed there and how each message ended (`project-asks.json`; when it cannot be read, nothing more is asked and the file is left as it is), which messages the user sent in the last 7 days, so that one that may have arrived at a session or its orchestrator does not go to the other (`message-tries.json`, readable only by you: the request, the two sessions, the time and, until it is known to have arrived, hashes of the words and of the decision they answer, never the words; older entries go with the next message; when it cannot be read, no message you write to a session is sent, except **Ask a project**, and the file is left as it is: repair it, or remove it, which forgets what may have arrived), how far each change got as the mailbox's messages said, and when new work first came to its session after a merge (`graph-changes.json`, because the mailbox drops its messages after 30 days), each project's orchestrator choices, whether it is handed over by itself and the handover under way (`orchestrators.json`; when it cannot be read, this app starts, hands over and stops no orchestrator and leaves the file as it is: repair it, or move it away once no handover is under way), dismissed Codex follow-up questions, attachments for the three agents that take files, the mode and chosen model of each Antigravity conversation this app runs (`antigravity-runs.json`), agy's last good model list with when it was read, served after a restart for at most a day (`antigravity-kept.json`, at most 256 Ki characters, ignored when it cannot be read; nothing of any conversation), every good account usage reading, one JSON line per window with when it was read, the account, agy's group name, the window, the percentage used and the reset time (`usage-log.jsonl`, kept for good and growing by well under 1 KB a reading, at most one a minute while a screen shows the sidebar; only its last 4 MiB are read back, at start; nothing of any conversation), the device each Codex conversation started on another device runs on (`remote-conversations.json`; without it such a conversation is refused, never run here), Codex's executor for other device platforms (`workers/<version>/<target>/`, see [Devices](#devices)), and the socket `claude-permissions/hook.sock` for Claude Code's permission hook. Defaults to `data`. |
| `CODING_MAILBOX_DIR` | Folder of the [coding mailbox](../packages/coding-mailbox/README.md), whose record of messages, statuses and questions the graph shows. Defaults to `~/.local/state/coding-mailbox`, as the mailbox's own does; when its processes use another folder, name the same one here. The app never writes the record. It reads `mailbox.sqlite`, and the copies in `files/` of what sessions showed the user, and only while the folder and the file belong to the service's user and are closed to everyone else. It also makes the folder if it is absent, and in it the socket `opencode.sock`, at which it takes the mailbox's messages to OpenCode sessions; when that fails, the app still runs, its log says why, and those messages fail. Without the mailbox the graph shows sessions without lines. |
| `CODEX_PATH` | Codex CLI for Codex conversations, its model list and account usage. Defaults to `codex`. The app searches the service's `PATH` first, then `~/.local/bin`. Conversations go through Codex's shared app-server (`codex app-server daemon`), the one the Codex app and CLI use. When it is not running, the user's first Codex action on the screen, or a start by an app in [`startApps`](#targets), starts it, with `systemd-run --user --scope` where the user's systemd runs, so that it outlives this app's service; the app never stops, restarts or updates it. Its socket must belong to the service's user, in a folder no one else can write. |
| `AGY_PATH` | The Antigravity command for Antigravity conversations. Defaults to `agy`, found on the service's `PATH`, then in `~/.local/bin`. The user's start or send on the screen, a start by an app in [`startApps`](#targets), or an orchestrator's handover, runs `agy acp` (with `--dangerously-skip-permissions` only for a conversation in Always proceed) in the conversation's folder, one process per conversation, closed when idle. It gets the service's environment without the settings above, the launcher markers `src/config.ts` lists and npm's `PATH` entries, as the Terminal dock's shell does, with `~/.local/bin` on `PATH`; nothing is set or removed for agy's sign-in (no `GEMINI_FORCE_FILE_STORAGE`, no SSH variables dropped), so agy signs in as it does on its own. The same command lists agy's models: `agy --output-format=json models`, run in the home folder with the same environment, for the + form, a model change and a conversation page's choices, at most once every ten minutes (a minute after a failed read), and reads its account usage: `agy --output-format json -p /usage`, the same way, for Weekly usage, at most once a minute. Needs agy 1.5.10 or later. |
| `OPENCODE_PATH` | The OpenCode command for OpenCode sessions. Defaults to `opencode`, found on the service's `PATH`, then in `~/.local/bin`. OpenCode's own installer puts it in `~/.opencode/bin`, which a service usually does not have on its `PATH`: name the whole path here then. The user's first start or send in an OpenCode session, a message another session sends to one through the coding mailbox, a read of the model list (`POST /api/choices/opencode/models`), a start by an app in [`startApps`](#targets), or an orchestrator's start or handover, runs it as `opencode serve`, on this computer only and behind a password of its own, in a systemd scope of its own where the user's systemd runs. It gets the service's environment without the settings above and the launcher markers `src/config.ts` lists. It stops after about 10 minutes in which nothing runs or waits in it, and that is also when an update of OpenCode, or a change of its settings, takes effect. A read of the model list starts it again at once when nothing runs, waits or is under way in it, and so does the start of an orchestrator that finds no mailbox plugin. Needs OpenCode 1.x from 1.18.32, signed in to a provider as the service's user. Not used while `OPENCODE_DB` is set in the service's environment. |
| `CLAUDE_PATH` | The Claude Code command for its session list, background sessions and account usage. Defaults to `claude` on `PATH`. The user's start, resume and stop, and a start or stop by an app in [`startApps`](#targets), run it in a systemd scope of its own (see **Restarting** below). |
| `SHELL` | The Terminal dock's login shell. Defaults to the user's shell from the system, else `/bin/sh`. The shell inherits this server's environment without the settings above and without the launcher markers `src/config.ts` lists: agent, systemd, terminal multiplexer, Node (`NODE_OPTIONS`) and npm variables, and npm's `PATH` entries. |
| `CLAUDE_CONFIG_DIR`, `CODEX_HOME` | The tools' own folders, where their transcripts are read. Default `~/.claude` and `~/.codex`. A stale Claude Code process record in `sessions/` is removed there only when the user confirms it on **Resume** (see [using](using.md)). |

A JSON file in the data folder that is damaged never keeps the app from starting. Where its loss would only cost a
convenience, it counts as missing and the next save replaces it: `codex-titles.json`, `claude-asked.json`,
`last-models.json`, `opencode-models.json`, `antigravity-kept.json`, `graph-changes.json`, `graph-choices.json`,
`graph-hide-after.json`, `visits.json`, `for-you.json` and `dismissed-follow-ups.json`. The app never saves over any
other one, `opencode-server.json` included. What needs it is refused with a message that names the file, and the sidebar names it too, until you repair or remove it; that counts at
once, without a restart. Removing the file forgets what it held. While these are damaged:

| File | What does not work |
| --- | --- |
| `drafts.json` | Opening, starting and discarding Relay's requests, and new ones |
| `opencode-sends.json`, `opencode-choices.json` | Sends and changes of settings in OpenCode sessions; with the first also starts. Messages of other sessions wait, and go on by themselves after the repair. When `opencode-sends.json` is gone instead, also after a restart, all that wait stop until **Go on**, because the first of each may have arrived already. So remove it rather than empty it: an empty record says that nothing went out |
| `opencode-queued.json` | Messages of other sessions to OpenCode sessions, and every send there while `opencode-sends.json` is missing too |
| `opencode-server.json` | Everything that needs this app's OpenCode server, because that server may still run. Restart the computer, which ends it, then remove the file |
| `antigravity-runs.json` | Starts, sends and changes of settings in Antigravity |
| `remote-conversations.json` | Starts and sends of Codex conversations on another device |
| `app-starts.json` | Starts and stops by another app |
| `graph-places.json` | Moving a project to the graph or to the bar under it; each stands where its sessions put it |
| `settled-questions.json` | Answers to the coding mailbox's questions |
| `dismissed-questions.json` | **Not waiting**, and the answer to a question in a reply: in **For you**, and in a message box that writes to the orchestrator instead. A message box that writes to its own session still sends |
| `conversation-names.json`, `conversation-pins.json`, `session-cleanup.json`, `folders.json`, `hidden-targets.json` | Changes of what the file holds, which does not show meanwhile |

The table above says it for `orchestrators.json`, `graph-hidden.json`, `project-asks.json` and
`message-tries.json`.

`assistant.json`, `assistant-codex.json` and the folder `assistant/` are left from the page assistant that earlier versions had: its
settings, with texts of your sessions in them, and where its sessions ran. This app no longer reads the two files, and you may delete
them. Keep the folder's path as it is: by it this app knows those old sessions and leaves them out of every list.

Antigravity's conversations are read from `~/.gemini/antigravity-cli`, agy's own data folder, which no setting
moves: agy names no variable for it; agy writes there itself when this app drives it. Only its `conversation_summaries.db` (read only; SQLite keeps its `-wal` and `-shm` files beside it, as agy does) and
each conversation's `brain/<id>/.system_generated/logs/transcript_full.jsonl` are opened and watched; its sign-in token
there is never read. Reading needs no set-up, and without that folder no Antigravity conversation is listed.
Driving one needs agy 1.5.10 or later (`AGY_PATH`), signed in as the service's user.

OpenCode's sessions are read from `opencode.db` in OpenCode's data folder: `opencode` under the service's
`XDG_DATA_HOME`, by default `~/.local/share/opencode`. Only that database is opened (read only; SQLite can leave its `-wal` and `-shm`
files beside it, as OpenCode does), and in it only the session, message and part tables, and whether a table of
OpenCode 2.x exists; the sign-in tables and `auth.json` there are never read. Reading needs no set-up, and without the
database no OpenCode session is listed. A database that OpenCode's `OPENCODE_DB` moves elsewhere is not found.

OpenCode's model list is kept in the data folder (`opencode-models.json`): the names of the models, their providers and
efforts, and when it was read, never a key. It is read in the server's own empty folder, `opencode` in the data folder, with your global
OpenCode settings. OpenCode also looks for settings in the folders above that one, up to the root of the Git repository or, outside one, to `/`.
With the default data folder that is this app's own checkout. A provider that only a project's settings add is not in the list.

The OpenCode server that this app runs for your messages (`OPENCODE_PATH`) stays on through restarts of this app. If it still runs but no longer answers, this app starts no second one, because two servers could then work in one
session. The message names the process: end it (`kill <number>`), then send again. A turn that ran in it ends with it,
and your next message continues the session.


**Rebuild.** `npm run build` (run before start, test and check) bundles the
screen into the ignored `build/`. The server does not start without it.

**Restarting.** Claude Code's and Codex's daemons start on demand, in the control
group of the command that needs one first, and a restart of a systemd service stops
every process in its own group. So where the user's systemd runs, this app runs the
commands that may start one (`claude --bg` for a start or resume, and `codex app-server
daemon start`), and `claude stop` through the same runner, with `systemd-run --user
--scope`, each in a scope of its own. Restarting this app's service then leaves both daemons running, with every
Claude Code background session and Codex conversation on this computer. A Claude Code
daemon that an earlier version of this app started inside its service ends at the next
restart, once. A restart still ends what runs as this server's own child: an
Antigravity turn (`agy acp`), the Terminal dock's shells, the model and effort picker,
and the private `codex app-server` behind each device's Codex conversations.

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

A target is `{id, name, description, directory, agents, permissionMode?, reportApps?, startApps?}`.
`directory` is the repository's main worktree. `agents` lists one or more of
`claude`, `codex`, `antigravity` and `opencode`. `permissionMode` defaults to `default`. A Claude Code draft uses it
only when Claude Code has that mode, else `auto`. Codex uses it when it is one
of this app's Codex modes, else `default`: `default` (asks before leaving the
workspace sandbox), `read-only`, `autoReview` (Codex's own reviewer answers its
approvals) or `yolo` (full access, no approvals). Antigravity uses it when it
is one of agy's modes, else `default`: `default`, `accept-edits`, `plan` or
`always-proceed` (agy's own `--dangerously-skip-permissions`; a draft started on
the screen gets it, but a conversation this app never ran never sends in it).
OpenCode uses it when it is one of its modes, else `own-rules`: `own-rules`
(OpenCode's own settings decide what it asks), `plan` or `ask-first`. No
operation or view context shows the agent the folder.

For a local target, `reportApps` lists the exact Relay app IDs whose reports
should suggest this workspace. For example, set `"reportApps": ["browser"]`
on Relay's target for Browser issues. A match in several targets leaves the
choice open. Added folders can be mapped in the form itself.

For a local target, `startApps` lists other apps of yours that may start sessions
in this workspace without a click here, and stop the ones they started. For
example, `"startApps": ["relay-anki"]` lets the flashcard app relay-anki start a
session for a note you marked there. Use the exact name the app sends. Such a
session never starts in a mode that skips approvals. To withdraw the permission,
remove the name and restart this app. The app can then no longer stop its
sessions either, but you still can on the screen. The list is not a security
boundary: any program running as your user can already call this app
([details](api.md#starts-from-another-app)).

## Devices

A device is another machine with workspaces on it: a laptop, a workstation or a robot. The agents, their
sign-ins and their conversations stay on this server; on the device, Codex's own executor
(`codex-exec-server`) reads, writes and runs commands in the workspace. The design and its limits are in
[remote devices](remote-devices.md). Only Codex runs on a device so far, and only Linux and macOS on x86-64 or
ARM64 devices.

`devices.json` lists them (copy `devices.example.json`):

```json
[{ "id": "robot-01", "name": "Robot 01", "ssh": "robot-01", "agents": ["codex"] }]
```

- `id`: lowercase letters, digits and `-`; not `local`, which is this computer.
- `ssh`: a host alias from `~/.ssh/config`, or `user@host`. Put ports, keys and jump hosts in the SSH
  config. The app runs `ssh` with its own fixed options (no forwarding, no agent, no terminal, batch mode)
  and accepts only a host key already in `known_hosts`: connect once by hand (`ssh robot-01 true`) and check
  the fingerprint before adding a device.
- `agents`: what may run there; only `codex` for now, which is also the switch for remote Codex. Without it
  the device's workspaces are only browsed.

A target on a device names it with `device`; its `directory` is a path on that device, and its `agents` are
among the device's (empty for a workspace only browsed, which Relay is then not offered):

```json
{ "id": "robot-arm", "name": "Robot arm", "description": "Arm firmware", "directory": "/home/robot/ws",
  "agents": ["codex"], "device": "robot-01" }
```

The device needs `sh`, `git` and `sha256sum` (or `shasum`), and nothing from Codex: no sign-in, no Node.
The first connection copies Codex's executor into `~/.cache/relay-coding/codex-exec-server/` there, of the
same version as this server's Codex (a standalone install, the one `codex` resolves to). A device of this
server's own platform gets the executor from that install; for another, put the same release's
`bin/codex-exec-server` (and, for Linux, `codex-resources/bwrap`) in
`data/workers/<version>/<target>/`, for example `data/workers/0.177.3/aarch64-unknown-linux-musl/`. The
screen names the missing folder. A Codex update copies the new executor at the next connection. That folder,
and each folder above it up to and including the home folder, must be the user's own and closed to others'
writes. Where the user's umask is `002` (user private groups), an existing `~/.cache` is often group-writable:
`chmod go-w ~/.cache` on the device. The first copy is about 78 MB (Codex 0.177.3 for Linux x86_64), which
takes minutes over a slow link.

A Windows machine is not a device yet, but its WSL can be one: a Linux device reached through the machine's
own OpenSSH. Install `openssh-server` in the WSL distribution with its `ssh` units masked (nothing listens),
and a root-owned script there that runs `mkdir -p /run/sshd` and then `/usr/sbin/sshd -i` with key sign-in
only, for that user only and no forwarding. Put this server's key in the WSL user's `authorized_keys`, then
give the device an alias in `~/.ssh/config` whose `ProxyCommand` is `ssh <windows-alias> "wsl.exe -u root -e
<that script>"`, with `HostKeyAlias` and `User` set, and its host key (read over the Windows connection) in
`known_hosts`. Windows OpenSSH then starts WSL's `sshd` for each connection.

Codex for a device runs as a private `codex app-server` of this app's own, with the user's Codex home and
sign-in and the device's executor as its only environment. Nothing of Codex's settings that would run on this
server goes with it: MCP servers, plugins, hooks, notify, apps and browser or computer use are switched off
there, and a conversation is refused while Codex still reports one on (see the
[decision](remote-devices.md)). A `~/.codex/environments.toml` would override that, so remote Codex refuses to
start while one exists. At a conversation's start Codex may record its folder as a trusted project in
`~/.codex/config.toml` (`projects."<path>".trust_level`), from this server's disk. So a device folder whose path
also exists on this server, or lies in a Git repository (or another project) here, is refused, a `.git` in any
folder above it up to the root included (a home folder kept in Git, say): give the device's workspace a path
this server does not have.

## Add the app to Relay

Add this entry to Relay's apps file and restart Relay. For a remote client, set
`browserUrl` and `CODING_BROWSER_URL` to this app's origin as reached from that
device, and include the client's Relay origin in `RELAY_ALLOWED_ORIGINS`.

```json
[{ "id": "coding", "name": "Coding sessions", "serverUrl": "http://127.0.0.1:3263" }]
```

For the optional report form, add `"reportHandler": true` to this entry in
Relay. This gives Coding access to the report you choose to send, including
its recording and screenshot. Only local workspaces accept report files.

## Reading copy for Relay's trial

For the trial of Relay's assistant, a second, small server lets Relay read your sessions: what needs you, what runs,
and the messages of one session ([the operations](api.md#reading-operations)). Your sessions' text goes to the
provider of Relay's chat when you ask about them. Start it while Coding runs:

```sh
npm run reading-copy -- start --data data
```

Stop it with:

```sh
npm run reading-copy -- stop
```

| Option | Meaning |
| --- | --- |
| `--data` | Coding's data folder (`CODING_DATA_DIR`). The copy reads only the list of hidden workspaces there. |
| `--app` | Coding's address on this computer; `http://127.0.0.1:3263` by default |
| `--port` | The copy's own port; `3273` by default |
| `--own` | The copy's own folder, for its one run file; `data-reading-copy/` by default. Give it to `stop` too. |

Coding and the copy must be the same build. After an update, restart Coding, then stop and start the copy. Otherwise
the copy answers only that the versions differ.

The copy asks Coding for what an open screen also reads, and never counts as your being here, so **While you were away**
stays as it was. It writes nothing but its run file. Coding itself may save the same notes that it saves for an open
screen. It answers only on this computer and refuses every request from a page in a browser. While Coding is
stopped, it answers nothing.

If it says that it cannot say which workspaces are hidden, look at the list of hidden workspaces in Coding. A damaged
`graph-hidden.json` causes this, and so does an entry for a folder that is no longer a workspace of its own.

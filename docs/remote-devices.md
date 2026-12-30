# Remote devices: architecture decision

Status: accepted, 2026-12-15. Settings are in [setup](setup.md#devices), routes in [api](api.md),
behaviour in [using](using.md#remote-devices), checks in [development](development.md#remote-devices).

## The goal

One Relay Coding server keeps the agents, their sign-ins, their conversations and the screen. Other machines
(a MacBook, a Windows workstation, robots running Linux on ARM64) hold the code. An agent working for a
workspace on such a machine reads, edits, searches and runs commands *there*, and the user reviews files
and Git changes from the same screen.

## What was considered

| Option | What it is | Verdict |
|---|---|---|
| Codex `environment/add` on the shared daemon | Register the device's `codex-exec-server` with the one app-server every Codex program shares | **Rejected.** Codex 0.177.3 keeps one environment registry per app-server process (`app-server/src/lib.rs`), has no remove call, and gives *every* registered environment to any thread started or resumed without an explicit list (`EnvironmentManager::default_environment_ids`, `exec-server/src/environment.rs:388`). A robot added for one conversation would appear in the user's other Codex threads, in the Codex app and CLI too. It is lost on a daemon restart, and it reconfigures a daemon this app promised never to configure. |
| `thread/environment/attach` | Attach an environment to a thread | Refused for any connection but the app-server's own stdio host (`message_processor.rs:1620`). |
| An adapter that speaks Codex's exec protocol to our own worker (what AstralOps does) | Translate Codex's process and file calls to a custom helper | Rejected for now: reimplements the executor, its sandbox and its recovery, against an experimental protocol. AstralOps' own audit lists 38 problems found that way. |
| **A private Codex app-server per device, with `CODEX_EXEC_SERVER_URL`** | `codex app-server` on stdio, started by this app, whose only environment is the device | **Chosen for Codex.** Upstream's own variable: when it is set the app-server registers that executor as `remote`, makes it the default, and registers **no local environment** (`exec-server/src/environment_provider.rs`). Its threads still live in the user's `CODEX_HOME`, so they keep the user's sign-in and appear in the sidebar as before. |
| Pi's `pi-env` daemon (MIT, prebuilt daemons for 8 platforms) | A general remote file and process daemon | Kept as the reference and the fallback worker. Its npm package pulls a large dependency tree, and it would be a second remote binary beside Codex's executor. |
| SSH-only tools (ssh-mcp) | One `ssh` per operation | Rejected as the core: no streaming, no cancellation, no PTY, a connection per call. |
| Claude Code with remote MCP tools (remote-claude, cc-remote) | Local `claude`, native tools removed by a `--settings` deny list, a remote MCP server | The path for Claude Code later (phase 3). Not built. |

## The decision

**One remote binary: Codex's own `codex-exec-server`.** It ships in every Codex standalone release beside
`codex` (`codex-package.json` names it as `execServer`), for Linux x86-64 and ARM64 (static musl, with a
bundled `bwrap` for its sandbox), macOS and Windows. It speaks newline-delimited JSON-RPC on standard input
and output (`--listen stdio`), so it needs no port, no listener and no credentials on the device. This app
uses it twice:

1. **As the device's file and Git worker** (`src/remote/`): directory listings, bounded text reads (its
   `fs/*` calls with symbolic links never followed), and `git` run with an argument list (`process/start`).
   The code browser and the Git review read a remote worktree through it, by the same code as a local one:
   a workspace's reads go to its host (`WorkspaceHost`, `src/workspace-host.ts`), this computer or the
   device, and the browser's rules (`src/code-browser.ts`) run over that machine's own file system.
   A file link in a reply is plain text for a conversation on a device: the viewer takes files of up to 32 MiB,
   and the worker answers at most about 6 MiB.
2. **As the executor of remote Codex conversations** (`src/codex/codex-remote.ts`): a private
   `codex app-server` for the device gets `CODEX_EXEC_SERVER_URL=ws://127.0.0.1:<port>/<secret>`, a
   WebSocket this app serves on loopback and bridges, message for message, to a `codex-exec-server` it
   starts on the device over SSH. Codex's shell, `apply_patch`, unified exec, image reads and AGENTS.md
   loading then happen on the device (read in the 0.177.3 source, not yet run against a real device).

**The worker matches the main server's Codex.** Its version and target come from the local Codex package.
For a device of the same target the binary is taken from that package; for another target it is taken from
`<data>/workers/<version>/<target>/`, where the user puts the files of Codex's release for it. Upload goes
over SSH standard input into `~/.cache/relay-coding/codex-exec-server/<version>-<target>-<sha>/`, and each
file's SHA-256 (the executor's, and for Linux that of the `bwrap` beside it, which then runs every command
there) is checked on the device before it is moved into place and before every start. That folder, and each
folder above it up to the home folder, must be the user's own and closed to others' writes, checked at the
copy and at every start, so no other user of the device can swap a file between its check and its start.
The executor's own answer to `initialize` must name that version or `0.0.0`, which Codex 0.177.3's standalone
build reports (seen on a real device); the SHA-256 check is what ties the file to the main server's Codex.

**SSH is the user's own OpenSSH.** A device names an alias from `~/.ssh/config` (or `user@host`), never
from the browser. Every connection is `ssh -T -x -a` with `BatchMode=yes`, `StrictHostKeyChecking=yes`,
`UpdateHostKeys=no`, `VerifyHostKeyDNS=no`, no forwarding or tunnel, no control master,
`RemoteCommand=none`. A host key that is not already in the user's `known_hosts` is never accepted: the
device shows *Host key not verified* until the user connects once by hand and checks the fingerprint. Private keys stay with OpenSSH and the user's agent.

**Identity.** A device has an id (`local` is this computer). Targets keep their ids; a target on a device
names it (`"device": "robot-01"`), so existing targets are unchanged and still on `local`. A remote worktree
is identified as `robot-01:/home/robot/ws` (a *place key*, `src/devices.ts`) everywhere the server and screen
pass folders, so a remote path can never equal a local one (a local folder always starts with `/`) or one on
another device. A remote Codex conversation's device is recorded by this app when Codex names the thread,
before its first turn (`data/remote-conversations.json`, `DeviceBindings` in `src/store.ts`); Codex's rollout
records the folder but not the device. Every later send, stop, settings change and approval goes to that
device's app-server (`createCodexes`), never to the shared daemon, and a conversation whose device is no longer
configured or cannot be reached is refused rather than run elsewhere.

The device's app-server initializes as the client `relay_coding_sessions_device`, which Codex records as the
rollout's `originator`. A rollout alone so shows that a conversation ran on a device: this app refuses to act
on one it has no binding for (a lost data folder), and the coding mailbox, which delivers through the shared
daemon, refuses every such conversation.

**Fail closed.** No local environment exists in a device's app-server, and every new thread and every turn
names the device's environment explicitly. A `CODEX_HOME/environments.toml` (which would replace the
variable) refuses to start a device's app-server. It runs in an empty folder of this app's own, with the
user's environment as their own programs get it: no setting of this app's, no launcher marker and no `CODEX_`
variable but `CODEX_HOME` (so no other `CODEX_EXEC_SERVER*`, Noise mode included, and no
`CODEX_INTERNAL_ORIGINATOR_OVERRIDE`, which would hide the device client's originator).

**Nothing of the main server's Codex settings runs for it.** `-c` overrides merge table by table, so
`mcp_servers={}` would remove nothing. A device's app-server runs in an empty folder of this app's own under
`$XDG_RUNTIME_DIR` (else the system's temporary folder), `relay-coding-codex-<uid>`, outside any project (the
data folder may be in one): made again at each start if it is gone, and used only while it is a folder of the
user's alone. It starts with Codex's features that run or reach something of the main server's switched off
(`plugins`, `hooks`, `apps`, `skill_mcp_dependency_install`, `browser_use`, `computer_use`, `in_app_browser`),
`notify=[]`, and each MCP server of the user's settings disabled by name
(`mcp_servers={"<name>"={enabled=false},…}`): the names the `[mcp_servers.<name>]` tables of
`$CODEX_HOME/config.toml` give (read only, by this app) from the first start, and any other Codex names in
`config/read` (a managed setting, say) from a second. Before every `thread/start`, `thread/resume` and
`turn/start` it asks `config/read` for the conversation's folder and `experimentalFeature/list` for the
features as Codex resolved them (its profile and older names included); both start nothing, unlike
`mcpServerStatus/list`. It refuses, with nothing sent, while any MCP server, any of those features (or one
Codex does not list), `notify` or a project's `.codex` settings on the main server at that path is on, and
when an answer is not in the form Codex 0.177.3 gives. A server added to the user's settings since the start,
or settings Codex can no longer read (a server disabled at the start and removed since), also ends the
app-server once none of its conversations is in a turn or being sent (ending it ends their turns, which only
the user's Stop does), so the next action starts one from the settings as they are. A check that fails refuses
the action, which was not sent. A Codex WebSocket that closes lets go of a link it held for being slow first.
A start or send first connects the device's worker (host key, sign-in and the worker's build are checked) and
is refused, with nothing sent, when that fails. A message whose answer did not come is reported as unconfirmed
and never sent again. Attachments are refused for remote conversations (their staged paths are on the main
server).

**A device folder that is also a folder here is refused.** Codex reads a project's settings, and at
`thread/start` records the project's trust in the user's `config.toml` (`projects."<path>".trust_level`, for
the Git checkout around the folder, else the folder), from the main server's disk. A device folder whose path
exists on the main server, or lies under a folder there, at any depth up to the root as Codex looks, with a
project marker (`.git`, or Codex's `project_root_markers`), would make Codex trust and read the main server's
copy, so it is refused before `thread/start` and every later turn, with a message saying why. For a folder
that passes, Codex may still write a trust entry for a path that does not exist here.

## Where this departs from the earlier rules

`AGENTS.md` said a Codex conversation is reached only through the shared app-server. Remote conversations
now go through a private app-server per device, started only by the user's start, send, stop, answer or
setting for a conversation on that device; local conversations are unchanged. The shared daemon is not
told about devices.

## Network

Model traffic leaves from the main server: the private app-server holds the provider connection. Commands
the agent runs on a device use the device's own network; SSH carries no outbound traffic. Codex's default
modes run commands in its sandbox with network access off, so a command that needs the network asks for
approval. Routing such traffic through the main server (an HTTP CONNECT proxy reached by an SSH reverse
forward, set as the proxy of commands, with direct access blocked by the sandbox, failing closed) is
designed, not built; Codex's executor already carries a managed network proxy in `process/start`, which is
the place to attach it. Local robot networks (ROS 2 DDS, rosbridge) stay untouched: the worker changes no
host networking.

## Lifecycle

Nothing connects to a device until the user opens one of its workspaces or acts on one of its
conversations; the sidebar uses the last listing. The file worker's SSH connection closes after five quiet
minutes. A device's app-server, its loopback bridge and its executor's SSH connection stay while the server
runs once a conversation there was started, sent to or changed. A failed connection is not retried until
the user's next action: once a link to the executor could not be opened, or ended before the executor said
anything, the bridge refuses Codex's reconnections until then. While Codex is behind in reading, the bridge
stops reading the device's link (above 4 MiB waiting, again below 1 MiB).

## What is not built yet

- Claude Code and Antigravity on devices (refused when configured). Claude Code's route is a `--settings`
  deny list of its file and shell tools plus a remote MCP server; it needs proof that the deny list reaches
  subagents and survives `--resume` of a background session.
- The terminal on a device, Windows devices, and downloading Codex's release for another target.
- A screen to add devices or trust a host key; devices come from `devices.json`.
- The network gateway above, and read-only robot diagnostics.
- Closing a device's idle app-server, and a sidebar status refresh for devices (the status shows what the
  last action found).
- Approvals a Codex subagent asks for. As on this computer, a subagent's thread is not listed, so its approval
  is not shown and Codex waits until the user stops the turn; on a device, an answer to one would reach this
  computer's client, which holds nothing for it, and is refused.
- Paged folder listings: the executor answers a folder in one message, and one over the link's 8 MiB line
  bound (roughly 100,000 entries) closes the connection, so the device shows disconnected until the next
  action instead of a truncated listing.

## Upstream interfaces this depends on

All experimental in Codex 0.177.3: `CODEX_EXEC_SERVER_URL` (called the legacy path in
`environment.rs`, still the default provider), the exec-server's stdio protocol, and the `environments`
fields of `thread/start` and `turn/start` (on since about 0.124; this app already opts into
`experimentalApi`). A Codex update re-deploys the matching worker on the next connection. A program's output
is read by the executor's numbering (`nextSeq` the first number not yet read; each output chunk, the exit and the
close take one), and a closed program whose numbers outrun the chunks read lost output from the executor's
1 MiB buffer: it is refused, or for a search kept only up to the first gap.

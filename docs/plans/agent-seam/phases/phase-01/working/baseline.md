# Agent seam: slice 1 baseline

Working note for the [agent seam refactor](../../../master-plan.md), deleted when
the plan closes. Every test named here passes on commit `60b30f0`, the last commit
of slice 1's tests; slices 2 and 3 must keep them passing unedited. The counts and
names below are the runners' own output, written by a script; only the pin list was
written by hand. Everything is verified only against the stand-ins.

## Runs on `60b30f0`

`npm test`:

- tests 162
- pass 162
- fail 0
- cancelled 0
- skipped 0
- todo 0
- duration_ms 42271.384306

`npm run check`: exit code 0, 0 type errors.

`python3 tools/check_structure.py`: Structure follows the map.

`npm run test:browser`, one run:

- tests 42
- pass 42
- fail 0
- cancelled 0
- skipped 0
- todo 0
- duration_ms 26961.152392

## Pin list

Each item of the target design's pin list, and the test that pins it, through
HTTP against the stand-in `claude` command, its hook socket and the stand-in
Codex daemon. "new" tests came with slice 1.

### Part A

| Item | Test file: test name | |
|---|---|---|
| Claude Code's whole `session`: idle, in a turn, at a prompt, in its terminal, stopped, saved model and effort, `lastUsed` with context use, listed name and namesakes, asking (`asked`), keep-running (on and greyed out), held permission request | `conversation-snapshot.test.ts`: a Claude Code snapshot's whole session in each state its list, its job and its hook give it | new |
| Codex's whole `session`: not followed (settled, running), followed (idle, running with Codex's turn start), approval on its step (with the blocks), open follow-up questions (with the blocks), a question before and after Not waiting, the model list | `conversation-snapshot.test.ts`: a Codex snapshot's whole session, whether this app's connection follows the conversation or not | new |
| A followed Codex conversation that Codex says is asking, with an unanswered question in its rollout, has no `asked` | `conversation-snapshot.test.ts`: a Codex snapshot offers its question to set aside only when nothing else asks, and a running turn's follow-ups do not make it wait | new |
| An unfollowed Codex conversation with an unanswered question and open follow-ups waits and asks, with no `asked` | the same test | new |
| An unfollowed Codex conversation with open follow-ups in a running turn is `running` with no `asking`, in its snapshot and its row | the same test | new |
| Codex's `session` when its model list fails | `conversation-snapshot.test.ts`: a Codex snapshot whose model list Codex cannot give offers no models | new |
| Row and page agree on status and `asking`, before and after Not waiting: Codex | `workspaces.test.ts`: Not waiting sets aside an abandoned Codex question until the conversation asks another | existing |
| The same: Claude Code | `workspaces.test.ts`: Not waiting sets aside a Claude Code reply that asks until its next reply | existing |
| The same, followed Codex and Codex follow-ups | `transcripts.test.ts`: a Codex conversation this app's connection follows takes Codex's own status in both its row and header; `conversation-actions.test.ts`: a Codex conversation's open follow-up question takes a reply in Codex's own form, or is set aside on dismissal | existing |
| A followed Codex row, quiet long, has `active: true` | `workspaces.test.ts`: a Codex row this app's connection follows is active however long it has been quiet, also while Codex says it is idle | new |
| Activity counts include conversations beyond the listed rows | `workspaces.test.ts`: activity counts sessions and conversations beyond the sidebar's recent rows | existing |
| The settings route refuses a model outside the picker with its 400 text, and takes `default` (pinned as no 400 before the conversation's lookup) | `claude-conversations.test.ts`: the Claude Code settings route takes only a model of Claude Code's picker, Default included, and refuses another with its reason | new |
| The same, `default` carried through the picker | `claude-conversations.test.ts`: Claude settings wake the same conversation without a prompt and change it in Claude Code's own picker | existing |
| `conversation-changed` for a saved-setting change | `claude-retention.test.ts`: a saved job's model and effort show in the header and refresh the open conversation | existing |
| `conversation-changed` for a held permission request | `claude-permissions.test.ts`: the screen shows a held request and answers it through the approvals route | existing |
| `conversation-changed` for a Codex status change | `transcripts.test.ts`: the update stream says a followed Codex conversation changed when Codex's status for it changes | new |

### Part B

| Item | Test file: test name | |
|---|---|---|
| The 30-row cutoff | `screen.test.ts`: the home screen lists recent sessions by project and last use, with only the fields it shows, and the agent never sees them | existing |
| A pinned conversation beyond it | `screen.test.ts`: sidebar pins survive the recent cutoff in both lists and stay scoped to the workspace | existing |
| The warning when Claude Code's list fails | `screen.test.ts`: when Claude Code cannot say which conversations run, the list warns, shows what it read, and drafts keep working; `workspaces.test.ts`: workspace roots survive a failed Claude Code list and show the rows they could read, with a warning | existing |
| Codex's indexed name and a change of it | `screen.test.ts`: a Codex conversation shows the latest name Codex's index gives it, in its row and its snapshot | new |
| Permission mode of a draft's Start and of **+**: Codex | `drafts.test.ts`: Start creates one Codex conversation in the configured folder and mode, and sends the edited text; a new session from + starts in an existing worktree, with the same outcomes as a draft's Start | existing |
| The same: Claude Code | `drafts.test.ts`: Claude Code starts its own background session in the folder, always with an explicit permission mode | existing |
| Every 400 text of both start forms | `drafts.test.ts`: both start forms refuse bad input with their reasons, and start nothing | new |
| The Claude Code choices body, and the 502 text when Codex's model list fails | `drafts.test.ts`: the + form's Claude Code choices, and Codex's reason when it cannot list its models | new |
| The Codex choices body | `drafts.test.ts`: a new session from + starts in an existing worktree, with the same outcomes as a draft's Start | existing |
| The 400s for an action sent to the wrong agent | `conversation-actions.test.ts`: an action that belongs to the other agent is refused with its reason, and reaches neither agent | new |
| The large body limit: Claude Code's messages route (a 373 KB body, over the 256 KiB screen limit, is taken) | `claude-attachments.test.ts`: Claude Code stores the attachment privately and sends its reference only to the selected worker | existing |
| The same: Codex's (a 32 MiB body reaches the message check; 50 MiB is over the limit) | `conversation-actions.test.ts`: invalid files are refused before any session action | existing |
| Relay's operations schema | `screen.test.ts`: Relay's operations take exactly these inputs | new |
| The `parseTargets` error texts (no route reads the targets file, so the test calls it) | `screen.test.ts`: a targets file is refused with a reason that names the target and what it lacks | new |

## Test names

The names `npm test` reports, sorted, from
`npm test 2>&1 | grep -E '^ *✔ ' | sed -E 's/^ *✔ //; s/ \([0-9.]+ms\)$//' | LC_ALL=C sort`.
`claude` and `codex` are the two subtests of "pages decoded in batches match
the whole-buffer reading across batch boundaries".

- + in an added folder starts in that folder or a worktree git reports for it, and lists its sessions
- Always allow is offered only when every suggested rule can be described
- Claude Code starts its own background session in the folder, always with an explicit permission mode
- Claude Code stores the attachment privately and sends its reference only to the selected worker
- Claude Code's switch notice is confirmed, and a worker that draws late is waited for
- Claude daemon keys are excluded by configured path and hard-link identity from text, search and diffs
- Claude settings wake the same conversation without a prompt and change it in Claude Code's own picker
- Codex weekly usage finds the user install when the service PATH omits it
- Not waiting sets aside a Claude Code reply that asks until its next reply
- Not waiting sets aside an abandoned Codex question until the conversation asks another
- Relay's operations take exactly these inputs
- Resume and send looks again at a job listed without a process, resumes a parked one, and sends only to the worker it confirmed
- Resume and send resumes a stopped Claude Code conversation without the message, then delivers only to its worker
- Resume runs a stopped Claude Code conversation under its own id without a message, and only a send delivers
- Resume says why Claude Code's list failed, and starts nothing
- Send restarts an idle worker left on an earlier Claude Code build, then delivers once to the worker the resume confirmed
- Start and Discard are refused unless they come from this app's own screen
- Start creates one Codex conversation in the configured folder and mode, and sends the edited text
- Start outcomes: a clear refusal keeps the draft, an unclear answer fails plainly
- a Claude Code header without a known model shows the model of the last reply, and never a sidechain's or a failed one's
- a Claude Code snapshot's whole session in each state its list, its job and its hook give it
- a Claude Code transcript reads as the screen's blocks: typed text, thinking, replies and one step per tool call
- a Codex approval the screen cannot show in full is refused at the route, and can still be denied
- a Codex conversation no Codex program has loads in the policy its rollout recorded, else its workspace's mode, and never a looser one
- a Codex conversation shows the latest name Codex's index gives it, in its row and its snapshot
- a Codex conversation this app's connection follows has one key in every workspace's listing
- a Codex conversation this app's connection follows takes Codex's own status in both its row and header
- a Codex conversation's open follow-up question takes a reply in Codex's own form, or is set aside on dismissal
- a Codex conversation's settings come from its rollout, and a change goes to Codex for the conversation
- a Codex message's files are saved privately and named by path, an image also sent as one
- a Codex reply's position is its completed item's, and the model's own copy of it changes nothing
- a Codex rollout is read from its completed items
- a Codex row this app's connection follows is active however long it has been quiet, also while Codex says it is idle
- a Codex send that ends before Codex was asked to take the message says it was not sent
- a Codex snapshot offers its question to set aside only when nothing else asks, and a running turn's follow-ups do not make it wait
- a Codex snapshot whose model list Codex cannot give offers no models
- a Codex snapshot's whole session, whether this app's connection follows the conversation or not
- a command Enter did not take is cleared, and a picker that opens after the host stopped waiting is closed
- a connection initializes, carries requests both ways, and reports Codex's own errors
- a conversation is read from its transcript, and a new line changes its snapshot and fires its watch
- a conversation snapshot has its header and blocks, and an unknown one is not found
- a daemon socket that another user could reach is refused before any connection
- a deleted daemon key stays excluded when its configured directory uses a symlink
- a draft an earlier build started in hapi shows as started, with no session to open
- a draft left starting by a stop is reported as failed when the store reopens
- a draft or a question in Claude Code's terminal stops the change before anything is typed
- a followed conversation's watches start in order, report its changes and stop when another is followed
- a held request is released with no answer when it ends, is superseded or is answered in Claude Code's own prompt
- a held request shows its tool, whole input and rules, and each answer reaches Claude Code as its decision
- a large change keeps only its line counts, quickly
- a large paste into a shell that is not reading keeps this server running, and too many keys are refused
- a live folder that fits no workspace lists the worktrees again at most once a minute
- a missing Claude daemon key leaves ordinary directory, text, search and diff reads usable
- a model or effort change goes through Claude Code's picker for the session only and leaves the attach closed
- a new session from + starts in an existing worktree, with the same outcomes as a draft's Start
- a pasted text and a prompt queued during a turn read as typed text
- a picker without its session-only action, or one that never confirms, is closed and changes nothing
- a quiet update stream sends a keep-alive comment, and a closed one takes no more follows
- a reader that falls behind loses no output
- a reading over a minute old answers at once while one new reading replaces it
- a recorded policy loads as recorded, or no looser, or is refused, and is named a mode only when it states exactly that mode
- a refused send is logged by conversation and outcome, without its text
- a reply answers the latest turn's question call, else its latest assistant line
- a request is held as everything it asks: a file change with its item's changes, a command that asks for more as all of it
- a request whose connection closes before the answer is unconfirmed, and the channel says it closed
- a result whose call is on an earlier page shows as an unnamed tool's finished step
- a rollout reads as typed text, replies and one step per tool call; the model's own copy of a reply is not read
- a running Claude Code background session is steered through its daemon's control socket
- a running Claude Code conversation shows the name other sessions reach it by, and the other running sessions under it
- a sandbox policy reads as its type, a profile as its type and whether it reads everything, and no settings give no policy
- a saved job's model and effort show in the header and refresh the open conversation
- a screen action from another site, or without JSON, reaches nothing
- a screenshot without a filename extension can use a Read reference when the path contains a quote
- a send is unconfirmed only when Codex took no answer to the message itself; any earlier failure sent nothing
- a send loads a conversation no Codex program has in the given mode, joins it once, and delivers the files by path
- a send to a Codex conversation loads it in Default, its workspace's mode here, when no Codex program has it, and delivers the text once
- a send to a loaded conversation joins it with its own settings, and one held by a Codex outside the daemon is named
- a settings change sends Codex the chosen model, effort or mode
- a shell that exits while its reader is behind still delivers all its output, resized or not
- a slash command's output is an event, a failed request an error shown once, and hapi's title tool the title it set
- a stale record from before a restart is offered for clearing, and only the user's confirmation removes it before resuming
- a start creates the conversation in the chosen mode and sends the first message, and says what is known when it fails
- a stop interrupts the turn in progress of a loaded conversation, and says one Codex's shared server does not have runs elsewhere
- a stopped Claude Code run keeps its transcript and a send leaves it stopped
- a targets file is refused with a reason that names the target and what it lacks
- a transcript watch that fails to start leaves the other watches for the next follow to stop
- a watch of a transcript that does not exist yet fires when it appears
- activity counts sessions and conversations beyond the sidebar's recent rows
- activity finds a worktree made after the workspace was listed, and skips missing folders
- an action that belongs to the other agent is refused with its reason, and reaches neither agent
- an added folder joins the workspace menu until removed, and Relay operations never see it
- an added non-git folder can be browsed and searched without a session
- an approval Codex asks a followed conversation shows on its step, and only the user's answer reaches Codex; stop interrupts
- an approval Codex asks is held by its call until the user answers it, another client does, or the connection closes
- an approval card shows what its host decided it asks, whole, or why it cannot, and never an undecided one
- an attach that Claude Code refuses says why
- an attach that ends after drawing any of the conversation answers a fixed phrase, with none of its text
- an old Codex question counts where the sidebar shows it, and not where newer rows hide it
- an unattached Codex question waits for its own output or turn end, even after the rollout ages
- an unreachable, missing or ambiguous Claude worker cannot start a replacement or take a message
- blank captions send the attachment alone, and blank text alone sends nothing
- both start forms refuse bad input with their reasons, and start nothing
- browser rejects other roots, traversal, Git metadata, links and cross-origin reads
- claude
- close ends the shell and the output quietly
- close kills a shell that ignores the hangup, even with keys waiting for it
- closing during a slow start leaves no watch, and a follow after closing starts none
- code browsing and both search scopes read one selected worktree without any agent calls
- codex
- conversation names persist per agent and leave the transcripts and agents alone
- each sidebar listing counts working and waiting sessions per workspace, by key only
- each worktree's uncommitted work is counted and listed against HEAD, untracked files included
- follows run one at a time, so the last one chosen during a slow start is the one watched
- history uses a stable transcript boundary and only serves the app origin
- invalid files are refused before any session action
- large and binary files are placeholders; search validates queries and reports bounded results
- lists targets without folders, and a draft is stored without starting anything
- no daemon is unavailable, and only a connection asked to start one starts it, in a scope of its own
- no process this server starts can reach an open shell's PTY: the server holds none
- one message's files share a folder and read back in order; a one-file message keeps the released format
- only the first model listing is waited for; a list ten minutes old is answered while a new one is read
- only this app's own host names are served
- pages decoded in batches match the whole-buffer reading across batch boundaries
- pending attachment sends stay deduplicated while other requests fill the send history
- pruning removes only this app's staged folders older than the retention period
- publishes the v2 manifest, operations and view described by the integration contract
- replacing an added root with a symlink cannot authorize its new destination
- requests mark their steps, name a result whose call is on an earlier page, and add a pending one last
- saved settings are read only for a matching job's plain file on a listed version
- settings load with their defaults
- sidebar pins survive the recent cutoff in both lists and stay scoped to the workspace
- subagents asking side by side are held in the order they came, and each thread's newer request replaces its older
- text Claude Code injects is left out, and so is its answer that no response was requested
- the + form's Claude Code choices, and Codex's reason when it cannot list its models
- the Changes routes refuse a worktree or file that git does not report
- the Claude Code settings route takes only a model of Claude Code's picker, Default included, and refuses another with its reason
- the app refuses unknown native formats, mismatched jobs and damaged pin data
- the conversation's status follows Codex's, and its turn's start while it works
- the folder browser lists only subfolders, from the home folder by default
- the home screen lists recent sessions by project and last use, with only the fields it shows, and the agent never sees them
- the hook answers nothing, at once, for a request this app does not hold
- the latest token count gives the context used, of the window it names or Codex's default
- the latest usage gives the context used, and a made-up model names no model
- the models come from a private app-server, every page, without the hidden ones
- the native idle setting preserves other pins, including concurrent updates, without waking either job
- the newest records give the settings as the policy Codex recorded, the turn's start, and the follow-up questions still open
- the screen checks the running build's version without reaching Claude Code or Codex
- the screen opens a shell only in a checked worktree, and closes it with its stream
- the screen shows a held request and answers it through the approvals route
- the screen's built files are kept for good, gzipped when the browser accepts it
- the server holds no PTY while a change runs
- the session-only key is read from the footer of the chosen value, so Enter goes only where it saves nothing
- the shell runs in the folder without the markers of whatever launched this server, in xterm's terminal type
- the shell starts as the user's, without this app's own settings in its environment
- the shell takes keys and sizes, and its own exit ends the output with the reason
- the update stream opens with ready and the id its follows go to, for this app's screen only
- the update stream says a followed Codex conversation changed when Codex's status for it changes
- unread positions follow readable replies for Claude Code and Codex
- weekly usage reads only the two account windows and shares concurrent reads
- weekly usage still reports Claude Code when Codex is unavailable
- when Claude Code cannot say which conversations run, the list warns, shows what it read, and drafts keep working
- workspace roots survive a failed Claude Code list and show the rows they could read, with a warning

# Development

See the [architecture map](architecture.md) for where code belongs.

## Antigravity attachments

The stand-in tests check staged file references, native media blocks, the caption and filenames in history,
and cleanup and retries after refusal or an uncertain send. The browser tests use the synthetic store.
Consumption by live agy and how it records a mixed-media prompt are unverified. The driver uses the
[ACP content formats](https://agentclientprotocol.com/protocol/v1/content) and the
[agy 1.5.27 media changes](https://antigravity.google/docs/changelog/?tab=cli).

## Checks

Install the repository's pre-commit hook once per clone with
`git config core.hooksPath tools/hooks`. It requires Python 3.8 or later and
checks staged files for imports that cross boundaries and for native forms
that Relay’s sandbox blocks. Large files get a note. Run
`python3 tools/check_structure.py` to check the working tree.

`npm test` runs the tests against a stand-in `claude` command, a stand-in Codex
app server and daemon socket, a stand-in `agy` (`tests/agy-stand-in.ts`, as `agy acp`, `agy models` and agy's `/usage`),
a stand-in `opencode` (`tests/opencode-stand-in.ts`), stand-in devices (`tests/remote-stand-in.ts`) and
synthetic agy and OpenCode stores; the terminal tests run a real `/bin/sh` in a temporary
folder. `npm run check` runs the type check. Both build the screen first. Both then run the coding mailbox's own
(`packages/coding-mailbox`, whose dependencies need `npm ci` there once): its tests, against the same stand-in
`claude` command and daemon (`tests/claude-stand-in.ts`) and Codex app-server, and its type check, which also checks
the app code it imports.

`npm run test:browser` runs the browser regressions in headless Chromium
against the same local stand-ins, with a stand-in shell that notes each process it starts. Install its
browser once with `npx playwright install chromium`. This separate suite covers
automatic discovery in ignored folders, standalone HTML editing, branching and reopening saved designs after file removal, **New design** from the canvas's file menu beside existing designs, held by an unsent comment and absent where versions cannot be saved, the menu's saved versions of a deleted design, the menu's notes for a list cut short and for a `.design/` that cannot be read, at computer and phone widths, also in a worktree on a stand-in device where bubblewrap runs (`tests/browser/design-versions.test.ts`, with worktree isolation, symlink refusal, archive limits and restart checks in `tests/design-versions.test.ts`),
Design opening the newest design full screen and its file menu, reuse after **Add to draft**, cache clearing on worktree changes, progress during a paused transfer, cancellation after a newer revision, recovery and Retry, large local HTML previews and downloads with scripts preserved but blocked in the canvas, a design with hundreds of animations at once shown at its end state without a graphics layer for each (at load, on a press, on a scroll timeline, with the file's own `!important` rules), a design with a few still moving, a theme change that fades hundreds of colours leaving motion on, no motion in frames without the app's script, dual viewports, native interactions, pan and zoom (buttons, a wheel zoom that keeps the point under the pointer, and a drag across a screen that pans instead of picking; a two-finger touch pinch and Safari's trackpad gesture events are not tested), isolated picking and inline comments sent to a chosen session without touching its draft (kept with the reason after a refused send, retried under the same request ID, **Resume and send** for a stopped Claude Code session, the way to Chat for a stale record, a file name's hidden characters shown, a late pick ignored, and the note and reason kept through a failed file check or an unavailable preview; the message route is answered by the test), with the open session preselected and a recent list with search that long titles do not widen (`tests/browser/design-canvas.test.ts`),
the Design list, sandbox isolation, responsive previews, file refresh and unsent design drafts (`tests/browser/design.test.ts`),
**Annotate** on a composer's attached picture: no **Annotate** for a text file, **Cancel** keeping the picture, a drawn line and a placed note turned into `<name>-annotated.png` of the same size with their colours at their places, and reopening it with its marks undoable (`tests/browser/annotate-attachment.test.ts`, with a mouse; drawing by touch or pen, the **+** form's tray, Escape, the dark ink on yellow and white notes, a long note's wrapping, a large picture's scaling and a marked-up PNG refused by the limits are not tested),
selection-to-draft, search navigation, read-only input, resize, deployment restoration,
terminal lifetime, composer attachments, an unsent draft kept per conversation in this browser, across another session, a send still out (also cut off by a reload), a reload, a day's expiry, a failed Claude Code list and its conversation stopping (`tests/browser/composer-drafts.test.ts`; the record's rules, with a stand-in `localStorage`, in `tests/composer-drafts.test.ts` in the default suite), resuming (with and without sending) a stopped Claude Code conversation, opening a Claude Code conversation whose
transcript appears after the session starts, naming one from **+**, the **+** form opening with the last started model and effort in another workspace and browser, and a choice of Default sending no model, picking the agent from the **+** form's cards, its **Attach** keeping the files when you switch between Claude Code, Codex and Antigravity, and sending them with a request to Codex, stopping another session listed under its name,
a Claude Code session's model and thinking effort in the header (`tests/browser/claude-settings.test.ts`),
an Antigravity conversation's **Model** and **Effort** menus, in the **+** form and the composer, an effort change
and a model change that keeps or changes the effort, **Keep Antigravity’s current model** taking the **Effort** menu away, the composer's menu filled in once a list read after the page arrives, and the composer's settings note (`tests/browser/antigravity-settings.test.ts`, against the stand-in `agy`),
queueing and removing Antigravity messages across reloads while a question waits (only the stand-in and synthetic store, including the assumed `end_turn` result),
an Antigravity question answered from its card with a chosen option in Default and Always proceed, a typed answer
refused when the question takes only its options, and **Dismiss** (`tests/browser/antigravity-questions.test.ts`, against the
stand-in `agy` and a question shaped as hapi's 1.5.3 recording),
typing in the open workspace menu: the search in the picker's place with nothing moving, a typo, the arrow keys, **Enter**, **Esc** and a click, removing a match, the folder chooser when nothing matches, and a phone's search button (`tests/browser/workspace-search.test.ts`, in Chromium; what matches and its order in `tests/workspace-search.test.ts` in the default suite; an input method, a real phone's keyboard and WebKit are not tested),
@ mentions in a Claude Code conversation's composer: no list for an @ inside a word, this workspace's other sessions, **Esc** keeping the text, a query's matches with other workspaces' under their name, **Tab** to every workspace grouped by its name, clicks from another workspace, **×** on a name that starts a longer one, mentions kept across another session, and the exact text and reference block (workspace name and branch) the stand-in daemon receives, with the mentions gone after the send (`tests/browser/mention-session.test.ts`; the draft record's typed text and message in `tests/composer-drafts.test.ts`; the agent then calling the coding mailbox is not exercised here, and a session on another device showing greyed out is checked only through the listing's `onDevice` flag in `tests/workspaces.test.ts`),
a phone's folded header and composer, with **Reply** for a Claude Code question, and a right swipe opening the sidebar from tool-call rows, an unscrolled code block and along a slant, but not from a code block scrolled sideways, a `touch-action: none` surface or a vertical scroll, and a vertical swipe the browser does not pan (forced with `touch-action: pan-x`) scrolled by the screen with a `conversation.swipe` note, but not a swipe the browser scrolled, a short drag, a sideways swipe, one past the conversation's end or one over a box inside it that scrolls the same way (`tests/browser/phone-layout.test.ts`, synthetic touch events in a parent page styled like Relay's Android host page; not tried on a real phone, and the Android freeze it works around was not reproduced: headless Chromium kept scrolling after the sidebar, the design canvas, the composer and viewport resizes),
the session header's title as the rename control (Enter, Escape, leaving the field, an unchanged name sending nothing, and synthetic Enter events during input method composition in a sandboxed frame), its details card and its copy button's text (`tests/browser/code-browser.test.ts`, `tests/browser/phone-layout.test.ts`),
the **Terminal** layout opening the worktree's one shell only when chosen, kept by **Code only**, offering it instead of opening one after another worktree is chosen in the sidebar or the workspace picker, after All projects, on coming back and after a deployment reload, each shell in its worktree's folder, **Open a new shell** after `exit`, **Files** keeping the layout, a file opened from the sidebar's explorer or search showing in **Code only**, and **Code only** with no worktree (`tests/browser/terminal-layout.test.ts`),
a Claude Code tool permission request's card, its input shown as text, and **Approve** (`tests/browser/claude-answers.test.ts`),
an approval card showing what it asks whole, a pending change open however long, and only **Deny** for one it cannot show (`tests/browser/code-browser.test.ts`, with canned snapshots),
and the Weekly usage panel reading while the sidebar shows, its closed one-row summary per platform (Antigravity's most used group, the percentage left, its bar with the past 24 hours' segment, and the time to the reset and the past 24 hours' use in the tooltip; the chevron up while closed), the open panel naming the past 24 hours' use under a bar, a bar filling to both its parts and then draining (their widths at set times of the animation) and none of it moving with reduced motion, keeping its reading, also when the server does not answer, asking again soon after
an `updating` answer, and drawing every account the reading has, one row per platform with its mark, Antigravity with one meter per group (with canned
`/api/usage` answers, Antigravity's **Checking…** row included; the server's shared reading, agy's `/usage` read at
most once a minute in a slot of its own that no answer waits for, a held agy delaying nothing, and a read that never
ends (failed after 20 seconds, logged, holding back no other account, the next one recovering) are tested in
`tests/usage.test.ts`, and its parsing against the stand-in `agy` in `tests/antigravity-models.test.ts`),
the graph of all projects (`tests/browser/graph.test.ts`, over the synthetic projects of `graph-scene.ts`): a session's
Summary and Chat, an unsent message kept over closing, switching and a deployment refresh, unsent answers kept over closing, answering, dismissing,
a failed answer that comes back and repeats its request on the next press, **Open** and **Mark as finished** on the card about quiet sessions, a permission request approved on its card (Codex and Antigravity approvals on a card are not tested, a follow-up question only over a made-up snapshot), a failed Stop, a start that answers while a panel is open, a line's messages by keyboard, the terminal kept under the graph, a phone's sheet, a failed graph request or
script, a slow count, no motion under reduced motion or on a hidden page, a ring that turns around each session and orchestrator that runs until it stops, is out of the view or, on a phone, lies under a panel (on a computer and a phone), and a conversation Relay opens (where things stand is tested in `tests/graph-layout.test.ts`, and the view without a page in `tests/graph-camera.test.ts`); its map (`graph-map.test.ts`): a line between projects that fades with its light, goes and comes back while the page stays open, and one that is due or failed and stays, several that each take the pointer on their own stroke and make room without a jump, one that stays while its session changes projects, on a computer and a phone, a session that travels to the queue and home while the others stay, a view the user moved kept over a new reading and Workspace, **Show all**, edge labels, a drag that starts on a session, a held press that moves nothing from under the pointer (also run by hand in Playwright's WebKit, not in the Mac app), the room made for a panel and given back, the keyboard's place when a session moves or leaves, changes that come during a movement, no frames at rest and no movement under reduced motion, the colour of the light on a line that waits, a made-up touch drag and pinch, a queue that stays while the mailbox cannot be read, and what the zoom hides and shows; its bar (`graph-bar.test.ts`): every workspace in one place and as many names as fit whole, also beside a panel, the list by mouse and keyboard, the search for one of each kind on a computer (keyboard) and a phone (touch), a second workspace of one repository, a hidden one with **Undo**, no match, **/** typed in a message, a drag out of the list by mouse and by a made-up touch that otherwise scrolls it, the place of one that comes down, and a mailbox that cannot be read (that a real phone shows its keyboard after the magnifier, and how a real finger drags, is not verified); projects that go to the bar and come from it (`graph-rest.test.ts`), on a computer and a phone: a project that rises from its place with its session after it and goes back, turned round on its way, with reduced motion and with a mailbox that cannot be read, a panel with typed text and the keyboard's place over both ways, a view of the user's that stays, everything at rest, what a phone's user reads while one comes up above it, the bar of a finished session, and a hidden workspace (which projects rest is tested in `tests/session-graph.test.ts`; how it looks on a real phone, also while a finger scrolls, is not verified); moving a project (`graph-drag.test.ts`): up and down with the mouse, its place where it was dropped, a reload, a restart and a second screen, Escape, a drop that changes nothing, one that has to stay, a failed save, a project that starts to ask meanwhile, a held press, the map's own drag from a session, the panel's button on a computer and a phone, and a made-up touch drag with a second finger (both mouse drags were also run by hand in Playwright's WebKit, not in the Mac app; which projects stand where is tested in `tests/session-graph.test.ts`); the list **For you** (`for-you.test.ts`), on a computer and a phone: one decision at a time, a title that is a whole prompt, Undo, two answers held at once, a page hidden, reloaded or closed within the 5 seconds, two pages that answer one decision, **Later** and **Dismiss** (what is one decision and in which order is tested in `tests/for-you.test.ts`, and when an answer may go in `tests/decisions.test.ts` and `tests/graph-routes.test.ts`; whether Relay's frame counts as hidden when Relay shows something else is not verified: if it does not, a press still goes after its 5 seconds); its answers (`graph-answers.test.ts`): long texts shown whole, one draft for a card, Chat and Workspace, words from before a question and mentions, grouped answers left and found again in Workspace, a follow-up under an approval, an approval that takes the place of one just given, a card that arrives in Summary or Chat, a draft kept over a stop, the second without clicks after a card leaves, and a card's answer finished on a phone at two heights, with the conversation in sight under two questions; its views (`graph-views.test.ts`): what Relay presents from the graph with a terminal open, the keyboard's place after the switch, a reload over a request that can no longer be read, and the width where the phone's layout starts; its hide-after setting (`graph-hide-after.test.ts`): changed on a computer and a phone, by keyboard, refused numbers, a failed save and the empty graph; its hidden workspaces (`graph-hidden-workspaces.test.ts`): several hidden and shown in a row on a computer and a phone, what waits in them, a failed save, all hidden, the keyboard, and a slow reading that must not turn a press back,
its message box on a phone (`graph-phone-box.test.ts`): one draft with files in Summary, Chat and Workspace, one send while the user changes tabs, which field answers a question, the messages of an ask whole before the press, both sessions, and the box and Chat at 390 and 320 px with a keyboard's room taken, by a smaller window (a real phone's keyboard is not verified: Chrome on Android makes the page smaller for it when this app is opened by itself, Safari does not, and inside Relay that is up to Relay's own page),
the panel's model and thinking effort line (`graph-model.test.ts`): each agent, known and unknown values, a Claude Code Default with and without a reply, Summary and Chat, on a computer and a 320 px phone, and a long name; stand-ins only, saved Claude Code choices on Linux only (the words are tested in `tests/ui.test.ts`; that Claude Code writes `effort` on a reply's line was seen in transcripts of 2.1.358 only),
asking another project (`project-ask.test.ts`): both messages and **Keep it** word for word, a refusal of each, an unknown outcome, reloads between the steps, two screens at once, a stopped orchestrator, a project without one, an unmatched name, no request without a press, **Ask a project** (with a message box that closed meanwhile and a second screen with the same words) and a phone (that a real orchestrator starts just one session on this message, and that a real session then takes the need out of its status, is not verified; the rules are in `tests/project-asks.test.ts`),
a shared feature (`shared-feature.test.ts`): both halves, one message to each with a failed one sent again after closing, a reload and a session that joins, a panel closed during a send, three halves on a phone and a hidden one (two tabs over one record are tested in `tests/group-message.test.ts`),
**Mark as finished** (`graph-finish.test.ts`): the second press for a session that asks, leaving before the server answered, Undo with its question, a refusal with its reason, a session that needs another project, and where it is not offered;
**New session** (`graph-new.test.ts`): a start with every choice, one start for two presses, the project menu by keyboard and with typos, a request that goes along, Escape and Tab, trust and a failed start in the sandboxed frame, a start that goes on after closing, and a phone's sheet with a mode that skips approvals and Codex's title request (that a real agent starts from it is not verified; the start is the **+** form's);
the weekly usage in its header (`graph-usage.test.ts`): each account's figure and color, one read for the sidebar and the header, the panel by pointer and keyboard, an account that is unknown or still checked, a failed first read, and a phone's one row;
the recap of an absence (`away.test.ts`): opened by itself on one of two screens on a computer and on a phone, its sections, the way back from **You** and to a session's plain facts, a page that stayed open over the absence with a session or a form, and what Relay presents as it opens (what counts as an absence is tested in `tests/visits.test.ts`, and what counts as a change in `tests/session-graph.test.ts`; that Relay hides its frame on each device when the app is out of sight, which decides when the user counts as away, is not verified),
the card and the bar on the graph (`graph-note.test.ts`): a new decision once, with Undo, on a computer and on a phone, an approval with buttons only when its whole request shows, the bright sessions and the setting,
an orchestrator (`orchestrator.test.ts`): **Hand over** from the press to the old session's stop, a button that comes under the pointer, the choices above the button, each saved at once (with a save under way, one picked meanwhile, a refused one, another agent, and a saved model that is no longer listed), a phone's width, a start from a ring with the folder's trust, a quiet project in the bar, unsaved changes that hold every press that leads to a start and outlast a handover that begins by itself and a new deployment, the first start's form while the mailbox cannot be read, a mode changed elsewhere and the error that goes later, and on a phone a late handover with **Start fresh** in a mode that skips approvals (what is offered after the other failures is tested in `tests/orchestrator.test.ts`, and the words for it in `tests/takeover-words.test.ts`),
and the update stream: one per shown screen, none for a hidden one, a fifth screen that still loads at once
while four show conversations, and a screen that reads what it shows again when its stream comes after its first
reads or when it is shown again (`tests/browser/update-stream.test.ts`),
and Relay bug-recording activity (`relay.recording` and `relay.activity`) staying off until an authenticated host enables it, emitting only bounded app constants without `context` or user data across successes, failures and rejected presentations, and stopping again on `recording: false`, a failure that began before recording being reported once it is on, and a note whose field is not a fixed identifier being dropped (`tests/browser/relay-activity.test.ts`; the bridge protocol rules and static constant checks also run in `tests/relay-activity.test.ts` in the default suite),
and the answer to Relay's `relay.checkScreen` on ordinary pages, with a Terminal open, with a password field and with a frame that cannot be read (`tests/browser/screen-check.test.ts`; who gets an answer, and the no while a presentation is pending, in `tests/relay-activity.test.ts`). A page stands in for Relay: no picture taken by Relay itself was seen.

The design motion limit (`src/view/design-frame.js`) answers a crash of Relay on an Android phone on 2026-12-23. In
headless Chromium that design made about 3,650 graphics layers as it loaded and 4,000 at each press of its control, and
makes 7 now. The crash itself was not reproduced on a phone, so that the layers caused it is an inference. Known to get past
the limit, all seen in headless Chromium unless noted: an inline `style` with `!important` animations; animations inside
a symbol that many SVG `<use>` elements show, or in declarative shadow DOM, which `document.getAnimations()` leaves out;
motion started after the load by another animation (a container query), or in a `content-visibility: auto` section
scrolled into view, for its first frame or its delay; and, not measured, SVG's own `<animate>` elements and layers that
need no animation (`will-change`, 3D transforms). A design visible only through an endless animation, such as a
cross-fading carousel, is blank where motion is off. WebKit (the Mac app) was not tested.

The ring that turns on the graph (`graph-turn` in `src/view/graph.css`) is one drawn layer of 24 × 24 px for each session or
orchestrator that runs, and none for one outside the view or, on a phone, under an open panel. With 31 of them in headless Chromium, which draws without a graphics
card, the page had 36 layers against 5 without the rings, and 31 empty ones more for the clips around the rings. Without that
clip every name drawn after a ring gets a layer as well: 104 in all. A browser without `overflow-clip-margin` draws the ring without the clip.
WebKit (Playwright's, not the Mac app) has none and was seen turning the rings on a copy of the page. The cost there and on a real phone was not measured.

A browser test presses a row of the workspace menu only through `chooseWorkspace`, or after `openWorkspaceMenu`
(both in `tests/fixture.ts`). They wait until the menu has unfolded. A Playwright click during those 200 ms scrolls
the half-open menu to its target, the rows then move back under the pointer, and the press and its release can land
on two rows: nothing is chosen, though Playwright reports the click done. The next step then waits 5 seconds for a
workspace that was never opened.

**Design** opens the canvas only once the worktree's design listing has answered, which the button's count shows.
Pressed before that, it opens the Code only layout's design pane, as for a worktree without designs. Under load the
listing can answer after a test's next press, so a test that expects the canvas waits for the count first
(`openCanvas` in `tests/browser/design-canvas.test.ts`, and the same wait in `tests/browser/design-versions.test.ts`).
A 1.5-second delay on that listing alone reproduces it; Chromium's CPU throttling at 8 times does not.

The stand-in `claude agents` writes its list back only when an entry's `late` flag (from a `listed-late` file) or
`nextPid` changed. A read still running when a test rewrote the list used to put the old list back, so a later read
did not see the test's change (`tests/browser/composer-drafts.test.ts` waited in vain for the warning about an
unreadable list).

A route handler that answers with `route.fetch()` may still be waiting when its route goes. A plain `page.unroute`
then lets that request through at once, and the handler's own `route.fulfill` fails with "Route is already
handled!". So a test that removes such a route mid-test uses `page.unrouteAll({ behavior: 'wait' })`, as
`tests/browser/code-browser.test.ts` does. A closing browser disposes of the request context such a handler waits on,
and a closed server refuses its request. So every browser test whose page passes requests through `route.fetch()`
gets its page and server from `servedPage` (`tests/browser/served-page.ts`), which at the end lets the page's routes
go, ignoring those in flight, then closes the browser, then the server. Both failures came only under load.

A merge that moves or renames a file the server starts by path, the two PTY hosts `src/terminal-host.ts` and
`src/claude/claude-picker-host.ts`, needs a restart of the server with it. `src/terminal.ts` and
`src/claude/claude-picker.ts` work out their host's path once, when the module loads, and start it at each use, so the
running server goes on starting the old path, and the terminal or the picker fails until the restart.

Run one browser suite at a time, and start it only when the machine's 1-minute load (`cat /proc/loadavg`) is below
about 8. Do not run browser files or experiments side by side with it. The user's own Claude Code sessions run on the
same machine: at a load of about 34, with several suites and a 12-process browser experiment running at once,
Claude Code's own session list failed and a **Resume** on the real screen failed with it. Repeated whole-suite runs,
such as break-it-on-purpose checks, go one after another for the same reason.

The README's pictures in `docs/images/` are remade with `node tools/screenshots.ts`, after `npm run build`:

- `graph.png`: the graph, with four invented projects at work and the others in the bar
- `waiting.png`: the list For you, with a session that needs another project
- `shared-feature.png`: the panel of one feature that sessions of two projects build
- `workspace.png`: a conversation in Workspace
- `code.png`: the code browser, with the file that this conversation changed
- `phone.png`: the graph on a phone

`tools/screenshot-scene.ts` makes the projects, over the same stand-ins as the tests and a mailbox of its own, in a
temporary folder. The pictures hide that folder's path and use the UTC time zone. The script is not part of `npm test`.
Run it only when the 1-minute load is below about 8.

## Made-up sessions for Relay's model checks

Relay checks with a real model whether its agent answers well from the reading operations. For that,
`node tools/study-world.ts [study.json]`, after `npm run build`, serves this app's own manifest, operations and calls over about 30 invented
sessions in three projects, on the tests' stand-ins. It answers at `serverUrl` of `tools/study.json` until Ctrl+C, and stops
at once when that port is taken or is the running app's. Its clock stands still, so two equal calls get equal answers. It reads
no real session, and its temporary folder goes when it ends.

`tools/study-sessions.ts` has the sessions, and `tools/study.json` the questions with the facts that a right answer has; the two change
together. `tests/study-world.test.ts` runs the command and checks that what each question rests on is there. Whether a model
answers well is checked only in Relay.

## Remote devices

`tests/remote-devices.test.ts` and `tests/remote-codex.test.ts` run against stand-ins only
(`tests/remote-stand-in.ts`): a stand-in `ssh` that refuses a call without this app's fixed options and runs
each device's command in bubblewrap, with that device's own home and workspace mounted at the same paths
(`/srv/home`, `/srv/robot/ws`), so two devices share every path and differ only in what they hold; a stand-in
`codex-exec-server` copied through the real deploy path; and a stand-in for Codex's private app-server that
reaches its executor only through `CODEX_EXEC_SERVER_URL` and refuses a thread or turn that does not name the
device's environment. The tests skip themselves where bubblewrap cannot mount (`devicesSupported`), so a
hand-back that touches `src/remote/` or `src/codex/codex-remote.ts` reports that they ran with none skipped.

Verified only against those stand-ins: the devices file and targets on devices; two devices with the same
workspace path kept apart in listings, reads, search, changes, diffs, conversations and edits; refusals for an
unverified host key, a failed sign-in and an unreachable device, with nothing read or run on this computer
instead; a `.design/` that cannot be read, or is a link or a file, answered with an error, and a missing one as
empty; a conversation bound to a device that no longer allows Codex refused; symbolic links, `.git`, paths
outside the worktree, large and binary files refused there; the executor and its `bwrap` copied once, each
checked by SHA-256 on the device before every start, and refused once changed; a program's output read whole
across reads, refused when the executor dropped part of it, and a text search past its bound answered with its
first matches, marked truncated; a worker of another Codex version refused with what to do; a Codex
conversation started, edited, run and reviewed on its device, resumed there after a restart, with its device's
environment on every thread and turn and the shared app-server untouched; approvals answered only for their
own conversation and device; an unclear send not repeated; files, other agents, the coding mailbox, a
conversation with no binding and `environments.toml` refused; a Relay draft started on its device only by the
user's Start; a device's app-server started in its own folder with no setting of this app's and no `CODEX_`
variable but `CODEX_HOME`, with Codex's local features and `notify` off and each MCP server of the user's
settings disabled by name, a server added later refused and then disabled, and a project's `.codex` settings
or a Codex that keeps its features on refused before anything starts; the servers `config.toml` names disabled
from the first start and a managed one from the second; features as Codex resolves them (a profile turning one
on, one Codex does not list) and an answer in another form refused; a device folder whose path is on this
computer too, or in a Git repository here, refused before `thread/start`; that app-server running in an empty
folder outside the data folder, and started again for changed settings only while none of its conversations is
in a turn or being sent (a turn Codex has not answered for, or not yet reported), and never for a project's
settings; a check that fails refusing the message, never reporting it as perhaps sent; the bridge refusing
Codex's reconnections after a failed link until the user's next action, and holding the device's output while
Codex stops reading, with nothing lost; a worker folder that others can write to refused.

Read in Codex 0.177.3's source and not yet run against a real Codex or device: that `CODEX_EXEC_SERVER_URL`
gives the app-server no local environment; that the executor's `--listen stdio` protocol and its file and
process calls are as `src/remote/worker.ts` speaks them (the stand-in executor numbers output, the exit
and the close as Codex's `local_process.rs` does); that the executor answers -32004 only when nothing is at a
path (`map_fs_error`), which tells a missing `.design/` from one that cannot be read; that `thread/start` and `turn/start` take
`environments`; that the `-c` overrides in `src/codex/codex-remote.ts` switch off each MCP server, the features
named there and `notify`, that `config/read` reports them and `experimentalFeature/list` the features as
resolved (profile, older names and overrides, without a project), and that neither starts anything; that
`thread/start` with a folder records the trust of the Git checkout around it, else the folder, as found on this
computer's disk (`resolve_root_git_project_for_trust`); that the client name is recorded
as the rollout's `originator`; and that Codex's sandbox on the device finds the `bwrap` copied beside the
executor. Not known: whether `thread/start` accepts a folder that exists only on the device, whether an
interrupt reaches a command running there, and whether Codex reads Git metadata for a turn on this
computer.

### Manual check against a real device

With the user, never in an automated test, and on a disposable workspace (not a robot's running software):

1. On the device: a user account with `sh`, `git` and `sha256sum` (or `shasum`), and an SSH key from this
   server's user in its `authorized_keys`. Check `ssh <alias> true` once by hand and verify the host key.
2. Add the device to `devices.json` with `"agents": ["codex"]` and a target with `"device"` on a throwaway
   Git repository there. For a device of another platform, put the matching release's executor in
   `data/workers/<version>/<target>/` first. Restart the service (see **Restarting** in
   [setup](setup.md) for what it ends).
3. Open the workspace: the device shows Connected, the worktree's files and **Review changes** match the
   device. `~/.cache/relay-coding/codex-exec-server/` on the device holds one folder, mode 700.
4. Start Codex there with: "Create hello.txt containing hi, run `uname -a` and `git status`, then stop."
   Check that `uname` names the device, that `hello.txt` is on the device and not on this server, and
   that **Review changes** shows it.
5. Ask for a command that needs approval (in `default` mode, one writing outside the workspace); answer it
   on the conversation's page. Reload the page and send a follow-up; restart the service and send another.
   Each runs on the device.
6. Stop the device's SSH server (or block it) and send: the screen refuses with the device's reason, and
   nothing runs on this server. Remove the host key from `known_hosts` and open the workspace: it says the
   host key is not verified.
7. Check that the device received no Codex sign-in: `~/.codex` there does not exist or holds nothing from
   this server.
8. With the MCP servers of this server's `~/.codex/config.toml` configured as usual, start a conversation on
   the device and check on this server that none of them started for it (`ps` shows no new server process
   whose parent is the device's `codex app-server`), and that the app-server's command line carries
   `mcp_servers={"<name>"={enabled=false},…}` for each. Ask Codex in it which MCP tools it has: none. Also
   check whether an app-server starts MCP servers before any thread: right after the device's app-server
   starts (before a conversation is sent), `ps` shows no MCP server process under it.
9. Check the device's `codex app-server` environment on this server (`/proc/<pid>/environ`): no `CODING_`
   setting, no `CODEX_` variable but `CODEX_HOME` and `CODEX_EXEC_SERVER_URL`, and its working folder
   (`/proc/<pid>/cwd`) is an empty `relay-coding-codex-<uid>` folder under `$XDG_RUNTIME_DIR` or `/tmp`.
10. After the conversation's start, look in `~/.codex/config.toml` for a `projects."<device folder>"` entry, and
   record whether Codex wrote one.

Record which steps passed, the Codex version, and the device's platform here.

- 2026-12-15, Codex 0.177.3, Ubuntu 26.04 x86_64 under WSL on a Windows machine, reached through Windows
  OpenSSH and a per-connection `sshd -i` (the WSL route in `docs/setup.md`), over Tailscale. Steps 1–3
  passed through the app's own modules: the worker was copied (78 MB, about 200 s over that link) into a
  folder of mode 700, the device connected, and worktrees, a folder, a file's text, name and text search,
  the change list and a command all answered from the device; a second connection reused the copy (about
  13 s to connect, from the SSH connections through that chain). Found there: the executor reports its
  version as `"0.0.0"` (unknown), which the worker first refused as another release. Steps 4–10 (a Codex
  conversation there) are not run yet.

## What is verified

Who sent a message is verified only against stand-ins: the rule in `tests/senders.test.ts`, over the mailbox's own `envelope`, the
routes of all four agents in `tests/received-messages.test.ts`, over synthetic transcripts and a synthetic mailbox, and the chat in
`tests/browser/received-messages.test.ts`. Fields of real records were counted on 2027-01-01, no text:

- Codex: of 24 messages in sessions that `codex exec` started (0.177.4, 0.179.0, 0.180.0), none has a `client_id`. Messages
  this app sends have one. Codex's own terminal (0.179.0, 0.180.0) gives most of them one, 111 of 131, so one typed there in
  a session that a script started can show **Sender not known**. Codex's source
  (0.179.0) says that `codex exec resume` sends none either. The counts do not tell resumed messages apart. Look again when Codex changes: a `codex exec` that sends an ID
  would make a script's message show as the user's.
- The mailbox's messages: all 1,195 that Claude Code received were one string with one prompt, and 1,151 had the mailbox's whole form. None of
  those 1,151, and none of 117 in Codex, was joined with other text.
- Claude Code's `origin.kind` on prompts: `human`, `task-notification` and `peer`. All 390 `peer` prompts had the form "Another …
  session sent a message:". All counts of Claude Code are from version 2.1.358.

Not verified: the forms of a terminal command's output in Claude Code and of its line for a stopped request. Two rare cases can name
the wrong sender, but never the user for another's words: an undone first message in an OpenCode session that another app
started, and a whole mailbox message that the user pasted into Claude Code's terminal.

What a session without a name is called is verified only against stand-ins, for each agent and form in
`tests/received-messages.test.ts`. How agy cuts its preview was
not read from real records. The tag that Claude Code 2.1.358 puts around the words after "Another … session sent a message:" was seen in one
kind of message only, a subagent's report.

Reading for Relay's agent is verified only against stand-ins: the cleaning in `tests/coding-text.test.ts` (that no
word goes without a mark, over many made-up texts), the
operations in `tests/coding-history.test.ts` (over the app's own `/_relay/call`, synthetic Claude Code and Codex transcripts, a synthetic OpenCode database and a
synthetic mailbox, and, for the kinds of decision and a search's pages, over made-up facts), the questions that find something in `tests/search-words.test.ts`, git's word in `tests/work-in.test.ts` (real temporary repositories), and the stream and who may call in
`tests/relay-reading.test.ts`. There, a round of the operations leaves the data folder, the mailbox and the agents' files
as they were. Which repository a folder is in is tested in `tests/own-repository.test.ts` over real Git
repositories made for it, and a device's only by its paths. Not verified: Relay itself calling this app, and how
long a real overview takes. How Claude Code writes a message from another of its own sessions, and the output of a command
typed in its terminal, was not read from a real transcript of its newest version.

Git setup uses real Git in temporary directories. `tests/workspaces.test.ts` covers confirmation, concurrent requests,
changed folders and the first worktree before any commit. `tests/remote-devices.test.ts` checks refusal on a stand-in
device. `tests/browser/orchestrator.test.ts` checks Cancel and the transition to **Start orchestrator** with stand-in agents.

Starting and handing over an orchestrator is verified only against stand-ins: its rules in `tests/orchestrator.test.ts`,
over a made-up mailbox and sessions, with the server cut off during the request, the start and the stop, and its routes
in `tests/orchestrator-routes.test.ts`, over the mailbox package's own claim and release, a stand-in Claude Code, a
stand-in Codex and a stand-in `agy acp`. Not verified: that a real session hands over, releases and claims when asked; that `claude --bg` takes a
start message of several lines that begins with `/`; whether a new session stops for an approval before it claims;
a Codex or Antigravity orchestrator that is woken and answers; and what the reading once a minute of a long
orchestrator's conversation costs.

Sending the user's words to a project's orchestrator when a session cannot get them is verified only against stand-ins: the
decision in `tests/session-graph.test.ts`, the checked send in `tests/graph-routes.test.ts`, one receiver in
`tests/one-receiver.test.ts` (over restarts, with a process killed while it saves and in the middle of a send, and a record that cannot be
read or saved), the forms in `tests/browser/project-lead.test.ts`. That a Codex
conversation whose folder is gone cannot use a message is this app's rule, not a refusal of Codex's: in its public
source (read on 2026-12-30) a turn's start does not check that the folder exists, so Codex probably takes the message,
and its commands then fail or run elsewhere. An idle Claude Code worker on an earlier build counts as running, so its
message is not redirected; if its folder is gone the restart it needs is refused and nothing is sent. A Codex turn that
broke off without an end counts as one nobody can judge, so its message is not redirected either.

The question about quiet sessions is verified only against stand-ins: the rule in `tests/session-graph.test.ts`, asking once, the saved record
and a damaged one in `tests/quiet-sessions.test.ts`, the message, the card and both answers over the routes in `tests/graph-routes.test.ts`, and the screen in
`tests/browser/for-you.test.ts`. No real orchestrator was asked. Replayed over a copy of a real mailbox, the rule asked as often as
its design expected; what an orchestrator would have answered cannot be replayed.

Whether a turn was cut off before its reply is read from each agent's own record. The finished code was run over real records, by type and time only
(2027-01-02), and each session it named did end in the middle of a turn: 96 of 289 quiet Claude Code sessions, 7 of 2,483 in Codex and 1 of 7 in OpenCode. Of Claude
Code's, 93 were short runs of another program, which ends them after a command; only a session with an unfinished change on the mailbox's record counts, and none of
the 96 had one. Only some of Claude Code's are known to come from a restart of the computer. That Claude Code records a turn ended with `claude stop` as stopped by the user was not seen, so such a session may count as
cut off, and so may one whose last turn ended with only thinking and no text. Antigravity's record was not checked, so its sessions never count as cut off.

The question never goes to an orchestrator that is seen in a turn, but one gap is left: when the user's own message wakes a stopped orchestrator just then, the
question can wait behind it in that conversation's queue and arrive in the turn it started.

A second copy of the app on the same mailbox asks no orchestrator and makes no card about quiet sessions: `createCodingApp` begins that only when told to
(`askAboutQuiet`), and the app does so unless another one listens for the mailbox's messages already.

The session graph is verified only against stand-ins: a synthetic mailbox made with the mailbox package's
own code, synthetic transcripts, and the stand-in `claude`, Codex app-server and `agy acp` for answers. The mailbox's
messages, statuses and questions of a real day of work were not
looked at on its screen. A Codex or Antigravity session outside this app's own connection that runs a command without writing for
over 15 minutes looks idle, so its orchestrator may be asked about it. The graph's map was tried only in
headless Chromium: 25 sessions in seven projects dragged at 60 frames a second, with no frame asked for at rest. A real
trackpad or touch screen, Safari's pinch and Firefox were not tried. What the moving lines cost on a real phone was
not measured, and a card over a phone's keyboard was tried only as a shorter window.

Files that a session shows the user are tested with synthetic files and mailboxes: what may be shown, the copy and how
long it is kept in `packages/coding-mailbox/tests/session-files.test.ts`, and reading and serving it in
`tests/shown-files.test.ts`. The cards and the viewer are tested in headless Chromium, in a frame sandboxed as Relay's
(`tests/browser/file-viewer.test.ts`): hostile HTML and PDF files against a local server that counts what reaches it, a
broken, a huge and a 99-page PDF, and a pinch from synthetic touches. Scrolling 60 scanned pages (200 dpi) at a phone's size, all of
Chromium's processes levelled off near 800 MB, from 290 MB at the first page (measured by hand on 2026-12-29). Not verified: a real phone, Relay's own app, what
Android's Back does while a file is open, Safari and Firefox. No real agent has called `show_file`. Not verified: which folder Codex's shared daemon and
`agy acp` start the mailbox in, and whether Codex's sandbox lets a command write to the session's own folder under `/tmp`.

Links to files in a reply: what the server gives and refuses in `tests/reply-files.test.ts` (for a device in
`tests/remote-codex.test.ts`), what an address becomes in `tests/reply-links.test.ts`, and the press, on a computer, at a
phone's size, by keyboard and in the graph, in `tests/browser/reply-links.test.ts`. The replies are synthetic, and only
headless Chromium ran them. Not verified: a real phone, Relay's own app, Safari and Firefox. A link that names this app by
a host name that is not in its settings stays a web link, and the app refuses such a name.

Run page: the document's policy and the files a page makes in `tests/run-page.test.ts`, and in headless Chromium, in a frame
sandboxed as Relay's (`tests/browser/file-viewer.test.ts`): a page with calculators, forms, a worker and the ways pages start
a download, also in a box that stops clicks; a page that offers files without end; and a hostile page against a server that
counts what reaches it. Relay's sandbox allows no forms, and a frame in it cannot allow them again, so the page gets its
`submit` events from the app's own script. By hand on 2027-01-02, a real page of 30 MiB opened in about 3 s and ran in
about 1.5 s at a computer's and a phone's size, also in Playwright's WebKit, and saved a PDF; the three tests above passed
there too. Not verified: Relay's own app, a real phone and Firefox. Known limit: a content policy does not stop WebRTC or a `preconnect` or `dns-prefetch` hint, so a
page written to do so could send out what it holds and what is typed in it, but nothing of this app. Relay saves no file
from a frame, and browsers refuse a download that a sandboxed frame starts, also in a new tab; that is why the tab at
`/made/:id` starts it itself.

pdf.js (`pdfjs-dist`, Apache-2.0) loads only when a PDF is opened: 0.5 MB and a worker of 1.3 MB before compression. Its
npm package brings an optional native canvas for Node (35 MB on Linux), which this app never loads. It is not left out,
because `--omit=optional` would also leave out esbuild's own program.

The coding mailbox's delivery is verified only against the stand-ins, in `packages/coding-mailbox/tests/`: for
Claude Code, through the app's own `deliver` with the stand-in `claude` command and daemon (a running worker, live-only
delivery refused for a parked job, a parked job resumed then sent to once, an idle worker on an earlier build
restarted once, a lost acknowledgement, a conversation with no transcript, and the environment its `claude` commands
get); for Codex, with the stand-in app-server (a loaded conversation sent to without a load, a stopped one loaded in its
recorded policy, refusals for a policy that cannot be passed on, for none recorded and for no rollout, a lost answer,
and a socket open to others or in a folder others can write). That Claude Code's commands behave the same without the
sender's session variables (the list is `SESSION_MARKERS` in the mailbox's `session-message.ts`) as the app's service
runs them is assumed from the service, which never has them; a real Claude Code was asked only for the starts and
messages below. The mailbox's live Codex test (`CODEX_MAILBOX_LIVE=1`) has not run since the mailbox checks the socket and loads in the recorded policy.

The mailbox's plugin for OpenCode is tested in Node, with a stand-in for OpenCode's plugin interface and the real mailbox
process (`packages/coding-mailbox/tests/opencode-plugin.test.ts`). On 2026-12-31, with the user's yes, the same file also ran
once inside the real OpenCode 1.18.32 (Bun 1.3.14), in a closed box without network, home folder or sign-ins, with a stand-in
for the model and for the mailbox behind it. In `opencode serve` it showed:

- the plugin loaded with its options, its tool was listed, and each call carried the id of its session;
- the model got the mailbox's schema, with the optional field optional;
- a subagent's call was refused and did not reach the mailbox;
- a rule that asks held the call and carried its whole input, and a rule that denies took the tool from the model;
- a turn stopped while its call waited: OpenCode still took the later approval, and the plugin sent nothing;
- an answer with U+2028 in it came back;
- a mailbox program that does not exist: the folder loaded without the tools, and the log gave the reason;
- the mailbox's process ended with the folder and with the server.

With `opencode run` a session's call arrived, a subagent's did not, and the process ended with the command.

On the same day one real message went each way, with the plugin in the user's own settings and the real mailbox behind it: a real
OpenCode session wrote to a Claude Code session under its own id, and the reply reached it through this app. The user
confirmed it. Whether that session ran in OpenCode's terminal or in this app was not looked at. Not seen with a real OpenCode: a subagent's
refusal with the real mailbox, a mailbox that ends and is started again, and one that never answers. That OpenCode waits for the download of its own package before it loads a plugin is read from
its source; a run without network that did not skip the download took over 20 seconds to load a folder.

The mailbox's record is verified the same way, for all three senders. The orchestrator role, session starts, statuses
and questions are verified as Claude Code sessions use them, each with a mailbox process of its own. Once, on 2026-12-28
with Claude Code 2.1.358, the app's `start` ran against the real Claude Code with the environment a mailbox process has:
the new session was listed in under a second, in a systemd scope of its own, answered, and its process had none of the
starting session's variables. The same day, two real sessions (Sonnet) took one small change in a scratch repository
from the user's request to merged, with only a temporary mailbox and the two public skills, and none of the user's
settings: the first claimed the role and started the second with `start_session`, which reported its start ID, handed
back to `orchestrator:<project>` and got `merged`. Every message was accepted and none stayed open. That run had no
findings, question to the user, handover, stopped session or subagent. Not verified: those against real sessions; that
the mailbox process of a Codex or Antigravity session runs in that session's folder, which `claim_orchestrator` takes as
its repository (a claim for another one is refused); that Codex passes `XDG_RUNTIME_DIR` on, without which a Claude Code
daemon that `start_session` starts gets no scope of its own; and that agy accepts the new tools' schemas.

Starts and stops by another app (`caller`, listed in `startApps`) are verified only against the stand-ins, through the
HTTP routes: starts in Claude Code and Codex, a stop in Claude Code, and the refusals for Claude Code, Codex and Antigravity
(`tests/drafts.test.ts`, `tests/conversation-actions.test.ts`). An app's Antigravity start and its Codex and Antigravity
stops use the same code as the user's and have no test of their own. That All projects leaves such a session out once it
ended is verified the same way, for the same three agents (`tests/app-sessions-listing.test.ts`), and not yet with a real app.

Weekly usage reads and reset times have been verified only with the stand-in CLIs, and the past 24 hours' figure (`dayPercent`), the usage log (`usage-log.jsonl`) and the figure kept over a restart only with stand-in readings under fake timers; that the past 24 hours' segment stays after a restart of the deployed server is not yet seen. Antigravity's reading is parsed
from the output the real agy 1.5.29 printed for `agy --output-format json -p /usage` on 2026-12-12, run by hand
outside this app; agy's `/usage` under the service has not run.
Observed by hand on agy 1.5.29, in an empty folder, on 2026-12-12: `/usage` took 5.1 s and printed
`conversation_id` "", `num_turns` 0 and every token count 0, and the folder stayed empty; `models` took 4.7 s, with
the same empty `conversation_id`, 0 turns and 0 tokens. So neither read touches a conversation, starts a turn or
spends tokens. That agy keeps this under the service is assumed, not observed.
The kept copy of agy's model list (`antigravity-kept.json`), agy's last logged usage reading standing in after a restart, the reads at server start, the guard
that stops usage runs after one answers as a conversation, and the refusal of a model change worked out from a record
changed meanwhile are verified only with the stand-in `agy`
(`tests/antigravity-models.test.ts`, `tests/antigravity.test.ts`, `tests/usage.test.ts`); that the server listens
before the reads at start begin is by reading `src/server.ts`, not by a test. The bar's **Read** time for a reading
over five minutes old was checked in headless Chromium only. Its rows were looked at in headless Chromium at 1000
and 390 px wide only; no test checks their layout on a phone.
The bundled screen, its gzip and its kept files are verified in the unit tests and in headless Chromium, which also
checks that the code view's and the terminal's chunks load only when first shown. Caching in the Relay macOS client
is not verified.
The phone layout is verified only in headless Chromium with a 390 or 412 px viewport and touch emulation, never on
an Android device or inside Relay's Android client.
The update stream's connection budget is verified only in headless Chromium, with hidden screens emulated by
overriding `document.hidden`. The Relay macOS client, and how it hides an inactive frame, are not verified.
That a closed update stream's follow leaves no watch, also one still starting, is tested with stand-in
watches in `tests/conversation-follow.test.ts`. Claude Code's and Codex's watch order is tested with their real
`watch` and a recorded `fs.watch`, against the stand-ins only: Claude Code's in `tests/claude-conversations.test.ts`,
Codex's in `tests/codex.test.ts`. Antigravity's watch is tested only for the changes it reports.
What the app does with a missing, damaged or repaired file of its own, and that files as this version and earlier ones
wrote them still read, is tested for every one of them in `tests/saved-record.test.ts`, which also starts the server with all of them
damaged. `tests/browser/damaged-files.test.ts` checks the sidebar's note on them in Chromium at computer and phone widths, and that it goes after a repair.
The refusals that stop a second send, start or answer are in the tests of each agent, with the stand-ins only.
`tests/session-cleanup.test.ts` uses synthetic transcripts and stand-ins for Finish, Restore,
inactivity, and the return to Recent on a new message. `tests/browser/session-cleanup.test.ts`
checks the sidebar controls in Chromium at desktop and phone widths. In a sandboxed Relay
frame it checks that Save and Enter each send one request and that incomplete or out-of-range
numbers leave the setting alone.
That a sidebar refresh opens only the transcripts that changed, after another workspace's listing too, is tested by
counting opened files over synthetic Codex rollouts in `tests/workspaces.test.ts`; the subagent rollout there
(`codexSubagentLines`) is shaped after what `codex-transcript.ts` checks, not copied from a real one. A refresh
still lists and stats every transcript: with 1,520 synthetic Codex rollouts and nothing changed, a workspace's
listing took about 70 ms, against about 14 ms with only its own 8.
OpenCode sessions are tested against a synthetic database in `tests/fixture.ts` (`opencodeStore`), made from
OpenCode's source at 1.18.32: the stored format, paging, undone messages, and a missing, locked, damaged, older or 2.x
database in `tests/opencode-transcript.test.ts`; the listing, working and idle, Finish and the watch in `tests/opencode.test.ts`. That 2.x can be known by a table named
`session_v2` comes from its source; no 2.x database was seen.
This app's own OpenCode server (`src/opencode/opencode-server.ts`) and its modes are tested against a stand-in
command (`tests/opencode-stand-in.ts`), made from the same source. `tests/opencode-server.test.ts`
covers the start, finding it again, the folder rule, the quiet stop, the outcome of each request, the model list, and where the password
and the user's provider keys must not show; `tests/opencode-modes.test.ts` decides with a copy of OpenCode's own rule that Ask first is never looser
than the user's rules. `tests/opencode-drive.test.ts` drives conversations against the same stand-in, which then keeps
sessions and messages in the synthetic database: starts in each mode, what becomes of a message that is refused, lost or not
confirmed, the same press twice, the model and effort a later message names, a model that is gone, a waiting choice, all six changes of mode (for a subagent too), restarts of this app, stops, and approvals and questions, a subagent's included. `tests/opencode.test.ts` drives the screen's routes over the same two
stand-ins: starts, drafts, sends, answers, stops, what is refused, a session that another program works in, and an answer
in For you that OpenCode cannot take; `tests/browser/opencode.test.ts` the **+** form, the message box, the graph's card, and the list of models with its search, in the message box (also on a phone), **+** and the graph's **New session**.
`tests/opencode-queue.test.ts` covers other sessions' messages over the same stand-ins: order, restarts while one waits and after it arrived, the user's message first, one that is stored late, never or
refused, Hold, Go on and Remove, and the socket to the mailbox. One message reached a real OpenCode session this way (2026-12-31, above); the waiting, Hold, Go on and Remove are seen only here.
An OpenCode orchestrator (`tests/orchestrator-routes.test.ts`, one case in `tests/browser/orchestrator.test.ts`) starts and hands over, to
OpenCode and to Claude Code, against the stand-ins only. That OpenCode's list names the plugin's tools, and leaves them out where the mailbox
did not start, was seen in the real 1.18.32 in the closed box. No real OpenCode session held the role, handed it over or started a worker.
One run with the real OpenCode, on 2026-12-31 with the user's yes: a second copy of the app with its own data folder, driven
through its routes with five short messages to the user's default model. It showed:

- a start in OpenCode's own rules and one in Ask first, each with its answer on the page;
- a turn that went on in its server while the copy restarted, was found again and ended, with its message there once;
- a message stored about 10 and 50 ms after the send;
- Approve and Deny of one shell command each, the whole command on the card while it waited, and an idle session after the Deny;
- the 201 rules of the Ask first session unchanged by its second message, so what OpenCode gives back equals what was sent;
- `opencode run` in the same folder shown as another program at work, a message to it refused, and the session free afterwards;
- the server's own folder still empty, and the server gone after one stop signal. It was one process, not the npm wrapper.

A second one the same day, also with the user's yes: three short messages and one subagent. It showed:

- one message of the test script with OpenCode's deprecated `tools` field replaced the 201 rules of an
  Ask first session, and a subagent ran afterwards (since then the app sends that field to leave Ask first);
- a later message from the app kept the session's model and effort;
- the model list: 378 models of 3 providers, 366 of them from one, 229 with efforts; 305 KB, in 0.8 s the first time and about 40 ms
  after that, the same with and without a folder. Only counts were taken from it.

Not seen with a real OpenCode: one of the user's own older sessions, the npm wrapper, the stop after 10 quiet minutes, Stop during a turn, a question, a file
edit's card, a subagent's request, a turn that ends in an error, OpenCode shortening a session by itself, Plan, a
model that is gone, a mode change by the app itself, the server's new start for the model list, and the screen itself.
Antigravity conversations are verified only against the synthetic store in `tests/fixture.ts` (`antigravityStore`),
built from one probe of agy 1.5.27's files after a short run by hand: the listing, titles, working and idle, history
blocks and paging, the watch, and a missing or unreadable store. The summaries table's schema was
read from the real store; the status agy writes while a turn runs was not read from it. On the running app, on
2026-12-11 with agy 1.5.27, the user saw the probe conversation under All projects (its folder is not a workspace) and
a second one under its workspace. That row showed Working while agy worked, the open page showed new steps on its own
and settled to Idle at the turn's end, no listing warning appeared and the service logged no error. So a read-only
open saw agy's rows while agy wrote, there and then; tests do not cover it.
Driving an Antigravity conversation is verified mostly against the stand-in `agy acp` (`tests/agy-stand-in.ts`) and
the synthetic store: the driver itself in `tests/antigravity-acp.test.ts`, and through the screen's routes in
`tests/antigravity.test.ts` (**+** in each mode, a Relay draft started by Start and a refused one left a draft, a send
confirmed, refused and unconfirmed, the input refused, resume through Send, Stop, Approve, Deny, a question answered and
declined, the held requests on the page and gone when the process ends, the next send's mode, recorded and fallback, the
other-program notice, a restart's leftover working status, activity beyond the sidebar's recent rows, and the model and
mode settings: **+** with a model and an effort, or a model alone, `set_model` after `set_mode` before every prompt and
its refusal, a model change and clearing it so agy keeps its current model (also with no model list), on agy's
observed list an effort change, its refusal for an effort the model lacks or with no model recorded, and a model change
keeping the effort or taking the first agy lists, a
mode change among Default, Accept edits and Plan, the Always proceed change with its restart, a send right after it
while the old process is slow to exit, its refusals, and the choices with agy's models and without them).
agy's model list (`src/antigravity/antigravity-models.ts`) is verified only against the stand-in `agy models`, in
`tests/antigravity-models.test.ts`: its command line and environment, reading and bounding the output, keeping
the list, and its log line per read. Its split into models and efforts is tested on the 20 entries the real agy
1.5.29 listed on 2026-12-12 (`OBSERVED_MODELS_LISTING` in the stand-in) and on made-up collisions; the split itself
is read from ids and labels, which agy does not state, and no model or effort change has run on the real agy.

Observed on the running app on 2026-12-12 (deployed at 03:52:19 HKT, main b95683d; the installed agy), by the orchestrator, who read only the service journal's identifier-only lines, this app's run
records and row statuses, and no conversation text:
- One new conversation was started from the screen in an added folder's workspace, in Default. This app's `agy acp`
  process for it has run since 03:59:40 under the service, with the environment as built (no sign-in variable set or
  removed, `~/.local/bin` on `PATH`, no unit-file change). So agy was found, `agy acp` started and answered
  `initialize` with a version this app accepts, `session/new` named a conversation that agy's list and transcript also
  show, and `session/set_mode` for Default and the first `session/prompt` were taken.
- One later send to it, at 04:00:21, is logged `"method":"antigravity","outcome":"sent"`: a real message was confirmed.
  Which confirmation fired (the typed step with equal text, or the prompt's answer) was not recorded.
- At 04:01:15, about 40 seconds after the conversation's last write (04:00:35), its row showed idle and not active:
  no other-program state after this app's own turn at that moment. The first seconds after the turn were not looked at.
  Queued delivery checks the row immediately after each `end_turn`. Only the stand-in has verified the
  assumption that the row is idle or its working timestamp is at or before this app’s turn end.
  A newer working row stops the queue because another program may be active. To check the timing on
  a real run, observe whether two queued messages both start in order without the other-program notice.
- Two more sends to it, at 04:01:57 and 04:02:22, are logged as sent, and between them one Stop, at 04:02:00, is
  logged `"event":"antigravity-stop"` with "agy answered the cancel": the cancel ended the running turn three seconds
  after its send, with no hard stop, and the follow-up after it was confirmed.
- The idle close: this app's run record for the conversation ends at 04:12:51, ten minutes after the conversation's
  last write (04:02:51), so the process was ended once agy's list showed it settled. One process named `agy acp` was
  still listed at 04:15:14 and none about a minute later; whether that was a child of agy's that ends later than the
  process this app signals was not looked into.
- The service journal had no error or warning line from the restart to 04:15, and no warning about agy's list.

The user's own words: "Send fine", and "I think just fine. I don't want to be a tester". Driving Antigravity was accepted on that word, not
on a full round trip. Everything else the driver does is verified only against the stand-in, and its shapes are
assumed from hapi's recordings (agy 1.5.2 and 1.5.3) and code, as the header of
`src/antigravity/antigravity-acp.ts` lists under Assumed: an approval (the request's shape, the card, Approve with the
one-time option, Deny), a question's answer (one real question showed its card, item 7 below), Stop's 10-second hard stop and its cancelling of held requests (the one Stop seen
was answered by agy with nothing held), a resume after the process ended, the second-press rule, the other-program guard with a real second program,
Always proceed (whether `acp` accepts the flag), a turn agy starts on its own, and what ending the process does to
background work. The status agy's list shows while another program and this app both act on one conversation was not
observed either.

What a real round trip should still show, if one is ever run (each confirmed item moves from Assumed to Observed in the
driver's header):
1. A command's approval shows as a command card with `Cwd`, or as the whole input when `WaitMsBeforeAsync` is present,
   and Approve runs it; Deny refuses it.
2. Stop with an approval or a question held cancels it, and Stop on an agy that ignores the cancel ends the process
   after 10 seconds (the log line says which; a plain Stop answered by agy was seen on 2026-12-12).
3. No message appears twice in the transcript after a Stop and a follow-up (the follow-up was seen confirmed; the
   transcript was not read).
4. Right after a turn's reply, the page still offers Send. If the other-program notice shows for a few seconds, agy
   writes its list row's time later than assumed and the activity rule needs another signal. Also watch the page for a
   turn agy starts on its own inside the process (a wakeup or a background task): it would show that notice with Stop
   hidden.
5. With work left in the background, the `agy` process stays past the 10 quiet minutes until agy's list shows the
   conversation settled (the plain idle close was seen on 2026-12-12), and nothing named `agy acp` outlives it for long.
6. A start or send in Accept edits and in Plan (only Default was seen), a second press of a send whose process ended with
   nothing typed, and another program running the conversation while this app sends: each is stand-in only.
7. Optional: a short start in Always proceed (the flag accepted), and a question (only the stand-in verifies questions
   otherwise). On 2026-12-12 a real question (agy 1.5.29, Always proceed, three options) showed its card, but the
   user's **Send reply** never reached agy: the question stayed held, and nothing recorded what the route answered. Each
   reply, decline, Approve or Deny now logs one `"event":"antigravity-answer"` line with its outcome (`done`, `gone`,
   `refused: <this app's phrase>` or `unreadable`), so the next real answer says where it stops.
8. **+** for Antigravity lists agy's own models, and the service journal shows one `"event":"antigravity-models"` line
   per read, with a count. A `failed` line names why `agy models` could not list them under the service.
9. A model and effort chosen at **+** or in the composer are the ones agy itself shows for the conversation's next
   turn, and still after a resume. "Keep Antigravity’s current model" leaves agy on the model it last had.
10. A change to or from Always proceed ends this app's `agy acp` for the conversation when one runs (the next one has
    the flag, or not), and a send right after it is confirmed. It is refused while a turn runs or a request is held;
    with no process running it is only recorded.
11. Look at **Weekly usage** (closed or open): the figures read as left, and a grey striped segment after a bar shows only once the server has read usage an hour apart. Antigravity shows **Checking…** (or, after a restart, its saved groups with **Read** and a
    time), then its groups a few seconds later, and the service journal shows one
    `"event":"antigravity-usage"` line with a `groups` count at most once a minute. A `failed` line names why agy's
    `/usage` could not be read under the service. A `"event":"usage-read"` line names Claude Code or Codex when its
    read failed, with how long it took: about 15000 `ms` is a CLI killed at its deadline.
    One naming `antigravity` means that its read did not end; its other failures are on its own line.
Claude Code background settings, **Resume**, **Resume and send**, the restart of a worker left on an earlier
build, attachment delivery (also files given with a **+** start), stopping a copy that a resume started, a **+** name, and the Claude Code name and
other sessions under it in the header have been verified
with a stand-in Claude Code command and daemon. The copy case follows what the real Claude Code 2.1.334 did
after a WSL restart: every resume of a background conversation that was running at the restart started a copy, hours
later too, while a conversation stopped cleanly resumed under its own id. The stand-in models such a conversation as
listed with a process that has ended, and also as named by a record in `sessions/` from another pid namespace.
The cause comes from reading Claude Code 2.1.333 to 2.1.335's own code: a resume counts a record of another pid
namespace as live without looking at its process, and the sweep removes dead records of the current namespace only.
Clearing a stale record before **Resume** is tested only against stand-in records; by hand, after a real WSL
restart, deleting such a record and its key made the next resume continue under its own id, twice. The step that puts
back a record replaced while it was being cleared is not tested. That a computer without a machine id offers nothing is
tested only with a mocked read of `/etc/machine-id`; the stale-record tests skip on a computer without one.

Claude Code's daemon and a restart of this app: that `--bg` and `stop` run through `systemd-run --user --scope` while
the runtime folder holds the user's systemd manager socket, and as they are without it, is tested with a stand-in
`systemd-run` and runtime folder; the stand-in `claude` gives each test process a runtime folder without one, so no
test reaches the user's systemd. That a daemon started in such a scope outlives a restart of the service is not
tested. It rests on this computer's record: from 15 to 17 December 2026 each restart of the service logged Claude Code
2.1.347 to 2.1.351's daemon shutting down by signal with 2 to 7 workers live, while on 17 December a daemon that a
command in the Codex daemon's scope had started, and so lived in that scope, ran on through a restart; and the
daemon's log shows each start right after a `claude --bg` claimed a worker, never after a listing alone. Claude Code
2.1.351's own text says its `claude daemon install` service is disabled in that version, so the daemon runs on demand.

Whether Claude Code's list or saved job still says `blocked` once a job's process has exited is not known: 2.1.358, like
2.1.340, holds its code in a form that cannot be read, and nobody has observed it. So the app keeps what the list last
said (`ClaudeAsked`), tested only with the stand-in list (`tests/reply-questions.test.ts`). That this word
counts only when the user wrote in the turn is tested there with synthetic transcripts and the mailbox's own message form, also
in the form in which Claude Code 2.1.358 was seen to store one that arrives while the session works: a `queued_command`
attachment, as for a prompt the user types then. That a closing question in a reply asks, for each
agent, is tested there with synthetic transcripts and stores only; answering a stopped session from its card in the graph,
and dismissing it there, in `tests/browser/reply-questions.test.ts` with a stand-in Claude Code, at a desktop's and a phone's size.
Known gap: a prompt that was open when its process died keeps a session in the graph only while it counts as unfinished work.

A failed `claude agents --json` before **Resume** is tested with the stand-in exiting with an error. The 10-second
timeout's wording is tested only against the fields Node's `execFile` gave for a real timeout, because Node's mock
timers do not reach that timeout and a real one would make the suite wait 10 seconds.
That the real one keeps a copy's name, and that SendMessage matches names exactly, were observed but not tested. The browser suite
exercises selecting several files, screenshot paste and image previews in headless Chromium; previews on phone
browsers are checked only by hand. Attachment consumption by a live Claude Code worker, including several files in one
message and files given with a **+** start (and by a real Codex on a new thread), and so whether 7 days of staged files is enough, remains unverified; pruning is tested only on a temporary data folder.
The plan Claude Code keeps for a conversation (`tests/claude-plan.test.ts`, and the bar in `tests/browser/session-plan.test.ts`
in headless Chromium at a desktop's and a phone's size) is tested only with plan files the tests write. Its path comes from
the note Claude Code 2.1.353 to 2.1.358 adds to a prompt, read in transcripts on 2026-12-28; the id in it was always the
conversation's own. Earlier versions named a scratchpad file, which is not read. If a later version moves the file, the bar
no longer appears, with no error. A plan changed with no write to the transcript after it shows at the next read. Claude
Code's own plan proposals (`ExitPlanMode`) are tested with made-up lines only: no transcript at hand had one. The label of
a plan the user edited before approving, `Approved Plan (edited by user)`, is in the 2.1.358 program; the heading around it
is assumed. A result worded another way shows below the plan.
Tool permission requests from Claude Code background sessions (`tests/claude-permissions.test.ts`, and the card in
`tests/browser/claude-answers.test.ts`) are tested with the real hook command against the stand-in `claude` list.
By hand, on 2026-12-09 with Claude Code 2.1.340, background sessions started with the hook passed by `--settings`
showed that: the hook runs in `claude --bg` workers, with `session_id`, `tool_name`, `tool_input` and
`permission_suggestions` (for an outside folder: `addDirectories` and `setMode acceptEdits`, both for the session);
Claude Code shows its own prompt at the same time, and its list says `waiting`, `permission prompt`; allow, deny
with its message, and allow with the suggestions as `updatedPermissions` each act as documented (the next step in
that folder then asked nothing); a prompt answered in the terminal leaves its hook running, and that hook's later
answer is ignored, also while the next prompt waits; `claude stop` ends a waiting hook; AskUserQuestion runs the hook
too, with its list saying `input needed`. Claude Code 2.1.348 lists a tool's prompt as `approve <tool>: <what>`
instead (seen on 2026-12-16 as `approve Bash: git merge-base …`, which this app took for no prompt, so it dropped
the card within seconds); that form is tested only against the stand-in list. Two Bash calls in one assistant message ran the hook one after the other:
the second only once the first was answered. Two subagents started side by side ran it at the same time, under the
session's id, each with its own `agent_id` (a request of the session's own thread has none). That a subagent's later
request carries the same `agent_id`, and so replaces its earlier one, is tested only against stand-in requests.
A Claude Code session run by another program (such as hapi) was not tried; the list does not show one as
this conversation's background worker, so its requests close with no answer. Once, by hand, this hook command and
`src/claude/claude-permissions.ts` on a scratch socket held a real session's Bash request and its approve ran the tool; the
screen and route in front of them were not part of that run.
The model and effort read from a Claude Code background job's saved `respawnFlags`, and the watch that refreshes
the header when they change, have been verified only against stand-in job files by the tests. Their format, for
Claude Code 2.1.332 to 2.1.334, comes from reading the CLI's own code. For 2.1.340, whose build could not be read, it
was observed by hand on 2026-12-09: each session-only change in the picker run below rewrote the job's
`respawnFlags` with `--model` or `--effort` as `savedSelections` reads them, the last change of each kind winning.

A model or effort change goes through Claude Code's own picker in `src/claude/claude-picker-host.ts`. The tests drive it
against a stand-in `claude attach` screen (`tests/claude-attach-stand-in.cjs`) drawn after the real one: its picker
rows, effort slider, session-only key, switch notice, confirmation lines, a draft or prompt in the input, a picker
without the session-only key, one that never confirms, one that opens after the host stopped waiting, a command that
Enter did not take, conversation text that reads like a picker's title or footer or the switch notice, frames that reach
the screen in parts (cleared with the conversation first, or with a picker's footer last), a picker that redraws itself
just after each key, a first Esc that leaves the picker open, a switch notice without the bar above its title, a
question after Enter with the notice's title alone in the conversation, a switch notice drawn no further than its Yes
row, an effort footer left from the level the selection moved from (for 250 ms, 450 ms, or for good), a selection that
another client moves off the chosen level, and an attach client that ends after drawing the conversation, or part of it
without its input box (its error quotes none of it). A real 2.1.340 `claude attach` for an unknown short id printed one
line on an otherwise blank screen ("No session matching '…'. Run 'claude agents' to list running sessions."), the only
screen the host quotes. The stand-in reports a picker, notice or input left behind, and keys that reached a screen with
no place for them, when the host hangs up. A model list long enough to scroll is not modelled; the host's screen is a
fixed 80 by 24. By hand, on 2026-12-09 with Claude Code 2.1.340: the daemon has no operation and the CLI no command that
changes a running session's model or effort; in `/model` Enter saves the default for new sessions and `s` changes only
the session; `/effort` is a slider whose Tab toggles another option, and its footer follows the selected level: at max
it reads "Enter to use this session only" and offers no saving, at the others "s to use this session only · Enter to
save"; Esc prints "Kept model as …"; a picker left open after its attach client closes keeps the worker `waiting`. A
picker redraws continually at max, so its output never goes quiet. The host itself, run by hand against throwaway
background sessions, changed models (sonnet, Default, haiku, opus) and effort levels (low, high, xhigh, max, also under
Haiku), each confirmed in about a second, left the worker idle and `~/.claude/settings.json` unchanged (checked by its
hash), and refused a half-typed draft without touching it. Neither the screen nor the route in front of the host was
part of those runs, and the host changes since (waiting for a picker's footer before reading it; deciding that the
switch notice is there, that a picker has gone or that its footer still names the same key only from a screen drawn
whole, as the switch notice's Yes row below its title, the input box back, or a picker down to a footer below its title;
taking the footer's key only from consecutive agreeing reads, two for `s` and three for Enter, and Enter never from the
footer the picker opened with once the selection has moved; closing a notice drawn without its bar, once it shows its
title with a "1. Yes, switch to" row below it) were tested only against the stand-in. A real Claude Code redraw that
reaches the screen in parts was not observed: the stand-in's split frames are modelled on the host's own reading that a
redraw can arrive in parts; a footer left from the previous level is modelled, not observed; and the real switch
notice's ▔ bar was not checked by hand. Known limits: after a failed change the host clears a `/model` or `/effort` it
typed only when one read of the input shows it, so a read that lands on a frame still being drawn leaves the command in
the input, and the next change refuses it as a draft; a footer offering `s` left from the level the selection moved from
for longer than one read interval gives `s` at max, where it does nothing and the change ends unconfirmed; a switch
notice with neither the bar above its title nor a "1. Yes, switch to" row below it is left open; and when no matching
job exists at the moment the page's update stream starts following the conversation, a later saved change shows only at
the next transcript write or when the conversation is reopened.

Not yet verified: this app waking, steering and stopping real
Claude Code background sessions (live tests by hand ran the same commands and
sent the same daemon line), text that starts with `-` (sent after `--`),
steering during a real prompt, while the user is attached in a terminal, or
across a Claude Code version skew, and a page that opens a real Claude Code
conversation before its transcript exists;
the terminal's streamed output and typing latency inside the Mac client and Relay's
frame; that no other process holds a terminal's PTY on macOS (the test reads `/proc`,
so it runs only on Linux); the user's own login shell and profile, and whether a closed terminal's
background jobs end, which depends on that shell (bash ends them, dash does not); the screen
inside the Mac client, in light and dark, beside the chat; links opening in the
external browser; a remote client; the folder browser and an added folder's
sessions against real Claude Code and Codex.

For a local Codex **+** start, the app waits for both the first turn ID and
its completed user item before requesting a title with experimental
`thread/sample`. The fields match the offline 0.179.0 schema. Tests use only
the stand-in daemon for sampling, including both event orders, failures,
rename priority and the browser update. Live notification timing, model
output and usage remain unverified. A synthetic rollout covers an image
larger than the 1 MiB title read limit.

The [Codex 0.179.0 sampling code](https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server/src/thread_sample.rs)
starts a temporary session with the parent’s settings. It applies `disableMcp`
only when the model uses Responses Lite and the parent history includes
`AdditionalTools`. MCP servers and session-start hooks may run again.
This comes from reading the source. We have not observed it in a live session.

Codex conversations go through Codex's shared app-server (0.172.0's protocol). Scratch runs against a real
0.172.0 daemon, in a throwaway `CODEX_HOME` and without model calls, showed: the socket speaks WebSocket JSON-RPC;
`daemon start` survives the caller's service only when started through `systemd-run --user --scope`; a conversation
open in another Codex process refuses a second loader with "already has an active writer"; joining a loaded
conversation writes nothing to its rollout; a settings change writes `thread_settings_applied` at once; Codex keeps
both copies of a message sent twice with one client message id; a new conversation has no rollout until its first
turn; and a conversation stays loaded after its client disconnects. Everything this app does with it (start, send,
loading or joining in the recorded policy, stop, settings, holding and answering approvals and what each shows, status,
the model list, follow-up replies and dismissals) is verified only against the stand-in daemon in
`tests/codex-stand-in.ts`. A cold model listing through a private 0.172.0 app-server, read-only, took 1.2 s once
(about 0.2 s for initialize) and 0.2 s on the next two runs, when Codex had its list on disk; only the first snapshot
waits for it. Not yet verified against a
real Codex: approvals and status reaching a connection that joined a conversation the Codex app runs; that an
approval's item id is its step's call id in the rollout (if not, it shows as a separate pending step at the end);
whether pending approvals are offered again after the Codex app restarts; whether a joined conversation keeps
policy values passed on load; that a file change's `item/started` reaches this connection before its approval (if not,
the card offers only Deny); which rollout record a policy chosen through the screen writes; `turn/interrupt` and `thread/turns/list` on a live turn; and how a message's
`localImage` shows in the rollout.

Transcripts are decoded 256 KiB at a time. That this gives the same pages, cursors and reply positions as one
whole-buffer read, and the lower peak memory, were checked only on synthetic transcripts.

The transcript readers were compared once with hapi's former readers on a frozen copy of real transcripts, which is
in neither the repository nor the tests: every page, context use, last model, reply position and question turn. They
differ only where expected: a failed request's reply names no model, Codex pages count records, Codex block ids
changed, and a Codex message that mentions Claude Code's command tags is shown as text.

## Odd behavior that tests hold

The tests hold these as they are. None is a decision, so each is a candidate for a fix of its own, which then changes
its test.

- A Codex conversation with open follow-up questions waits and asks, but its snapshot sets no `asked`, so the screen does
  not offer **Not waiting** there; a follow-up question has its own dismissal. The same holds for a followed Codex
  conversation that Codex says is asking (`tests/conversation-snapshot.test.ts`).
- A Codex row that this app's connection follows stays active however long it has been quiet, also while Codex says it is
  idle (`tests/workspaces.test.ts`).
- Claude Code's settings route checks the model before it looks the conversation up: for an unknown conversation a bad
  model answers 400 and a good one 404 (`tests/claude-conversations.test.ts`).
- When Codex cannot list its models, the snapshot offers no models, but the **+** form's choices answer 502 with Codex's
  reason (`tests/conversation-snapshot.test.ts`, `tests/drafts.test.ts`).

## Decisions about Antigravity

- Two menus, **Model** and **Effort**, as Claude Code and Codex have, not one menu of agy's own entries (the user,
  2026-12-12). When the model changes, the effort stays if the new model has it, else the first effort agy lists for that
  model applies.
- Terms, read on 2026-12-11 in Antigravity's terms (clause 6) and FAQ: a third-party interface may run the unmodified
  harness through ACP, and `agy -p` may run without a screen. Using Antigravity's credentials or OAuth tokens directly in
  other software is not allowed, so this app never reads agy's sign-in.
- This app's server owns `agy acp`, with no host process of its own (the user, 2026-12-11), so a restart ends a running
  turn.
- Left out: a message into a running turn, `/swarm`, and agy's older stream-json transport.

## Decisions about OpenCode

The user's, 2026-12-30 and 2026-12-31, unless it says otherwise.

- The sidebar lists every session whose folder matches a workspace, wherever it was started. A new one runs by OpenCode's own rules,
  as in its terminal, unless the user picks another mode; Ask first is a choice, with subagents off.
- This app runs one private `opencode serve`, which survives a restart of this app. `opencode acp` was not used, because it forwards no
  questions (its source at 1.18.32).
- A changed model, effort or mode goes out with the next message. The model list is read only on a press, once for all projects,
  because the user's providers are global.
- The mailbox comes in through a small plugin that the user adds, because OpenCode does not tell an MCP server which session calls it. A
  message wakes a sleeping session and waits while it is busy. In Ask first only starting a worker asks. Another plugin or
  tool server that uses exactly such a name on its own runs without asking too: "Keep trusting tools by name for now."
- The providers' terms, read on their own pages on 2026-12-31 for driving OpenCode from this app. Allowed: the user's own API keys
  (Anthropic, OpenAI, Google), signing in with ChatGPT, GitHub Copilot, Google AI Ultra through OpenCode's own option (a pilot
  until 2027-01-09), and OpenCode Zen and Go. Not allowed: a Claude Pro or Max login held by OpenCode, and an Antigravity login used in
  OpenCode. No page says clearly whether one local app may drive another; OpenCode's terms for its hosted services (from 2026-11-25) bar
  processes that run while the user is not logged in to them.
- Left out until the user asks: other devices, files, OpenCode 2.x (it keeps sessions in other tables and runs a shared
  background service, so it needs a plan of its own) and OpenCode workers started by an orchestrator. Not
  planned: account usage, which the user's providers bill.

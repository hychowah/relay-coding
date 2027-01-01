# Using the screen

How the coding sessions screen behaves. For setup see [setup.md](setup.md); for the
HTTP surface see [api.md](api.md).

Open Coding sessions directly in your browser or inside Relay. In either case, Claude Code runs its own background
sessions, Codex uses its shared app-server, Antigravity (`agy`) runs conversations through `agy acp`, and OpenCode runs them through
a private `opencode serve`.

Relay's agent can list the configured repositories and save a draft
request. The user reads the draft on the screen, edits it if needed and presses
**Start**. Only then does the app start a session in the target's folder with
the request as its first message.

Relay's agent can also see what is on this screen when it looks, an open Terminal included. It cannot while a design or
an opened HTML file is shown in a frame, or while such a preview is still open behind **Chat**, **Terminal** or **Graph**:
press **Source** or close the file to end that.

## Layout

The screen combines coding sessions with a code browser. Its only write is
**Save version**, which adds a design snapshot on this computer. Select a workspace
(a configured target, or a folder added through **Open workspace… › Choose a folder…**)
and a worktree to browse files without opening a session. The left sidebar switches
between **Files** and **Sessions**; code and diffs open in tabs in **Code only**, and the selected
conversation shows in **Chat**. **Chat** shows the conversation, **Code only** shows files and the terminal dock, and **Terminal**
gives the whole workbench to the code pane's worktree shell, the same one the dock holds.
Choosing **Terminal** opens that shell. A **Terminal** layout brought back by a reload, or one
showing when you choose another worktree, offers **Open the terminal** instead of opening a
shell by itself, also when you come back to the worktree whose shell it opened. **Terminal** is
unavailable while no worktree is shown, and a **Terminal** layout then shows **Code only**. A shell
that ends there offers **Open a new shell**. In **Terminal**, choosing a worktree in the sidebar or
pressing **Files** keeps the layout, and a file opened from the sidebar shows in **Code only**. The layout
buttons use compact single-line labels, pane icons and an outlined active choice;
hover explanations and accessible descriptions explain each layout.
**Code only** and **Terminal** select **Files** in the sidebar; **Chat** selects **Sessions**.
Switching sidebar tabs switches between these layouts too. The screen starts in **Chat**. Browsing a worktree
selects Files and reveals code, except in **Terminal**, which keeps the layout and offers that worktree's shell. Sidebar changes keep unstarted session/draft forms visible.
One shared header holds the session title, a copy button, status, Stop,
layout controls, **Design** and **Review changes**. **Review changes** shows the worktree's
changes in **Code only**; **Ask agent** on selected code adds it to the draft and shows **Chat**. Point at the title or the copy button (or
focus either) to see the session's details in a card below it: the full,
selectable session ID, its Claude Code name, branch, directory, model, thinking
effort and permission mode, as far as they are known. The copy button copies the
title and those details as text. When the code browser points elsewhere, a
separate **Code:** label shows that worktree's branch and path.
Drag the dividers, or focus one and use arrow keys, to resize the panes.

On a phone (760 px wide or less), swipe right across the conversation or tap the
sidebar button to open the sidebar. The swipe starts anywhere in the conversation,
tool-call rows included, except in a text box, the terminal, the design canvas, an
annotated picture or a code block, diff or table already scrolled sideways (there
it scrolls that box back). The header fits on one row with the sidebar button, the
title, its status, **Stop** while it runs and a toggle. Tap the toggle to show the
session's details, the copy button and the rest of the header, layout controls
included; tapping the title renames the session. Errors and a warning about
other sessions under the same Claude Code name show either way. The composer folds
behind a small button at the bottom right, so the conversation fills the screen.
The button reads **Reply** while Claude Code asks something, **Draft** when the
composer holds unsent text, and **Message** otherwise. Opening it focuses the
message box, except for a question, which shows its choices first. **Hide** folds
it again with the draft kept, and a confirmed send folds it too. Code sent from the
code view opens it. A reader at the end of the conversation stays there when the
composer opens or folds.
If the phone's browser does not scroll the conversation under a vertical swipe,
the screen scrolls it by the swipe's length when you lift your finger, without
momentum. While Relay records a bug report, each such swipe adds a
`conversation.swipe` note saying what the browser did instead.

Each conversation keeps its unsent draft while you look at another session, close
the tab or reload it, and shows it again when you come back. The text is saved in
this browser only, never on the server, so another browser or device does not see
it. Attached files stay only while the tab is open: a deployment refresh waits for
the files of the draft on screen, but drops those of drafts you are not looking at,
as closing the tab does. A draft goes when you send or empty it, when it has been
left untouched for a day, or when its Claude Code conversation stops (goes from
running to **Not running**) while you are not looking at it, no send from it is
still out and it holds no failed send's error (that one stays until you edit or
resend it, or a day passes). A draft you type into a conversation
that is already stopped, for **Resume and send**, stays. Only Claude Code
conversations stop, so only the day's limit applies to the others. A send still out when you come back
shows **Sending…** until it settles. One confirmed after you left clears what it
sent; one that failed, or that a reload or another tab cut off before it settled,
keeps the draft and shows why until you edit it or send again.

## Workspace and Graph

The switch above the sidebar changes between **Workspace**, the screen described above, and **Graph**, which shows
the running and unfinished sessions of all projects at once. The number on **Graph** is how much waits for you there;
it is left out while it is not known. A session under **Finished**, by hand or by automatic cleanup (also an older one the
sidebar no longer has room for), is not in the graph and does not count, until something brings it back to **Recent**.
One under **Finished** that still asks you something through the mailbox stays until you answer or dismiss the question
(**Mark as finished** in the graph dismisses it), and one that needs another project until both sessions are told, you
dismiss it, or it takes the need out of its status before you asked. A finished orchestrator
keeps its ring only while another session, a start, a handover or your own move keeps its project there, and never shows as stopped.
Otherwise its project is at rest (below), from where it opens.

**Hide after 24 h**, on the right of the switch, is how long a session at rest stays in the graph after its last
message. Press it and enter 1 to 720 whole hours; it holds for every screen of the app. It counts for every session
that is idle, waits for another session or was put off until tomorrow. A merged or closed one leaves after 12 hours or
after your number, whichever comes first, counted from the merge or from when you closed it. When you write to a session
after its merge, or its orchestrator sends it a new brief, that is new work: it no longer says Merged, and at rest it
stays for your number of hours after its last message, like any other. A goodbye after the merge or an answer to another
session is no new work. A session that works, asks you something or shows as stopped always stays, so
the number on **Graph** does not change. A question you dismissed keeps no session here. A project on the graph also shows
at least its two newest sessions, however old; a session that you marked as finished, or that automatic cleanup finished, is
not among them, and neither is an orchestrator. **Catch up** and the page assistant leave out the ones that are there only for that. An orchestrator
keeps its ring for as long as its project shows. A project leaves when its last session would leave by the hours, and the two newest do not keep it, unless its orchestrator
still has something to do or you put it on the graph yourself (below); one with an orchestrator then goes to the row of projects at rest. When nothing is left and nothing rests, the graph says so, and **See the quiet projects** opens **You**,
where the projects that can get an orchestrator are listed.

**Projects at rest** stand in a row at the bottom of the graph, on a phone above **You**: a small ring, the name and when the orchestrator, or without one its newest session, was last active.
A project is there when you moved it there, or when it has an orchestrator with nothing to do and no session that shows by the hours. One whose orchestrator's session is not found here is only under **Quiet projects**, unless you moved it down. An orchestrator has something to do while it works, asks you,
stopped before it finished, still owes a reply (also when you put it off until tomorrow), has a message coming in, or starts or hands over; it then stays on the graph
however long that lasts. One that only waits, for a reply or for a message of its own to arrive, stays for the hours of **Hide after**.
Press a project to open its orchestrator; the line under the title says when it was last active. When a project gets something to do, its ring rises
from the row to its place, on a phone at the top, and its sessions come out of it; when it comes to rest it goes back. With many projects the row
scrolls sideways. While the mailbox cannot be read, nobody can say who has an orchestrator, so there is no row.

**Move a project yourself** on a computer: drag it from the row to the map, or drag its ring or name from the map to the row.
Going up, a dashed ring shows where it will stand, on the side of **You** where you hold it; going down, the row keeps a place
for it. **Escape**, or a drop where it came from, changes nothing. Without dragging, and on a phone, open the project:
**Move up to the graph** or **Move down to the row** stands under the title. Your choice holds for every screen, also over a restart, until you
make the other one: a project you moved up stays however old its sessions are, and one you moved down rests although it has
recent sessions. What needs you still comes up. While something there asks you, stopped, works or has work left, while its
orchestrator has something to do or is changing, or while the assistant found something there for you, the project stays on the graph, and its panel and the
drag say why; one that you moved down comes up by itself for that long and goes back after it. When a
project turns out to be busy as you move it down, your choice is kept and a note at the bottom says that it goes later. When your
choice could not be saved, the note says so and offers **Try again**. It stays until you close it or move a project again. In a project you moved down, a
session that only waits for a reply and a message that could not be delivered do not show. A project without an
orchestrator can rest there too; when messages wait for its next orchestrator, the row says how many. Dragging anywhere else, also from on top of a session, still moves the map.

**All workspaces**, beside it, opens the list of workspaces: clear a checkbox to hide that workspace from the graph, and
check it again to bring it back. Each change applies at once and holds for every screen of the app. The list has one entry
per project, also when several workspaces belong to one repository, and also the quiet ones and hidden ones that are no
longer in the workspace menu. A repository that keeps its Git data in a folder of its own goes by its working folder, where git can tell which that is. A new workspace shows by itself. A hidden workspace leaves with its ring, sessions, lines and
cards, its share of the number on **Graph** and its place in the row and under **Quiet projects**. Only the graph changes: its sessions,
a handover and automatic handover go on, and **Workspace** and its menu stay as they are. The button then says how many are
hidden and how much waits for you there, such as **2 hidden, 1 waiting**, and the list says in which workspace. A session
in the graph that waits for one in a hidden workspace still names it. Once a hidden workspace is
removed from the workspace menu, its sessions in subfolders or in worktrees outside `.claude/worktrees` can show again. When all are hidden, the graph says so. On a phone
the sliders button holds both settings, with **Hide after** above the list; a number on it says how much waits for you in
hidden workspaces. **Escape** or a press outside closes the list.

Left of these, the header says how much of each account's **weekly usage** is left: green above 50%, amber from 50%, red from
25%. Where a limit comes in groups of models, it is the group with the least left. A window under 1100 px wide shows only the
account with the least left, and a phone only its bar and number. Press it for every account, with the time to its reset and
what the past 24 hours used, striped after the bar. It is the same reading as **Weekly usage** in the sidebar, which goes on
while the graph shows, also with the sidebar closed. **Escape**, a press outside or the button closes it.

**New session** (**+** on a phone) starts a session without leaving the graph, with everything the **+** form of Workspace has
(below). It opens for the project of the session whose panel is open, also from **New session** in the panel of an orchestrator or of a project's ring, else for the one you last used here. **Project** lists
the workspaces a session can start in, those with sessions on the graph first, and is searched by typing, also with a typo;
when only similar names match, it says so. Under the heading you read where the session runs; **Change worktree and name**
there opens the worktree and, for Claude Code, the optional name. A mode that skips approvals is named on **Start** and under
the message. Your request goes along when you choose another project, unless something is typed there already. After **Start**
the session opens with its chat, and stands in its project once it has written something. If you close the form first, the
start goes on, but the session does not open by itself. **Escape** closes an open menu first and the form second.

The browser remembers the view you chose. Switching keeps the open session, its unsent message, the open files and the
terminal. What Relay opens shows in Workspace; only **Catch up** or **While you were away** (below), when it has just opened by itself, stays over the workspace you already had.

In the graph each project has a ring for its orchestrator, with its sessions beside it and you in the middle (below the
graph on a phone). The lines come from the coding mailbox:

| Line | Meaning |
|---|---|
| Green, moving | A message still waits for a reply; the light runs towards the session that owes it |
| Blue, moving while it waits for a reply | Between two projects. Once nothing is due it dims over 30 minutes from its newest message and then goes, until the next one |
| Amber, moving | A session asks you |
| Red | The newest message was not delivered |
| Grey | Nothing is due. It dims over about an hour |

Nothing moves while the page is hidden or your system asks for reduced motion.

The messages of a blue line that is gone are still under **Latest with other sessions** on the panel of either session, for
each session's four newest exchanges. Press one to read them.

On a computer the graph is a map. Drag to move it, also from on top of a session, and scroll or pinch to zoom at the pointer; the buttons at the
bottom right zoom too. As you zoom out, names lose their second line and then hide, except those of the sessions that ask you. Close up, each session
also shows how far its change is. The graph keeps everything in view by itself until you move it. After that the view is
yours, also after a look at Workspace, until you press **Show all** or reload.

A session that asks you something travels to a queue under you, the longest wait first, and says which project it is from.
A small ring keeps its place in its project, and it goes back there after the answer. An orchestrator that asks keeps its
place, with an amber line to you. When what asks is outside the view, an amber label at that edge names it; press the
label to go there. Everything else stays where it is: a new session takes the place farthest from you in its project, and when one leaves, only those beyond it
close the gap.

With the keyboard, **Tab** goes to the map, to you, to the queue and then through the projects. On the map the arrow keys
move it; on a session or ring they go to the next one in that direction. **+** and **-** zoom, and **0** shows all. A phone keeps
its lanes, which scroll, and there a session that asks stays in its project.

Choose a session to open its panel, on a computer at the right. The graph moves aside for it and stays in use, so you can
choose the next session straight away; it moves back when the panel closes, unless you moved it. **Chat** is wider and lies over the graph. **Summary** starts with what the session is for, where it is now, what comes next and whether it needs you, in the assistant's words while it runs and else in the session's own. Then come how far its change is, its
own list of steps, what you decided and its latest messages. **Chat** is the conversation itself, with the same unsent
message as in Workspace. **Open in Workspace** shows the session there. Choose a line to read the messages between two
sessions. **Escape**, **✕** or a click on the empty graph closes it.

The line under the title names the session's model and thinking effort on both, such as `opus · high effort`. The
session's details in Workspace have the same values and say where they come from ([Model and thinking effort](#sessions-in-detail)).
For a Claude Code session an explicit choice shows, because its next message uses it. Where the choice is **Default** or not known, the line
shows what the latest reply used. A **Default** effort reads `default effort` when no reply says it: before the first one, when a reply names none,
and after you chose another model. What is not known reads as **unavailable**. For an
Antigravity session they are the choice made on this screen for its next message; without one they are unavailable, because
this app does not read the model Antigravity keeps. A reply's own tag names the model that wrote that reply, which can be an earlier one. On a phone with little height,
as over the keyboard, a panel with a message box leaves out the lines under its title.

On a phone the panel has a message box at its bottom, which stays in sight while the rest scrolls:

- **Summary** has the session's own, with the same unsent message, files and settings as **Chat** and Workspace. A question
  of the session, or a reply that asks, is answered in the box. A question asked through the mailbox, several questions asked at once
  and a follow-up question are answered in their cards, and the box is then folded behind **Message** or **Reply**.
- A shared feature has the box for all its sessions.
- **You** has one to ask the assistant while it is on, on a computer too.

There **Chat** covers the whole screen, the line under the title says when the summary was written, and a card that asks
another project keeps its messages under **What the app sends**.

When sessions of several projects say in their status that they build one feature, the **Summary** of each links to
**Part of a shared feature**. It shows every session with its project, stage and current step, who waits for whose reply,
what was decided in each, which merges first (or that they do not agree) and their messages with each other. A session in a
hidden workspace shows its name only. **Message both sessions** sends your text to each one that shows, as a message of its
own, and says for each how it went. **Send again** sends it only to a session that is not known to have it, also after a reload.
When a send is not confirmed, check that chat first: **Send again** then sends the message once more, except
to an Antigravity session that may still receive the first one. One that is **Queued** is not offered again, so look in its
chat if that queue stopped.

Choose **You** for **For you**: everything that needs you, in all projects the graph shows. One decision is open at a
time and the others stand under it, a line each. What other work waits for comes first, then what has waited longest.
Each matter is there once: a session that asks a question and repeats it in its reply has one card, and when its reply
asks something else too, the card says so. The numbers on **You** and on **Graph** count this list.

**A new decision comes up on the graph** by itself while you look at it: a small card above the projects at rest, with the question,
what it is about when the **Assistant** said so, and the answers. An answer there works as it does in **For you**, with the same 5
seconds. One that needs more than a press, or does not fit the card whole (an approval with a long request, say), has only **Open**. Close the card and it stays away; the decision is still in the list. Several come one
after the other. Otherwise a bar in that place says how many are for you and which is first; on a phone the line beside **You** does. **Ask**
beside it opens **Ask the assistant** while the assistant is on. Turn the card off with **Show new decisions on the graph** in
**You**, under **Assistant**.

While a decision is open in **For you**, the sessions it is about stay bright on the graph and the rest is dimmed.

**You have 5 seconds to undo.** When you press an answer, the next decision opens at once and a line says what is going to
which session. Nothing is sent before the 5 seconds are over, and **Undo** opens the decision again. Each answer has its own
5 seconds. If you hide, close or reload the page before they are over, the answer is not sent, and the decision is still
there. If the session asks something else by then, or you answered on another screen, nothing is sent and a line says
why. In Chat and Workspace, your message and the buttons act at once, as ever.

**Other answer** gives a field for your own words. **Later** puts the decision at the end of the list. **Dismiss** takes it
off your list for good and sends nothing; a new question of that session comes as a new decision. The kinds are:

- **A question**: a session asked through the mailbox. Press an answer or write one; the card shows the line that goes
  above it. A question whose answer waits in Antigravity's queue says so, and does not count unless that queue stops. If
  a send fails or is not confirmed, the decision comes back with the reason: check Chat, then dismiss it or send again.
- **Needs another project**: a session wrote in its status that another project must change too. The card shows every
  message before you send it, on a phone under **What the app sends**. **Ask \<project>** tells that project's orchestrator, in your name, that you approve one change session for
  this request, and nothing else, and then tells the session whom to talk to. A sleeping orchestrator wakes. If the first
  message fails, the second is not sent; if only the second fails, **Send it again** sends that one alone. When nobody can
  say whether a message arrived, look in the chat and choose **It arrived** or **It did not arrive**; nothing is sent again
  before you do. When Antigravity queues the first message, press **Tell this session** once it is delivered.
  **Keep it in \<project>** tells the session to stay in its own project. **Dismiss** sends nothing. The card leaves when
  both sessions are told, or when the session takes the need out of its status before you asked. A project without an
  orchestrator has **Start orchestrator** instead, and a name the app cannot match to one project cannot be asked.
- **Messages that wait**: what other sessions wrote to an OpenCode session does not go on without you. The card names who sent the
  first message and why it stopped. **Go on** and **Remove** act at once. When that session was archived or deleted, the card
  names the sender of each message and has only **Remove**, without **Later** and **Dismiss**.
- **An approval, a prompt or a reply that asks**, with the same controls as in the conversation. An approval shows the whole
  request. Two requests of one session are two decisions.
- **A handover** or **a new orchestrator needs you**: a handover or start (below) that goes no further without you.
  **See what it needs** opens the panel with its buttons.
- **What the assistant found** (**Assistant**, below), with two answers it wrote. The session gets exactly the words on the button.
- **Go on with a session that stopped?** A session with work left that has been quiet for 15 minutes, asks nothing and waits for
  nobody, or an orchestrator that owes a reply. **Continue** sends the message on the card. **Remind me tomorrow** hides it until
  the next midnight. **Mark as finished** takes it off the graph and moves it to **Finished**, as the check mark in the
  sidebar does. An orchestrator has **Close** instead: it stops counting. The session itself does not change.
  When the session can no longer get messages (below), as after its worktree was removed, it cannot go on. The
  card says so and has no **Continue** and no **Other answer**. Its chat stays readable.

**When a session can no longer get messages**, because its folder on this computer was removed and nothing runs it, your
words go to its project's orchestrator instead. The form names the orchestrator before you press and shows the line that
goes above your words, which says which session they were for. It does so for an answer to a question or to a reply that
asks, for **Tell** and **Keep it in**, for the message the assistant wrote for you, for **Message both sessions**, and in the
session's own message box, in **Chat**, Workspace and a phone's **Summary**. There the button reads **Send to \<orchestrator>**, files go along, and
the box then says who got the message, with **Open its chat**, because it does not show in this one. A message to a session whose latest reply
asks something counts as the answer to it. If who can
get it changes before the message goes, nothing is sent and the form says so. When the project has no orchestrator, or
the session is the orchestrator itself, the form says that nobody can get the message and has nothing to send. A draft in
the message box stays. While a
worker still runs in the removed folder, or when the app cannot tell, messages go to the session as always. A message that
may have arrived in one place does not go to the other: the app tells you to look in the chat first. This holds for 7 days
from the last try, and longer while the message still waits in a queue, also when the app's server restarts or stops in the middle of a send. A message that waited in Antigravity's queue at a
restart counts as one that may have arrived. What you write in the
orchestrator's own chat is a message for the orchestrator, so this does not hold it back. If the app cannot save or read its record of these
tries, it sends none of your messages except **Ask a project**, and says why. Approvals, forms, settings and comments on a design never go to the orchestrator. The message
box has no **Resume** then, because a session without its folder cannot run again.

**Ask a project** in any session's message box does the same with what you wrote there: choose the project, read both
messages, then press **Ask \<project>**. Once the orchestrator has the request, the text leaves the message box, unless
you changed it meanwhile. A request that reached that orchestrator does not go again in the same words; the form says when
you last asked, and other words can be asked. It is not offered with files attached, for a session on another device or for one that can no longer get messages.

Under the cards, **Quiet projects** lists the projects that are not on the graph, without the hidden ones: each that you moved down or that has an
orchestrator, and each Git project of the workspace menu on this computer that can get one. Each says which it is. One with
an orchestrator opens it, with its **Summary**, **Chat** and handover, however long ago it last wrote. When
that session is not found here, the panel says since when it has had the role. While the mailbox
cannot be read, nobody can say who has an orchestrator, so the list is left out.

**Catch up** tells you where all your work stands while the **Assistant** (below) runs. It opens by itself when you come back, as
**While you were away** (next) does, and the button **Catch up** at the top of **You** opens it at any time. It starts with one or two sentences on all of it. Then each project
has one line for each session on the graph, but for those there only as one of a project's two newest: what you get from it, how that is, and one state. Lines in which something changed since you were
last here are bright, the others muted; **Done** always is. Choose a line to open the session. A session the assistant has not described yet has
its title and what it last said of itself.

- **Needs you**: it asks you something, or a decision of its own waits for you. What only the assistant found does not
  count here; it stands in **For you** and in the session's **Summary**.
- **Stuck**: it waits for a session that waits for it, or for one that stopped.
- **Stopped**: work is left, and nothing wakes it.
- **Nearly done**: its change was handed back.
- **Moving**: it works. **Waiting**: it is at rest, or waits for one that goes on. **Done**: its change is in, or you closed it.

This app works out the state; the assistant only writes the words. On a computer your decisions stand beside the lines, and **Show the graph** makes the panel
narrow again. On a phone **Go through 3 decisions** leads to them.

**While you were away** takes its place while the assistant is off, cannot run or has written nothing yet. One check that brought no answer changes nothing. It opens by itself when you come back after a quarter of an hour or more without the app on any of
your screens, if something happened. It names the session you were at and what it was doing when you left, shows the
list **For you** as it stands now, and then says what each session did meanwhile: asked you something, was merged, stopped
with work left, could not deliver a message, got review findings, was handed back, started or had other new activity. Each session is
there once, with the most important of these, and choosing its name opens it. It is a record of that time, so it does not change as the sessions
go on; only the cards do. It lists 12 sessions and counts the rest. A hidden workspace adds nothing to it.

It opens on one screen only, once, and never over an open session, an unsent request or the **+** form. Later, and on your other
screens, the button with its times at the top of **You** opens it, until you are away again. No agent or model is used for it.

**Assistant**, in **You** under the cards, reads what your sessions write and explains it in plain words. It is off until you
press **Turn on**, and you choose its agent (Claude Code or Codex), model, effort and how often it looks. For Claude Code it
suggests sonnet. The text of all shown sessions goes to the chosen agent; nothing of a hidden workspace does.

- On a decision it writes the question in a few words, what it is about and what each answer leads to, and it may mark one as
  **Suggested**. The answers stay the session's own. **Explain more** shows a longer explanation and the session's own
  words with their time. A decision it has not explained yet shows as before, with a line on what the session is for.
- On an approval its words stand under the whole request and the buttons, marked as the assistant's and folded on a phone. It
  suggests nothing there.
- For a reply that asks, it may write two answers. It may also add a decision of its own to the list: a question that newer
  messages buried, or work that waits for nobody. It quotes the words this is about; one whose words are not there is left
  out. **The session receives exactly the words on the button you press**, after the 5 seconds in which you can undo it.
  When that session is merged or closed, or can no longer get messages (above), the project's orchestrator gets them instead, under one line that says what they
  are about. The card shows that line and names the orchestrator before you press. With no orchestrator the card says so and has no answers.
- It is one session without tools. Session text can hold instructions, but the assistant can run and send nothing: without
  your press nothing it writes goes anywhere. All of it is shown as plain text.
- **Dismiss** takes a decision of its own away, also from later checks. One you answered does not come back either. Once you
  write to that session, it waits for the next check to say whether it still holds.
- It looks every 5 minutes unless you change that, and only at sessions with something new: a message, a changed status or
  another decision. The others keep their words and cost nothing. The first look comes as soon as you turn it on, and
  **Check now** looks at once. One look sends at most 60 KB of text, about 23,000 tokens; what
  does not fit goes with the next. A look at one changed session takes about 2,600 tokens. Its chat keeps the looks before it, and those count again.
- **Ask the assistant**: write a question in the box under **You**, press **Ask** on the graph, or, for one session alone, **Ask the assistant** in
  that session's panel. The answer is one sentence and at most three numbered points, each with its session and the time of
  what it rests on. The same numbers stand on those sessions on the graph, and the rest is dimmed. On a phone, **Show on the graph** steps through them.
- A question goes at once. When a check is under way it waits for that check, and the panel says so. It answers one question at a
  time. One about all sessions takes about 14,000 tokens with 20 sessions, one about a single session about 6,000.
- Asked to, it writes a message for one session. You can change it, and it goes only when you press **Send**, after 5 seconds in
  which you can undo it. **Discard** leaves it unsent.
- The app keeps the last 50 questions and answers itself, so they stay when another session of the assistant takes over; **Earlier answers** under
  **Assistant** opens them. The checks never show there. One about a workspace you hide goes out of sight with it. A question that may not have arrived is not sent again: ask it anew.
- **Pause** stops it at once, and what it last said stays with its time. When a session could not be stopped, the panel says so and
  **Stop again** tries once more. After four looks or questions, at half of its context, or for another agent, model or effort, a
  new session takes over at the next look and gets what the last one wrote. After you hide a workspace it was told of, a
  new one takes over too. What it wrote while it knew of that workspace no longer shows, and it reads the other sessions anew. A session that has to end before it answered a look is stopped, and the next
  one waits for **Try again**.
- When it cannot be shown to have no tools, nothing is sent and the panel says why. This happens after an update of Claude
  Code or Codex to a version this app was not checked with. If the other agent can run, **Use Codex instead** (or Claude Code)
  switches to it. What needs you stays in the list, in the words of your sessions. Nothing is sent or shown either while the list of hidden
  workspaces cannot be read.
- When a start or a check may or may not have arrived, it is not sent again. **Start again** tries a new start. After a start
  that was refused, the panel says why and **Try again** does so.
- No session can message it through the coding mailbox.

Its sessions are not on the graph and count nowhere. The recent sessions of all projects show the newest as **Assistant**, and so does the
workspace that holds this app's data folder, if one does. With Claude Code the assistant works only on Linux, and it may ask you once to trust
its empty folder.

A ring without an orchestrator, or a quiet project without one, opens **Start orchestrator**: the agent, model, effort, permission mode
and start message of the new session, kept for that project apart from the **+** form. The app adds one line that asks the
session to take the role, shown under your message. A permission mode that skips approvals is named on the button.

An orchestrator's **Summary** has a filled block, **Handover**. It says how full the context is and since when the session has the
role. Under **The new session** stand the agent, model, thinking effort and permission mode that the next orchestrator starts
with, also where they are on Default. Press one to change it. The app saves it at once for this project, for the button and for
automatic handover alike, and **Hand over to a new session** waits until it is saved. If the save fails, the block says why and
shows the choice from before. **Edit** changes the start message, which counts once you press **Save message**. A permission mode
that skips approvals is named on the button. **OpenCode** can lead only with
[the coding mailbox's plugin](../packages/coding-mailbox/README.md#opencode) in its settings. Before the app asks the old session to hand over, and
again before it starts the new one, it looks whether OpenCode has the plugin in this project, lets the session use it, and offers the chosen model. That starts the app's OpenCode server, and starts a resting one that lacks the plugin again.

**Hand over to a new session** does this, step by step, and the panel says where it is:

1. The app waits until the session ends its turn and the review it has in hand (**Ask now** skips the review, and also an answer that its
   last reply asks of you). It checks that a new session with the saved choices can start, then asks the old one to write down what the next one must know and to give up the role.
2. Once the role is free, a new session starts with the project's saved choices and takes it, with the handover and the
   messages that came meanwhile.
3. Once the new session holds the role, the old one is stopped after its turn. **the session before** still opens it.

The choices stay in the block until the new session starts, so you can still change them during a handover. While you edit the
start message, save or cancel it before you hand over. If the saved permission mode was changed
elsewhere since you looked, a press that would start a session does nothing but show the new mode. The first **Hand over** saves the choices it shows for
the project, so a later change of the workspace's own mode does not change them.

**Cancel handover** works until the old session gave up the role; one that was already asked is told to keep it. An OpenCode
session takes no message while it works, so the panel then says that it was not told, and **Try again** tells it once its turn has ended.
**What the app sends** shows every text. **Hand over by itself when the context is 80% full** does the same without a press,
for that project only. It asks you first each time when the saved permission mode skips approvals, and after a handover
that you cancelled or that failed it leaves that session alone until you turn the setting on again. Turning it off stops
it before the next step that starts or stops a session. The app cannot tell how full the context of an Antigravity or OpenCode
session is, so you cannot turn the setting on for such an orchestrator. If it was on already, it stays on and does nothing until another agent
has the role.

When a step fails, the panel says why, and nothing is done twice by itself:

| What happened | What you can do |
|---|---|
| After 10 minutes the old session is still in a turn, or the app cannot read what it does | Wait, or **Start fresh** if it no longer works on anything |
| No handover after 10 minutes | **Try again**, or **Start fresh**: a new session takes the role without a handover |
| OpenCode does not have the mailbox's plugin here, or the app could not see whether it has | Nothing was asked or started. Add the plugin and **Try again**, choose another agent, or cancel |
| The new session did not start | **Try again**, trust its folder, or **Give the role back** to the old one |
| It has not taken the role after 5 minutes | **Ask it again**, **Give the role back** or **Stop waiting** |
| Nobody can say whether it started | Look for it among the project's sessions. The app starts no other one for this handover |
| The old session did not stop | **Stop the old session** or **Leave it running** |
| Another session took the role | The handover ends, and the old session runs until you stop it |

An unsent answer is kept like an unsent message. An answer to a session's own words is that conversation's unsent message,
so it is the same in Chat and in Workspace; when that message has files or mentions, the card opens Chat to finish it. When
a card leaves, comes in above others or has nothing more to answer, the cards take no click for a second. A merged change leaves the graph at most 12 hours after the merge, unless its session gets new work. When the
mailbox cannot be read, the graph shows the sessions without lines, and says why.

### Mention another session

To have one session message another, type **@** at the start of a word in the
composer. A list opens above it with the other sessions of this conversation's
workspace, most recent first, with their agent, status and branch. Keep typing to
filter by title; up to three matches from other workspaces follow under their own
name. **All workspaces** (or **Tab**) lists the recent sessions of every workspace,
grouped, this one first, and **This workspace** (or **Tab** again) goes back.
**↑**/**↓** and **Enter**, or a click or tap, choose one; **Esc** closes the list and
keeps what you typed. An @ inside a word, as in an e-mail address, opens nothing.

The chosen session's name goes into your text, and a box under it shows what the
send adds: one line per session named in the text (`@name = agent:session-id`,
its workspace and branch, never its folder) and one line telling the agent to use
the coding mailbox's `send_to_session`. The message carries exactly that, and the
conversation shows it. The agent then sends through the mailbox; this app never
delivers anything to the mentioned session itself. **×** removes a mention and its
name from the text, and deleting the name removes the mention. Mentions stay with
the draft (in this browser, for a day) and go when it is sent. A Codex conversation
on another device shows greyed out: the mailbox cannot reach it. In a conversation
on another device, @ lists nothing and a send adds no references: Codex runs there
with your MCP servers turned off, so its agent has no coding mailbox.

## Conversations

Long conversations open at the newest 20 entries. Scroll to the top or select
**Show earlier messages** to reveal another batch. The app uses the entries it
already fetched first, then reads an older page from the transcript.
Pending approvals and questions keep their entries available. Browser Find searches
the entries currently shown.

Each message shows its date and time, in this browser's local time and format;
the year appears only for a message from an earlier year.

### Files a session shows you

A session can show you a PDF, a picture, an HTML page, a Markdown document or a text file. It appears as a card in the
conversation, where the session showed it, with its title, kind, size and file name. Press the card to open the file over
the whole screen, on a computer or a phone. **Close** or Escape returns you to the same place.

- A file that came with a question also stands on the question's card in the graph, under its text. Reading it keeps the answer you began.
- Zoom a PDF or a picture with two fingers, a trackpad pinch, Ctrl and the wheel, or the buttons. **Fit** shows the whole width.
- An HTML page is a still picture of itself: its scripts, buttons, forms and links do nothing, and it loads nothing from outside.
- Links and fields in a PDF do not work, and its text cannot be selected. A PDF with a password or more than 2,000 pages does not open.
- A file opens for one day. A file that came with a question opens until the session closes that question, and one day
  more. After that, or when the session takes it back or replaces it, the card says so.

The session needs the coding mailbox (`packages/coding-mailbox/README.md`).

### Links to files in a reply

When a reply links to a file in the session's own folder, press the link to open the file over the whole screen, on a
computer or a phone. **Close** or Escape returns you to the same place. A file link has a dotted underline.

- PDFs, pictures, HTML pages, Markdown and text open as above. Any other text file opens as code, with line numbers and
  **Find in file**. A link that names a line, such as `src/plan.ts:42`, opens the source at that line.
- The app reads the file when you press, so you see it as it is now. When it cannot open, the screen says why: it has
  moved, for example, or it is too large (the limits are 32 MiB for a PDF or a picture, 8 MiB for a page and 512 KiB for
  other text).
- A link is plain text when it leads outside the session's folder, to a file the app cannot show (such as a zip or an
  Office file) or to this app's own address. So is every file link of a session on another device, or in a folder that is
  not in the workspace menu. Open files on a device from **Files**.
- Pictures inside a reply show as their description.

## Browsing code

Selecting a session in the sidebar opens **Chat** and reveals its worktree, including
when reselecting the current session from **Code only**. Browsing a different worktree or workspace
keeps the conversation and its draft open; the header identifies the code's worktree,
which the terminal dock shares, and the conversation keeps its own branch label. The folder picker
opens as a dialog, so adding a folder or cancelling preserves the session and draft;
adding one shows it in the code pane, which closes the previous worktree's terminal. An unstarted form stays in its original workspace when a folder
is added; the new folder is available in the workspace menu. Open file tabs,
expanded folders and reading positions are retained per worktree while the screen is
open. **Review changes** shows uncommitted changes against HEAD; a changed file's
**Code / Diff** buttons switch views; each tab keeps its own mode. Markdown files
(`.md` and `.markdown`), including READMEs, open as a formatted **Preview** with
headings, lists, tables and code blocks. **Source** shows their read-only text;
search results with line numbers always open Source. Preview and Source keep
separate reading positions. HTML is escaped, images appear as alt text, and relative
links stay text; external HTTP(S) and mail links remain clickable. A search jump
is applied once, so later scrolling is preserved on deployment reload. The file browser cannot edit the source, stage, accept or revert changes. Unsupported languages remain plain text.

## Preview a UI design

Put a standalone HTML file such as `.design/index.html` in the worktree.
**Design** shows the number found, including in subfolders, even when Git ignores
the folder. Press **Design** to open the most recently changed design full screen,
on a desktop and a phone screen side by side (see **Compare desktop and phone**).
Its file name opens a menu of the other designs, the open or changed HTML files
elsewhere in the worktree and, in a matching session, **Add design brief to draft**,
which asks the agent for a new file under `.design/`. Above the designs, the menu says
when only some could be listed, or why the last check for them failed; after a failed
check it keeps the designs it found before. On this computer the menu
also lists **Other saved versions**: designs with saved versions but no working file
in `.design/`, such as one you deleted or started with **New design**. When only some
designs could be listed, one whose file still exists can appear there too. Choose one to open
its version tree. On local Linux and WSL the menu has **New design** (see **Branch a
design**). **Versions** and **Source**
beside the file name leave the canvas for the version editor or the read-only HTML. With no
design files, **Design** shows the Design pane in **Code only** instead, with the
brief, the latest saved version and other HTML files.
On a phone, expand the session header first.

An HTML file opened from the sidebar previews in the code pane. **Fit** uses the pane width. **Phone** (390 px),
**Tablet** (768 px) and **Desktop** (1440 px) set the layout width and scale down
to fit. While the page is visible and the graph does not show, Design checks for file changes about every
five seconds, and at once when you come back from the graph. If the host provides file timestamps, the canvas and Files preview
share up to three recent HTML files in this tab. Close and reopen
**Design** to reuse the preview. When Design detects a change, it downloads
the updated file in full. Switching worktrees or reloading the page clears
the cache.

**Source** shows the read-only HTML. **Request changes** adds the file
name and preview width to your draft in a matching session. Finish the instruction
and press Send when ready.

On this computer, the canvas and **Preview** can show working HTML files up to
8 MiB. **Source**, **Versions** and previews from another device keep the
512 KiB limit. For a larger local file, choose **Preview** in its tab.

While a design loads, the preview shows elapsed time and how much of the
response has arrived. After 10 seconds without new data, you can keep waiting
or choose **Retry** to cancel the read and start again. For large files,
**Preparing preview** means the response is complete and the browser is
getting the HTML ready to display.

To use an interactive viewer, choose **Download HTML** in the canvas or preview
toolbar. Inside Relay this opens a new tab. Choose **Save HTML file** there,
then open the download in your browser. Only open files you trust.
Scripts can run outside the app. The download contains the local working HTML
as last loaded, including embedded assets. It does not bundle linked files.

Use a standalone `.html` or `.htm` file with inline CSS, inline SVG and images
embedded as `data:` URLs. The sandbox supports native controls such as checkboxes
and expandable sections.
Scripts, form submissions and linked resources such as images, fonts and stylesheets
are blocked. CSS animations and transitions play only in the **Design** canvas.
There, a design that moves, fades or filters more than 200 elements at once is shown
without motion, as each animation ends, and the canvas says so in interaction mode: that many can use up a phone's memory and
close the app. Its controls still work. Choose **Download HTML** to see all of its
motion in your browser. Files with a meta refresh redirect open only as source or diff.
Chat snippets stay in the conversation.

### Comment on a design

Choose **Comment** in the canvas toolbar, then click the part of the
desktop or phone layout you want to change. A pin marks the spot. Write
your comment beside it, or in the sheet at the bottom on a narrow screen.
Under the heading you see what is sent with your comment: the file, viewport,
CSS selector and short label. Characters of a file name that would not show
appear as codes such as `\u{200b}`. Click the heading to fold it.

The note goes to the session open in this worktree. **Change**, or no
open session there, lists the five sessions in the worktree used most
recently; with more, type part of a title, agent or id to find one, and
Enter picks the first match. Choosing another session opens that
conversation.
**Send** sends the comment to that session as a message of its own. The canvas
stays open for the next one, and a draft in the session's message box stays as
it is. The button says **Queue** when the message waits for the current turn, and
**Resume and send** for a stopped Claude Code session. A session that waits at a
prompt, an approval or a question of its own form takes no comment until you answer it in **Chat**. One whose reply asks
you something takes the comment as your next message.

If a send fails, the comment stays with the reason. Send it again, or choose
**Add to draft** to put it in the session's message box and open **Chat**.
If the send could not be confirmed, check the conversation first: the message
may have arrived. If it isn't there, choose **Add to draft** and send it from
**Chat**. If a stale record stops a Claude Code session from resuming, **Chat**
is also where you clear it.
Close the note with **×** or Escape to cancel. If the working file
updates while you type, pick the element again. The canvas
keeps your words while you do this. Closing the canvas discards any
comment you haven't sent.

### Compare desktop and phone

The canvas opens in interaction mode; **Desktop + phone** above an HTML preview
in the code pane opens the same canvas. The desktop
viewport is 1440 × 900 and the phone is 390 × 844. In the floating toolbar,
choose the pointer to interact with either screen, the hand to pan,
or **Comment** to pick an element. Scroll the mouse wheel, or pinch on a
trackpad or touchscreen, to zoom around the pointer; **+** and **−** zoom too,
and the percentage fits both screens again. Drag the canvas background, or drag
with the middle button, to move around. In **Comment** mode, a drag across a
screen moves the canvas and a click picks. Each screen scrolls
independently in interaction mode, where the wheel over a screen scrolls that screen. Try native controls, CSS menus and
animations. Workspace scripts, external assets and form submissions
stay blocked.

Saved and edited snapshots and files containing `<noscript>` support comparison
only, without motion. Pick elements from a working file without `<noscript>` so that the
redirect check and the browser parse the same markup.

For a larger design, keep templates and styles in separate source files, for
example under `.design/src/`. Have the agent generate one self-contained
`.design/index.html` after edits. The app previews and versions the resulting
HTML. It runs no build and does not include the source files in a snapshot.

### Branch a design

Choose **Versions** on a preview or HTML file to capture its current contents.
Name the version and choose **Save version**. By default a new snapshot branches
from the latest available version of that file. **Parent** changes the branch
without replacing your draft. **Use open file** brings back the captured HTML
after you inspect a different version.

To start from scratch, open the canvas's file menu, enter a name and choose **New
design**. This leaves the canvas for the version editor. If you have an unsent
comment, send or cancel it first. In a worktree with no design files, the same
field is under **Version trees** in the Design pane. The name identifies a tree under `.design/` and the screen adds
`.html` if needed. Write or paste HTML, choose **Preview**, name the version and
save it. This creates a snapshot only. **Copy HTML** lets you take it elsewhere.

Select any version to see it again. **Edit HTML** changes a copy. Save twice
from the same starting point to create two branches. Save before reloading.

On local Linux and WSL the app saves up to 500 snapshots per worktree, each
up to 512 KiB. Other hosts support preview only. On another device,
Design shows working files and skips version history. Each save adds an HTML file
and JSON metadata under `.design/.versions/`. Keep those files together to
preserve the tree. The original HTML can change or disappear independently.
Saving never stages files or commits to Git. Git can see the files unless
you ignore `.design/` or just `.design/.versions/`.

## Search

Search the selected worktree by filename or literal text (case-insensitive), then open
a result at its line. Git searches cover tracked and unignored files; ignored files
can still be opened in the explorer. Non-Git added folders use a bounded directory
walk. Git metadata is hidden, symlinks are listed but never followed, and binary,
non-UTF-8 or files larger than 512 KiB show placeholders in Source. Directories show at most
2,000 entries. Searches examine at most 10,000 candidates, 16 MiB of text and five
seconds, and return at most 200 results; partial results are labeled. Claude
Code's daemon control key and the password and output of this app's OpenCode server are excluded by path
and file identity from text reads, text search and diff content. Hard links are
excluded too, and so is any file that begins as that password does, such as a copy; a missing key does not prevent
ordinary browsing.

## Ask agent, refresh and terminal

**Find in file** searches the current document. Select code and choose **Ask agent**
to append its relative filename, line range and exact displayed text to the current
conversation's draft. This requires a send-capable session in that same worktree and
a selection of at most 20,000 characters. Review or edit the draft, then explicitly
press **Send**. Nothing is sent by browsing, searching or choosing Ask agent.
Open files and their changes refresh every five seconds while visible, and at once when you
come back from the graph; **↻** refreshes the explorer. A changed file keeps its reading position where possible and clears its
old selection. The terminal is your login shell in the code pane's worktree, opened
only by clicking **Terminal** at the bottom of the code pane, choosing the **Terminal** layout or
pressing its **Open the terminal** or **Open a new shell**. It works the same for
every agent's conversations and a worktree browsed with no session. It stays open when
collapsed, in any layout, on **+**, a draft or the home view, and while sessions in
the same worktree are shown, and closes when the code pane shows another worktree, when you leave the screen or when
the shell exits. A folder outside every workspace has no terminal until you add it
with **Choose a folder…**. The shell starts with the environment this app's server
started with, minus this app's own settings and the launcher variables listed in
[Setup](setup.md). A paste the shell is not reading is refused once about 1 MB of
keys waits; the dock says so, and those keys are not typed.

If Claude Code cannot say which of its conversations run, the sidebar still lists
them, with that warning, and the workspace stays available for browsing.

## Workspaces

**Open workspace…** lists the workspace with the latest session update first.
An update in any worktree counts. Workspaces with no sessions come last.
The order refreshes with the sidebar and keeps your selection.

Use **✕** then **Confirm** to remove any workspace from the menu. Its files and
sessions stay in place. Configured targets remain available to Relay and keep
their settings. To restore a workspace, use **Choose a folder…** and pick its
folder again.

**+** starts a session in an existing worktree, or in an added folder outside Git.
Its form shows the workspace's agents as cards to pick from, then one composer card:
for Claude Code an optional session name, the request, the settings as pills
(**Worktree**, **Model**, **Effort**, **Permission**) and, beside **Start**, the branch
it runs in. An added folder allows every agent, is kept in the data folder and is the screen's
alone: Relay operations and drafts use only the targets file. Under each workspace's name,
the menu says how many of its sessions are working and how many wait for you, and marks
**Finished** a workspace where a session this browser saw working has since stopped
without asking for you, until you show that workspace; the closed picker sums the
other workspaces. A listing whose `warning` says it could not tell which sessions run
raises no mark, and the marks stay in this browser across reloads. A workspace with none of these shows its folder there
instead, one in your home folder as `~/…`. A click anywhere else on this screen closes the open
workspace menu, and that click still does what it would have done.

Typing while the workspace menu is open searches it: the picker becomes the search field, and the
menu lists the matching workspaces with the matched text underlined; one found by its folder or device shows that line
in place of its counts. Every typed word must be in the workspace's
name, its folder's own name or its device's name (the folders above it do not count), or be close to a word of them, as
in Relay's tab search without its picks and its search by meaning: the word's letters in order (`rsrch` finds
research), or a typo away (`stokc` finds stock; none in a word of up to three letters, one in up to seven, two in a longer
one). An exact name comes first, then names that start with the text, then the rest, close spellings last; among
equals the open workspace is last. **↑** and **↓** move the highlight, **Enter** opens it, **Esc** clears the search and,
pressed again, closes the menu. The arrows and **Enter** also work on the whole menu before you type. When nothing matches, **Choose a folder…** takes the highlight. On a touch
screen the search button in the open picker brings up the field and the keyboard.

The server owns the session model: its readers turn each agent's own records into blocks, and
the page draws the server's snapshots.

## Remote devices

A workspace on another device (a laptop, a workstation, a robot; set up in [setup](setup.md#devices)) shows
its device beside its folder, in the workspace menu (`Robot 01 · /home/robot/ws`) and under its name. Opening
it connects to the device over SSH; until then nothing reaches the device. Files, search and **Review
changes** read the device's own worktree, with the same limits as here. Two devices with the same folder are
two workspaces, and nothing of one shows in the other.

When the device cannot be reached, the workspace says why and what to do: the host key is not verified
(connect once with `ssh` in a terminal and check the fingerprint), SSH could not sign in, the device could
not be reached, or its Codex executor does not match this server's Codex (the message names the files it
needs). Nothing falls back to this computer.

**+** on such a workspace offers only Codex, and only when the device allows it; a workspace only browsed
says so instead. Codex then reads, edits and runs commands on the device, while its sign-in, its model
traffic and the conversation stay on this server. The conversation's page and details name the device, and
it stays on that device across reloads, restarts and resumes. Its approvals are answered only on its own
page. Files cannot be attached there yet, and the Terminal layout is for workspaces on this computer only.
A message whose answer did not come back is not sent again: check the conversation first.

## Sessions in detail

- **Deployment refresh.** Open screens check the running version every 15 seconds
  and when they return to the foreground. A new build reloads the screen and
  restores its workspace, open view, worktree filter, code tabs, pane layout and unsent text.
  Reload waits for screen writes, selected attachments, pending canvas comments, unsaved design edits or
  version names, live terminal streams and
  a conversation reading position that depends on a fetched page.
  Restarting this app ends any terminal's shell; the refreshed screen leaves the terminal closed until you select Terminal again.
- **Loading a session.** Switching sessions cancels the previous read. If the
  session takes longer than 15 seconds, you can keep waiting or choose **Retry loading session**
  to start a fresh read. Retry is also available after a failed read. It never resends a message.
- **Damaged files.** When the app found one of its own data files damaged as it started, and refuses something
  because of it, the foot of the sidebar names the file and says what to do, for as long as it is damaged. It goes away by itself after the repair, at most 15 seconds
  later. What the app refuses meanwhile is in [setup](setup.md).
- **Live updates.** A screen that is shown keeps one update stream open, and a screen in a background tab keeps
  none; it reads what it shows again when it returns. A browser opens at most six connections to this app for all
  its tabs, and each shown screen and each open terminal holds one, so keep at most five of them open at once, or
  the screens' requests wait.
- **Plans.** When Claude Code says its plan is in the sidebar or ready for review, a
  **Plan** bar appears above the conversation, with the time the plan last changed.
  Click it to read the plan; click again to close it. An open plan follows the agent's
  edits and stays in place while messages arrive. To comment on it, or to tell the
  agent to start, send a message as usual. A plan that Claude Code (in plan mode) or
  Codex proposes in the conversation itself shows its text under **Plan proposal**.
- **Finish a session.** Under **Sessions → Recent**, click the check mark below
  the pin on an idle or stopped session. It moves to **Finished**. You can
  still open it and read its history. The arrow beside it restores it to
  **Recent**. Sending a message, resuming it or a new prompt or reply in its
  transcript also brings it back. Finishing leaves the worker and its files
  alone. Finishing a session by hand frees a spot in the 30 most recent
  sessions. Pins stay visible beyond that limit. **Finished** shows up to
  30 sessions. The session's age still shows the last transcript write.
  In the graph, use **Mark as finished** beside **Open in Workspace** on the
  panel of an idle or stopped session that is no orchestrator, or on the card
  of one that stopped. If it still asks you something, you confirm first, and
  its open mailbox questions are dismissed with it. If it still needs another
  project, or your message is on its way, it says to deal with that first. The
  session leaves the graph at once. The bar that says so has **Undo**, which
  also brings back the questions it dismissed (not after a restart of the app),
  until you open something else. If the finish is refused, the session comes
  back and a bar says why.
- **Automatic cleanup** starts off. Click the sliders beside **Finished**,
  enter the number of days without activity and choose **Save**. On each
  refresh, idle and stopped sessions that old move to **Finished** across
  all projects and browsers, also one whose process has exited after its last
  reply asked you something. Cleanup skips pins, working sessions, and sessions
  that wait at a prompt or ask you something while they run. It leaves the other rows and workspace activity
  counts unchanged. Older sessions won’t take the places it clears.
  Restoring a session starts the clock again.
  Clear the field and save to turn cleanup off. Sessions you finished by
  hand stay finished. Neither choice deletes history. Both also take a
  session out of the [graph](#workspace-and-graph).
- **Sessions another app started** ([`startApps`](setup.md#targets)) show in **All projects** only while they
  work, wait at a prompt, ask you something or are pinned, or while their agent cannot say what runs. Once they
  end, also when you finish them by hand, they are only in their own workspace's lists, so many short ones never
  push out your own sessions. That holds also after you send one a message. **All workspaces** in the
  [@ list](#mention-another-session) leaves the same ones out, except those of the conversation's own workspace.
  A session whose start the app could not confirm has no record of that app and shows as your own.
- Click the pin beside a session to keep it in **Pinned** above the recent
  sessions, even after it drops out of the 30 most recent. Click it again to
  unpin. Workspace and worktree filters still apply. Pins are kept in this
  app’s data folder.
- **Codex session titles.** When you start a local Codex session from **+**,
  the app asks Codex for a short title in the background. This uses one extra
  model request on a temporary copy of the first turn, including attachments.
  Codex may start your MCP servers and run your session-start hooks again
  for that copy.
  The title appears in the sidebar and chat header. A name you set here takes
  priority, followed by Codex’s own name, then the generated title.
  Until a title is available, the app shows the start of your request without
  the attachment paths. This also works for older sessions. Opening a session
  never requests a title.
- **Rename** a session by clicking its title in the session header: Enter or
  clicking elsewhere saves, Escape keeps the old name. The name is saved in this
  app's data folder only; the agent keeps its own name for the session.
- **Claude Code name.** Other Claude Code sessions reach a session only by the
  name in Claude Code's list, never by its ID. For a running Claude Code
  conversation the header's details show that name below the session ID. The app cannot
  change it for a session that already exists; name a new one in the **+** form.
- **Other sessions under the same name.** When other running Claude Code sessions
  share the conversation's Claude Code name, the header says so: while they run,
  other sessions cannot reach this one by name. It lists each one's short ID and
  status. **Stop** on a background one asks for confirmation, then stops that
  session; its conversation is kept. One running in a terminal is stopped there.
- **Stop** asks for confirmation, including the composer's Stop buttons and Escape shortcut. Cancel keeps the run and your draft.
- **Model and thinking effort.** For a Claude Code session the header's details show
  **Model** and **Thinking effort**: a background job's saved model or effort,
  or **Default** when the job saved the agent's own default, with what the latest reply used, such as
  **Default, last used medium**. With no saved choice known, it shows the
  latest reply's as **Last used model** and **Last used thinking effort**.
  The effort comes from Claude Code's transcript, where some versions may not write it.
  A value nothing reports shows as **Unavailable**. The saved choice is read
  only on Linux and on Claude Code versions whose job format was checked; the
  header updates when Claude Code saves a new choice for the open conversation,
  also one made in its terminal. The composer's **Claude Code** menu asks you to
  choose; the header shows what is in use.
- **Claude Code tool permissions.** With the hook set up (see
  [setup](setup.md#claude-code-permission-hook)), a Claude Code background
  session that asks to use a tool shows a card at the end of its conversation:
  the tool, its whole input, and **Approve**, **Always allow** and **Deny**.
  **Always allow** appears only when Claude Code suggested rules, and lists
  them; Claude Code applies and saves them itself, for example for the session
  or in the project's local settings. Requests that subagents make side by side
  show one at a time, in the order they came, and a new card's buttons answer
  only after a second. Claude Code's own prompt stays open in
  the session meanwhile. Whichever answers first decides and the card goes.
  A card waits as long as the hook's `timeout` (an hour in the setup example).

  If you see **Paused at a prompt** and only a line like “approve Bash: …”
  with no card, the screen has no request it can answer, for example when
  the hook is not set up or its `timeout` ran out. **Queue** sends a
  follow-up for later. For a background session, open **Terminal**, run
  `claude agents` to find the session, then run `claude attach ID` with its
  short ID. Check the prompt and answer there. For an interactive session,
  answer in its original terminal. Setting up the hook helps with future tool
  requests. Plans still need an answer in Claude Code. The composer handles
  supported questions (see below).
- **Session status.** The sidebar shows Working, Waiting for your reply, Needs approval,
  Paused at a prompt, Idle or Stopped. A pending approval takes priority over
  a question or ongoing work. An idle session shows **Unread reply** until you
  view the latest messages at the bottom of its visible conversation pane. Read
  positions are remembered in this browser across tabs and reloads. Visible
  rows refresh every 15 seconds. Working sessions show animated bars in the
  sidebar, session header and conversation. The bars stay still when reduced
  motion is enabled. Collapse **Worktrees** to give the session list more room.
- **Optional Codex questions** have their own card at the end of the conversation, under **Waiting for your reply**, however long ago Codex asked, while the newest part of its rollout still shows the question unanswered. Choose an option or type an answer and click **Send reply**: Codex gets it as a message in its own reply form, and the conversation shows your answer. **Dismiss** sets the question aside in this app only, kept in its data folder, and never interrupts a turn.
- **Last use** is a conversation's transcript's last write.
- **Weekly usage** at the foot of the sidebar shows, while closed, one row with each platform's mark, the percentage
  of its weekly allowance left and a bar; point at one for the time to its next reset, what the past 24 hours used and,
  for a saved reading, when it was read (for Antigravity, its most used group's figure, named). Each bar shades from
  the accent colour to the danger colour (green to red by default) as the allowance runs out, and a grey striped segment after a small gap marks what the past 24 hours used: the difference
  from the server's own oldest reading of the same weekly window in that day. The server logs its readings in its data
  folder, so the figure survives a restart, but it reads only while a screen shows the sidebar or the graph, so when its oldest
  reading in the day is younger the tooltip and the open panel's label name the shorter span ("in the past 9 hours", "in 9 h"). There is no figure until
  it has read usage an hour apart within the past day, nor in the first hour after a reset; an early reset that keeps the reset date counts too, once a reading shows more than one point less used. The panel's chevron points up while closed. With reduced
  motion off, the panel slides in when it opens or closes, and each bar fills to where it stood before the use its striped segment marks, then drains to what is left; without that figure it only fills.
  Open it to see the percentage left, the time to the next reset (point at it for the local time) and what the past
  24 hours used, beside a sample of its stripes, for each CLI
  account on the app server, one row per platform with its mark.
  Antigravity's row lists each group of models agy names (such as Gemini Models) under its name, with the weekly
  figure left as its meter, then the time to its reset and the 5-hour figure left in small text. Its first reading (agy takes about 5 seconds) never holds the others back: the row shows
  **Checking…** until it arrives a few seconds later. After the app restarts, the last reading from before
  the restart (at most a day old) shows at once until the new one arrives a few seconds later. Any agent's reading
  over five minutes old shows **Read** and the time it was read, also while the app server does not answer. A failed new reading shows **Unavailable**. The panel
  keeps showing its last reading, also after the screen reloads for a new build, and checks again
  every two minutes while the sidebar or the graph shows, open or closed. When the server is reading again, the new reading follows a few seconds later.
  It uses Claude Code’s `get_usage` control request, Codex’s `account/rateLimits/read` and agy’s `/usage`
  command (`agy --output-format json -p /usage`, which starts no conversation). The server reads each at most once a
  minute and apart from the others, so one that is slow or fails holds back no other; a read that has not ended after 20
  seconds counts as failed, and the next one runs a minute later. A missing weekly window, unsupported CLI or failed CLI read shows **Unavailable** for that agent (for an
  Antigravity group without a weekly window, for that group). When the app server does not
  answer, the panel keeps its last reading, or shows **Unavailable** when it has none.
- **An idle Claude Code session** may be stopped by Claude Code after about an hour; to keep one running, pin it in
  Claude Code itself with `Ctrl+T` in `claude agents`. The sidebar's pin only controls where the conversation appears.
- **New-session settings.** After **+** or the report form creates a session, the app
  remembers its model and effort for that agent. The next **+** form opens with them in every
  workspace, browser and device. This browser remembers the worktree, agent and
  permission choice for that workspace. If a choice is no longer available, the
  form shows the current default. The report form opens with the same agent,
  model and effort. Starting a draft or changing the model of an open
  conversation does not change them.
- **Unstarted request.** The **+** form keeps its request, name and choices for
  each workspace while you open other sessions or views in the same tab: **+**, or
  **New session** in the graph, brings them back until Start creates the session.
  While a start is out, the workspace takes no second one. Closing or reloading the
  tab forgets them, except that a reload for a new build keeps them. Such a reload
  does not wait for files chosen in a form that is closed.
- **Files.** For Claude Code, Codex and Antigravity, choose **Attach** or paste a screenshot on the **+**
  form to include files with the first request. The request still needs text.
  The same files stay selected when you switch agents. If the agent refuses to
  start, the app deletes the copies and the form keeps the files for the
  next Start. Chosen files last only while the tab is open; a deployment refresh
  waits for them while the form is open.
- **Name.** For Claude Code, the **+** form's optional session name becomes the
  session's name in Claude Code, which other sessions use to reach it. It is one
  line of up to 200 characters and is not remembered for the next session.
- **Model and effort.** A new session from **+** may choose them from the
  composer's lists: Claude Code's presets, and the Codex models Codex lists
  (none when it cannot). Default leaves the agent's own.
  Open the **Claude Code** menu in the composer to change either setting for
  that conversation. Choosing a setting resumes a stopped conversation without
  sending a message. Apply changes while Claude Code is idle. The app makes the
  change in Claude Code's own /model or /effort picker, for this session only
  (never your default for new sessions), through a short `claude attach` that it
  closes afterwards; the session keeps running. A draft in the session's
  terminal input, or a question or menu open there, stops the change before
  anything is typed. Claude Code can change the effort with the model.
- **Attachments.** In an existing session, choose **Attach** to select one or
  more files, or paste a screenshot into the message box; each pick or paste adds
  to the files already chosen. Selected images show a small preview, and each
  file has its own **Remove**. A picture also has **Annotate**, which opens it
  full screen to draw on (**Draw**) and to place notes (**Text**: click where the
  note goes, type, then Enter), in red, yellow, blue, white or black, with
  **Undo**. **Done** puts a PNG of the marked-up picture in its place, named
  `<name>-annotated.png`; **Cancel** keeps the picture as it was. Annotating that
  PNG again shows its marks over the original, so they can still be undone,
  for as long as the tab keeps the file. A large picture is scaled down to at
  most 4096 pixels on its longest side and about 16 million pixels in all, and
  the PNG must still fit the limits. An SVG has no **Annotate**, and an
  animated picture becomes one still frame. The same works on the **+** form.
  **Start** and **Send** take up to 10 nonempty files totaling 100 MiB.
  Each document can be up to 32 MiB. Images, audio and video count toward
  that total and can be up to 8 MiB each and 32 MiB combined. If a selection
  exceeds a limit, the files already attached stay in place. The app handles
  one large upload at a time. If another is in progress, try again after it finishes. For a Codex conversation, the app saves private copies in one folder
  per message in `codex-attachments/` under its data directory and sends Codex
  their paths, each image also as an image. For a Claude Code background conversation, the
  app saves private copies in one folder per message in `claude-attachments/`
  under its data directory and sends a reference to each to the selected worker.
  For Antigravity, the app saves copies in `antigravity-attachments/` and sends
  their paths and filenames. It also sends images and audio directly when agy
  advertises support, and embeds PDFs and video when agy supports embedded
  context on version 1.5.27 or later. PDFs go by path alone when larger than
  8 MiB or when embedding them would bring the combined media above 32 MiB.
  Reading a path may require your approval.
  Files from accepted or unconfirmed sends stay on disk
  for 7 days so queued turns can read them later; the app deletes older ones
  when it starts and once a day. Earlier messages still show the filenames. If Claude is waiting for an answer,
  attachments go in a separate follow-up.
- **Claude Code sessions** start as `claude --bg` in the chosen folder, with the
  request, and open as their conversation. A running one gets a message through
  Claude Code's daemon, as `claude` sends a reply: while it works the message is
  queued (**Queue**) and read at its next pause; when idle it starts a turn. A send only uses the selected worker’s daemon socket.
  A stopped session whose folder no longer exists, such as a removed worktree, cannot go on. Its message box writes to its project's orchestrator instead (**When a session can no longer get messages**, above).
  If the session is stopped, the send button reads **Resume and send**. It runs
  `claude --bg --resume` in the conversation's folder without the message, waits until
  Claude Code lists the session again under the same ID, then sends through the daemon
  to that worker only. Claude Code lists a stopped job without a process, and a starting
  one the same way for a moment, so such a session gets a second look after a second: a
  worker that has appeared is used instead of resuming. If Claude Code starts a copy, the resume command
  fails, or the worker changes before delivery, nothing is sent and the draft stays. If Claude Code's list
  (`claude agents --json`) fails before the resume, nothing is resumed or sent, and the error says whether the list
  took more than 10 seconds, was ended by a signal, or exited with an error, with what Claude Code printed. Claude Code
  starts a copy for every resume of a conversation that was running when the computer
  restarted, hours later too, because it keeps that run's record in `~/.claude/sessions` and counts it
  as running. On Claude Code 2.1.333 to 2.1.335 on Linux, **Resume**, **Resume and send** and a model or
  effort change look for that record first. If one is there, and its process provably ended (it started before the
  computer did and names this machine's earlier process namespace; a computer without a readable machine id never
  offers it), they start nothing, and for about 10 seconds the
  button you pressed reads **Clear stale record and resume** (or **Clear stale record, resume and send**; after a
  model or effort change, **Resume** offers it). Clicking it checks the record again, deletes it and that run's key
  file, and resumes; Enter does not confirm it. After a model or effort change, choose the setting again once the
  conversation runs. If a copy still starts, the app stops it at once, before anything reaches it, and says
  that trying again is likely to do the same. If Claude Code does not stop the copy, the error names it and
  Claude Code's words. If the resume succeeds but delivery fails, the draft
  stays and **Send** delivers it. **Resume**, beside it,
  runs the same resume without a message and leaves the draft, so the session can
  take messages from other agents again. If the
  daemon is unavailable, the composer keeps the draft. After a Claude Code
  update, the daemon refuses messages to a worker still on the earlier build (it
  stays on it while a terminal is attached). **Send** then stops that idle worker,
  which ends an attached terminal's view of it,
  resumes the conversation as above and delivers to the resumed worker, once per
  send. A worker in a turn or at a prompt is not stopped: send again when it is
  idle. No other send resumes. A send with a lost
  acknowledgement keeps its request ID so retrying it does not repeat delivery. When a background session waits for a prompt, the composer can **Queue** a follow-up.
  For a single question in Claude Code’s job state, the composer shows the question and
  choices. Pick a choice or type an answer and use **Send reply**, or choose **Queue follow-up**
  to leave the question open. For a group of single-choice questions, choose or type an answer
  for each. **Go to question** takes you to the first missing answer. Once all are answered,
  review the combined reply and use **Send answers**. Claude Code’s daemon accepts
  one text reply for the group and records it under the first question. A new prompt starts with
  empty answers. Unsent answers to a group, or to a follow-up question of Codex or Antigravity, are kept like an unsent
  message, here and in the graph: leaving the conversation or reloading keeps them, with a failed send's error.
  **Stop run** dismisses the prompt and keeps the text in the message box. To use that draft as a follow-up, edit it or click the send button.
  Text starting with `/` or `!` is refused: commands go in
  its terminal. **Stop** runs `claude stop`.
  Claude Code asks for workspace trust before the first background start.
  Review the folder shown on the start form and choose **Trust folder and start**
  to record your decision with Claude Code. A repository grant covers its linked worktrees.
  With CLI versions that cannot record trust from the screen, run `claude` in
  the selected folder once to review trust, then press **Start** again. An interactive session takes input only in its terminal (run
  `/bg` there).
- **Permission mode.** A Claude Code session always gets one: the **+** form's
  choice, `auto` by default, or for a draft its target's mode when Claude Code
  has it, else `auto`. For Codex, choose a mode under **+** or keep the workspace's
  setting: **Default** asks before leaving the workspace sandbox, **Read Only**
  never writes, **Auto** lets Codex's own reviewer answer its approvals, and
  **Yolo (full access)** runs without approval prompts. Click the Codex
  menu in the composer to change modes during a session. A Codex conversation no
  Codex program has loaded loads, when you send or change a setting, with the
  approval rules, sandbox and reviewer its rollout last recorded, unchanged, so
  it never gets more than it last had; a rollout with no settings loads with its
  workspace's mode, else Default. Codex 0.172 records only a permission profile
  when a setting changes; a profile that reads the whole file system loads
  read-only, and Full access loads as it is. A workspace-write sandbox
  takes its network access and extra writable folders from Codex's own
  configuration when it loads, not from the rollout, and a rollout that records
  either names no mode. When the app cannot tell what
  the rollout allowed, it says so and sends nothing: choose a mode in the
  composer first. The header names a mode only when the rollout records exactly
  that mode: a managed permission profile names none, since Codex may let it
  write, and a disabled one is full access.
  One the Codex app has loaded keeps its own settings.
- **Send logs.** Existing-session sends write a JSON line to the coding app server’s stdout with the event `session-send`, UTC time, target ID, method (socket, codex, antigravity, opencode, or none; lines from earlier builds may say hapi or hapi-resume), outcome and resulting ID when known. Cached retries reuse the outcome. Message text, files and daemon credentials are excluded.
- **Orchestrator logs.** To trace a handover, filter the coding app server’s stdout for JSON lines with
  `"event":"orchestrator"`. While the handover is active, match `id` to `takeover.id`
  in the response to `GET /api/orchestrators?project=…` or in the project’s entry in `orchestrators.json`.
  Each line gives the UTC time, action and outcome. A saved handover also gives its step and revision.
  The first `handover` line shows how it began (`by` is `auto` or `user`). Pressing **Continue** changes `by` to `user`.
  A refused request may have no ID. For a wait, `reason` tells you what holds it up. For example, `turn` means the agent
  still reports work, which can include a background task. At `release` the old session still has the role. At `claim`
  the app is waiting for the new session to take it. Check `problem` and the preceding action’s outcome to see if a
  request was refused or delivery was uncertain. An unchanged wait appears again when it runs late (`late: true`)
  or the server restarts. For an unexpected exception, `error` gives a short code such as `ENOSPC` or a class name
  such as `TypeError`. These lines omit session IDs, paths, messages and stack traces.
- **Conversations** (Claude Code or Codex, started here, in a terminal or in an
  app; Antigravity's and OpenCode's below) are listed and read
  from their own transcript files, with this app's own readers; reading starts and
  attaches nothing. A Codex reply shows once Codex has completed it; a rollout
  from before Codex recorded completed items shows only its tool steps. A Codex
  conversation goes through Codex's shared app-server, the one the Codex app and
  CLI use, only when the user starts, sends, stops, answers or changes a setting, or an app
  they allowed ([`startApps`](setup.md#targets)) starts or stops a session;
  for a start, a send or a changed setting the app starts that server when it is not running, and leaves
  it running. After that the app follows the conversation: Codex's own status
  shows in the header, the sidebar and the workspace menu, and an approval Codex
  asks shows **Approve** and **Deny** on its step until the user, or another
  Codex program, answers it. The card shows everything the approval asks: a
  command with its folder, file changes as their lines (the step opens to show
  them), and, for a request that asks for more, such as network access or extra
  permissions, all of it. One that cannot be shown in full (longer than 4,000
  characters, or changes not shown whole) says why and offers only **Deny**.
  A conversation open in a Codex program that does not
  use the shared server (such as `codex` started on its own) cannot take
  messages here; the screen says so. Claude Code's
  list (`claude agents`) says which of its sessions run, work, or wait for a
  prompt's answer (status `waiting`, shown as blocked); an
  idle one in state `blocked` has asked the user something and still takes a
  message. A Codex one counts as
  running while its rollout was written in the last minute, or in the last 15
  minutes while its newest turn has not ended (a long command writes nothing until
  it ends), and as working while it runs and that turn has not ended. An unanswered synchronous Codex question stays
  **Waiting for your reply** until its call receives an output or the turn ends.
- **A reply that asks you something.** A session at rest also shows **Waiting for your reply** when its latest reply
  ends with a question, for every agent, and when Claude Code says that the reply asks. Claude Code also says so when the
  session waits for another session, so without a question at the end, a reply counts only if you wrote or started something
  in the turn it ends. A reply to messages from other sessions alone does not wait for you, but an error that
  ends such a turn does. An error waits only while the session's process runs. Any other reply that counts stays so after
  the process exits and after a restart. Only the end of the last paragraph counts: a question earlier in the reply, in code
  or in a quoted line does not, nor does text the agent wrote before it went on with a tool. It ends when you write to the session, or when its next reply asks nothing. In a session
  without a process, a question counts until automatic cleanup would finish the session, or for 30 days (your
  cleanup days if more) while cleanup is off or skips it because of a pin. When Claude Code says that a reply without a question mark asks, the app keeps that only
  if it read Claude Code's list before the process exited.
- **Stop a question from waiting.** To stop such a reply, or a Codex question, from counting as waiting, rest the pointer on that label in the
  sidebar, which turns it into **Mark as not waiting**, and click it. On a touch
  screen, tap the label once to turn it and again to confirm. **Not waiting** in
  the session header does the same. Nothing is sent to the agent. The session
  then shows as idle in the header, the sidebar and the workspace menu, its
  latest reply counts as read in this browser, and the choice is kept in the
  data folder. The choice is for that one question: the next one counts again.
  The check mark that finishes a session, and **Mark as finished** in the graph, end the question of its latest reply too. So does an earlier
  **Close** on its card in the graph, which a session that asks no longer offers. Restoring a finished session brings its question back.
- **Antigravity conversations** (`agy`, started here or in a terminal on this
  machine). The sidebar lists each one whose workspace matches, under agy's own
  title (else its first request), and opening one shows its requests, thinking,
  replies and tool steps. Select **Subagent report** to expand a report and
  read its formatted text without the delivery details. Other system notices
  stay visible. Conversation entries come from agy's own conversation list and
  transcripts, read without starting or attaching anything; agy's sign-in token is
  never read. When agy's list cannot be read, the sidebar says so and still lists
  the other agents' sessions, and an open Antigravity conversation shows that
  reason rather than saying it is gone. Pin, Rename and Not waiting work as for
  the other agents.
  - **Starting and sending.** **+** (choose Antigravity) and a draft's **Start**
    start one; a draft for Antigravity, like any draft, starts only when you press
    **Start**. **Send** continues one. This app runs `agy acp` for it, one process
    per conversation it acts on, in the conversation's folder; the process closes
    about 10 minutes after the last turn, once agy's list shows nothing of the
    conversation still running in the background. You can attach files as described above.
    Text starting with `/` (agy's own commands) is refused, including a file caption.
  - **Model and Effort.** The **Model** and **Effort** menus, in the **+** form and
    in the composer's settings menu, show agy's own list as models and their
    efforts: "Gemini 4 Neon (XHigh)" is the model Gemini 4 Neon with the effort
    xhigh. A model agy lists without an effort, such as an Orchestrator variant,
    has no **Effort** menu. In the **+** form, **Default** for the model means this
    app does not choose one, so agy starts the conversation in its own default; a
    model with efforts shows the effort it starts in already chosen (the first agy
    lists for it), with no **Default**, so the form always sends the effort it
    shows. In the composer's menu the first state shows as **Keep Antigravity’s current
    model**: this app stops choosing, and agy keeps the model and effort the
    conversation runs in now, including ones chosen here earlier; there is then no
    **Effort** menu, and the settings note says to choose a model first. Choosing
    another model keeps the effort when that model has it, else takes the first
    effort agy lists for it. The list comes from `agy models`, read at most once
    every ten minutes and when the app starts; after a restart the last list (at most a day old) shows at once,
    and a new one is read when it is over ten minutes old; a list over a day old is not used; when agy cannot list its models, the **+** form offers only
    **Default** and the composer's menu shows no **Model** choice unless a model
    was chosen. If agy no longer accepts a chosen model (every send then says so
    and keeps your draft) and cannot list its models either, choose **Keep
    Antigravity’s current model**: the menu still shows, with the chosen model as
    its current entry, and the next message is sent without a model.
  - **Modes.** **Default** (agy asks as its own settings say), **Accept edits**,
    **Plan** and **Always proceed**, which is agy's own
    `--dangerously-skip-permissions`: agy then skips its approvals itself, and this
    app never answers one for you. A new conversation runs in the **+** form's
    choice, or for a draft in its target's mode when agy has that mode, else
    Default. A conversation this app never ran sends in its workspace's agy mode,
    except Always proceed, else Default. The composer's menu shows the mode the
    next send uses.
  - **Changing them.** A model, effort or mode chosen in the composer's menu applies from
    your next message; a turn running now keeps what it started with. Changing to
    or from **Always proceed** restarts Antigravity for the conversation (its
    process ends, and the next message starts one with or without the flag), which
    ends anything it still runs in the background. That change is refused while
    agy works on a turn of this app's, a message is being sent, or an approval or
    question waits: let the turn end, or stop it, first.
  - **Queue** (or Enter) holds up to ten follow-ups while Antigravity works here,
    including while it waits for an answer. Answer questions and approvals on their
    cards. Queue text only. To attach files, wait until the turn ends.
    Each follow-up starts after the previous turn finishes normally, with
    the settings in effect then. Use **Remove** to drop a waiting message.
    The queue continues when you leave or reload the page. Restarting the server
    clears it. **Stop**, a failed delivery or an uncertain one halts the queue.
    Copy any text you want to keep before removing stopped entries. Check the
    transcript before sending again if delivery was uncertain.
  - **One send at a time.** Queueing confirms a place in line. A message counts
    as sent once agy writes it to its transcript with the same text, or answers
    it. For an immediate send, when agy confirms neither within
    30 seconds, the composer says Antigravity did not confirm the message, keeps the
    draft, and asks you to check the conversation before sending it again. Pressing
    send again with the same draft never writes it again while the first send may
    still reach agy: it answers sent once agy confirms the first, and writes the
    message once more only when that send's process ended with nothing typed after
    it. If agy did receive the first copy without writing it down, that resend can
    show the message twice.
  - **Another program.** While agy's list says another program (such as `agy` in a
    terminal) is working on the conversation, the composer and Stop are hidden and
    the screen says so: send to it or stop it there. A conversation that a crashed
    agy terminal left as working shows this notice for up to 15 minutes. Two agy
    programs on one conversation were not tried.
  - **Approvals and questions.** A command agy asks to run shows a card with the
    command and its folder, and any other request shows whole; one that cannot be
    shown in full, or has no one-time approval, offers only **Deny**. **Approve**
    allows it once, never always. A question shows its choices; **Send reply**
    answers it, and **Dismiss** declines it. Nothing answers them but you; **Stop**
    cancels them.
  - **Stop** cancels a send still being prepared or the turn this app's process runs. If agy keeps working, the
    process ends after 10 seconds, and the next **Send** resumes the conversation.
  - **Restarts.** Restarting this app ends a running Antigravity turn. agy's list
    may still say the conversation works; that status predates the end this app
    recorded, so the conversation shows idle and the next **Send** resumes it. Sends
    still waiting for agy's confirmation are forgotten at a restart, so after a
    "did not confirm" message, check the conversation before sending it again.
- **OpenCode sessions** (1.x, from 1.18.32), started here or in a terminal on this computer. The sidebar lists each one whose
  folder matches, under OpenCode's own title, and opening one shows its messages, thinking, replies and tool steps from
  OpenCode's own database, read without starting or attaching anything. Pin, Rename, Finish and Not waiting work as for the other agents.
  - **Your OpenCode settings run.** A start, a message, an answer or a stop here, the look for the mailbox's plugin before an OpenCode orchestrator starts, and a message another session sends to one,
    loads the folder's own OpenCode settings and plugins, and those can run code. This happens as it does in the terminal, and **without a trust question**, because
    OpenCode has none. So start OpenCode only in a folder whose files you trust.
  - **Starting and sending.** **+** and a draft's **Start** start one, and **Send** continues one, also one from the terminal. Without
    a model chosen here, OpenCode uses its own. A later message here goes on with the model and effort the session last used, also when the terminal
    chose them or your OpenCode settings give the agent others. When OpenCode does not offer that model there now, nothing is sent, and the
    reason shows: choose another under **Model**, or go on in the terminal. (OpenCode leaves a model out of its list when it finds the model's data
    invalid, which a plugin's can be. Such a session goes on only in the terminal.) This app runs one private OpenCode server for all of it, which goes on when this app restarts and
    stops by itself when it is quiet. A session takes no files here.
  - **The model.** OpenCode can offer hundreds, so **Model** opens a list with a search, in the settings menu at the message box,
    in **+** and in the graph's **New session**. The search looks in names, ids and providers; the arrow keys and Enter choose, and Escape closes
    the list. The app reads the list only when you press **Load models** or **Load again**. This takes a few seconds, starts this app's OpenCode
    server, runs your global OpenCode settings and plugins, and uses no tokens. The list shows its age. After you signed in to a
    new provider, load it again. While a session works or waits, the server goes on as it is, and the list says that it may be old. When a load
    fails, the old list stays. A new session begins with the model of your last start. When that one is not in the list, it begins with OpenCode's own and says so.
  - **Changing the model, effort or mode.** A change goes out with your next message here, and the menu says so until then. It cannot be
    made while OpenCode works, or while it is not known whether your last message arrived. When you change the session in the terminal after you chose here, your choice is dropped, and a line at the message box says so. If you send before you
    saw that, nothing goes out and the reason shows; send again. Leaving **Ask first** needs OpenCode to replace the session's rules. The app looks
    each time whether it did; if not, the session stays in Ask first, a line at the message box says so, and your next message is refused once with that reason, so that it does not go out in a mode you did not choose. A session with rules of its own that would
    be lost may not be able to enter or leave Ask first; the reason shows. (Rules that another program adds to a session while it is in
    Ask first are not kept.)
  - **Modes.** **OpenCode's own rules** (the default) asks only where your OpenCode settings say so, which is seldom unless you
    set it. **Plan** turns OpenCode's file editing off, but it can still run commands without asking. **Ask first** asks before
    OpenCode changes a file or runs a command, keeps what your settings deny, and turns subagents and the tools of plugins off, except
    the coding mailbox's: those run without asking where your settings allow them, but an orchestrator that starts a worker asks you.
    That card shows the worker's name, its folder and the whole brief, up to 32,000 characters, in a box that scrolls. The app knows
    them only by their names, so another tool that alone has such a name (`coding-mailbox_…`) runs without asking too.
  - **What Ask first cannot do.** A shell line without a command, such as `> file`, runs without asking and can empty a file:
    OpenCode finds no command in it to ask about. A command that you approve can read the password of this app's OpenCode server, and
    with it answer what the session asks later. So approve only commands whose work you know.
  - **One message at a time.** While OpenCode works or waits for you, it takes no message, and your draft stays. If OpenCode
    refuses a message, the composer shows its reason and keeps the draft. When OpenCode does not confirm it in 30 seconds,
    the composer says so: look at the conversation first. The same draft again never sends it twice; another message can go
    after 5 minutes. A message sent right after an error of your model's provider can stay without an answer: send another one.
  - **Approvals and questions.** A card shows the whole command, change or request; one that cannot be shown whole offers
    only **Deny**. **Approve** allows it once, never always. **Deny** also denies the other requests that wait in the same
    session, and the turn ends, because OpenCode does so. A question shows its choices; **Dismiss** declines it, with the others asked together.
    A request in a session that runs in your terminal does not show here: answer it there.
  - **Stop** ends the turn that this app's server runs, with its subagents. It does not reach a turn in your terminal.
  - **Another program.** OpenCode has no lock between its programs. While a session seems to work in your terminal, the
    message box is replaced by a line that says so. This app knows it only from what was written lately, so it cannot see everything: an
    approval that waits in a terminal for over 15 minutes, or a turn that begins there in the same moment, does not stop a
    message from here, and then both work in the session.
  - **Messages from other sessions.** Your other agents' sessions can write to an OpenCode session through the coding mailbox
    while this app runs. A message wakes a sleeping session. While the session works or waits for you, the message waits
    above the message box, up to 20 of them, also over a restart of this app. Your own message goes first; **Hold** keeps the others back
    until you choose **Go on**, and **Remove** takes one out unsent. When one cannot go on, or you press **Stop**, all of them stop, and new ones are refused until you decide. The session
    then says **Messages wait for you**, and **For you** shows who sent the first one, the reason, **Go on** and **Remove**.
    When nobody can say whether a message arrived, **Go on** only looks for it; only when it did not arrive does another press send it.
    When this app lost its record of what it sent, all messages that wait stop, and **Go on** sends the first one, which may then arrive twice.
    The sender has already been told that its message was accepted, so it does not hear that it stopped or that you removed it.
    When the session is archived or deleted while messages wait, **For you** says so with a card of its own: who sent each one,
    the reason and **Remove**. When an archived session is back in OpenCode's list, its messages wait there again.
  - **Its own mailbox.** An OpenCode session writes to other sessions, posts its status and asks you questions only once you
    [add the coding mailbox's plugin](../packages/coding-mailbox/README.md#opencode) to OpenCode's settings. Without it, it still gets messages, but cannot answer an
    @ mention or another project, nor be an orchestrator.
  - Subagents' and archived sessions do not show, nor do messages you undid in OpenCode.
  - OpenCode's database does not say what runs. A session shows Working while its answer is unfinished and it, or a
    subagent of it, wrote in the last 15 minutes, and for a minute after a prompt or a tool step that an answer should
    follow. So an approval that waits over 15 minutes in the terminal shows as Idle, and a session whose OpenCode
    crashed can show Working for up to 15 minutes.
  - They also appear in the graph, and while the page assistant is on, it reads their text too, as it does the other
    agents' sessions.
  - When the database cannot be read just now, or is of a version this app does not know, the sidebar says so and still
    lists the other agents' sessions.

## Start from a Relay report

With [report access enabled](setup.md#add-the-app-to-relay), the report dialog
shows Coding’s workspace picker. The app focused at Stop suggests a workspace
when a single mapping matches. Choose a different workspace for a problem
in Relay itself. Select a workspace row to see its session settings.
**More workspaces** reveals the rest of the list. **Change** returns to
the list without starting anything. **Remember for** the app **on this device** saves the mapping in this browser after
a successful start. This overrides the targets file while the workspace is visible and works
for added folders.

Choose the agent, then expand a setting to pick the model, effort or
permission mode. Permissions start at
**manual** for Claude Code and **Default** for Codex and Antigravity on
each report, regardless of workspace defaults or earlier choices.
OpenCode cannot get a report, because its sessions take no files here yet; the
form says so and starts nothing.

The form shows the fixed `$deliver-change` request. **Save & start** saves
the report in Relay and starts a session in the project root in one click.
Use **Start session** for an existing report. Coding fills in the saved
report ID and description and attaches the recording and any screenshot
(up to 8 MiB each). These arrive only after the click.
These attachments may include conversation text, keys and private screen
contents. The usual Claude Code trust check applies.
The request also asks the agent to tell you when the recording lacks data it
should have logged, and to suggest how to improve the logging.
**Save only** sends no evidence to Coding. Each confirmed session can be
reopened from Reports. If a start is unconfirmed, check Coding before retrying.

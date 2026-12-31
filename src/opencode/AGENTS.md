# OpenCode rules

These rules add to the [root guide](../../AGENTS.md), which applies here too. They hold
for every file that touches this behaviour, not only the files in this folder.

- **The database.** `opencode-transcript.ts` is the only file that opens OpenCode's
  database, `opencode.db` in the user's own OpenCode data folder: read only, by fixed
  queries on the tables `session`, `message` and `part`, and one look in `sqlite_master`
  for the table name `session_v2`, which marks an unsupported version. Never name or
  read its sign-in tables, never open `auth.json` and never list that folder. Never open
  the data folders Relay gives its own OpenCode processes. This app never writes to the
  database.
- A database that is busy, damaged or of an unsupported version gives one plain sentence
  and never holds up the other agents' sessions. Subagent and archived sessions do not
  show.
- **The server.** OpenCode is driven only through one `opencode serve` of this app's own
  (`opencode-server.ts`, the only file here that starts a process or opens a
  connection, except the local socket of `opencode-delivery.ts`). It is spawned with an argument list, listens on this computer only, runs
  in an empty folder of this app's own, and gets the service's environment without this
  app's own settings and the launcher markers `src/config.ts` lists.
  - Before every use the app proves that the process is the one it started. It never
    talks to, stops or signals another OpenCode process: not the user's, not Relay's.
  - The password is new at each start. It is in the server's environment and in one file
    that only the user can read: never in an argument, a log, an answer or the code
    browser. A command OpenCode runs inherits it, and **Ask first** says so on the
    screen.
  - The server outlives this app and is found again after a restart. Once it has started,
    the app stops it only when nothing has run or waited in it for 10 minutes, on the
    user's press on Load models, or when the look before an orchestrator's start finds
    no mailbox plugin; the last two then start it again. All need the same proof,
    looked at again right before the stop: nothing runs, waits or is under way in it, and
    no message it took is still unknown. Otherwise it stays, and the screen says that the
    list may be old. When it
    runs but cannot be reached, no second one is started: the screen names the process
    and the user ends it.
  - Naming a folder to the server loads that project's OpenCode settings and plugins,
    which run code. Only the user's start, send, stop or answer, an allowed start or
    stop by another app, or a mailbox message to a session in it, brings a folder in. Listing, opening and watching a session
    never do.
- **Sends.** Save the message's id before it goes out. It counts as sent only once the
  database has it. The same press again only looks, and is written again only when it is
  certain that nothing arrived. An error names only the session, so it counts as a
  refusal only when the message is still missing 2 seconds later, and a stopped turn's
  own error never does. Another message waits while the last one is not known, but at
  most until 5 minutes have passed and nothing runs or waits in the session.
- Nothing is sent into a session that runs or waits here, or that another program works
  in. The database only hints at the second: an unfinished turn counts while the session
  or a subagent of it wrote in the last 15 minutes, a prompt or a tool step with nothing
  after it for one minute, and never a turn that this app's own message began. Read it
  again right before the send.
- **Messages of other sessions** (`opencode-queue.ts`). Save each before it goes out and
  send it only through the driver, under its mailbox ID. The user's own message goes first.
  A message that may have arrived is only looked for. The exception is a lost `opencode-sends.json`:
  every queue is then stopped on disk before anything touches one or a new record is written, and
  **Go on** sends. One that cannot go on stops the queue
  where the user sees it, with the sender and the reason; only their press lets it go on.
  Remove a text once its fate is known, and put none in a log, an error or a reason.
- **Modes** are data in `opencode-modes.ts`. Always send the agent. Ask first is built
  from the user's resolved rules at the start and before each send: what the user denies
  stays denied, nothing becomes looser than the user's own rules, and subagents and
  unknown tools are off, but for the coding mailbox's, known by name: those run without
  a question where the user's rules allow them, and starting a worker asks. When those
  rules cannot be read, nothing is sent.
- **Approvals and questions.** Answer one only with the user's press: Approve is
  OpenCode's `once`, never `always`. A card shows the whole request, or offers only
  Deny. What a tool wrote about its request never replaces OpenCode's own words for it.
  A subagent's request shows in the session the user opened.
- **Settings.** A model, effort or mode chosen on the screen is saved here and goes out with the
  next message; the choice itself starts nothing and names no folder. No change is taken while
  the session works or while its last message is not known to have arrived. A choice is dropped
  when another program changed the session after it. That, and a session that did not leave Ask
  first, shows at the message box without opening a menu. A model or effort that OpenCode does
  not offer in that folder is refused before anything is sent, and the reason says where to
  choose another; a list that cannot be read stops nothing.
- **Leaving Ask first** replaces the session's rules, by the message's `tools`; never add a copy
  of the user's rules instead. Read the rules back afterwards. The screen says Ask first exactly
  as long as those rules stand. Rules of the session's own go in and out with it; where they
  would be lost, refuse the change.
- **The model list** is read only on the user's press, without naming a folder, so no
  workspace's settings load; the user's global OpenCode settings and plugins run. The answer
  holds the user's keys: only names leave `opencode-server.ts`, and no error carries a piece of
  it.
- A session takes no files yet. It uses the coding mailbox, and holds the orchestrator
  role, only through the plugin that the user adds to OpenCode's settings, which the app
  never adds. Before an old session is asked to hand over to one, and before one starts
  as orchestrator, `cannotLead` looks whether it could take the role. A refusal waits
  for the user's press and is never looked at again by itself.

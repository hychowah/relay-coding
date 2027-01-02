# Relay coding sessions

One screen for the coding agents you run in several projects at once: **Claude Code**, **Codex**,
**Antigravity** and **OpenCode**.
Its graph shows what each session does, which one waits for another, and what waits for you. In each project, one
session can be the orchestrator: it hands out the changes, reviews them and merges them.

The other half of the screen is [**Workspace**](#workspace-chat-code-and-terminal): the chat with each agent, a code
browser and a terminal.

You can [run Coding sessions on its own](#quick-start) in your browser or open it inside
[Relay](https://github.com/hychowah/Relay), a self-hosted AI workspace.

![The graph with four projects at work. Each has a ring for its orchestrator and its sessions beside it, with lines between those that wait for each other. A session that asks something stands in a queue under You, and the projects at rest are in the bar at the bottom.](docs/images/graph.png)

- [Watch several projects at the same time](#watch-several-projects-at-the-same-time)
- [Orchestrate the work](#orchestrate-the-work)
- [What happens without your click](#what-happens-without-your-click)
- [Workspace: chat, code and terminal](#workspace-chat-code-and-terminal)
- [Quick start](#quick-start)

## Watch several projects at the same time

You are in the middle. Each project has a ring, and the sessions that work in it stand beside the ring with one line
about what they do now. The lines show who waits for whom:

| Line | Meaning |
|---|---|
| Green | A message between two sessions still needs a reply. A light runs towards the one that owes it |
| Blue | The same, between two projects. The line stays and keeps moving for a while after the reply |
| Amber | A session asks you something |
| Red | The newest message was not delivered |
| Grey | Nothing is due |

**For you** is one list for all projects: questions, approvals, sessions that need another project, and sessions that
went quiet with work left, when their orchestrator does not answer for them. Choose **You** to open it. It shows one decision at a time. You answer there, you have
5 seconds to undo, and then the answer goes to the session. While you work in one project, the number on **Graph** says
how much there is for you.

**Choose a session** to read what it is for, which steps are done, what you decided and its latest messages with other
sessions. Its chat is one click further.

**A project with nothing recent to show** rests in the bar at the bottom, and comes back by itself when it gets work. Press
**/** to find any workspace by name. You can drag a project between the bar and the graph, hide projects, and choose how
long a session at rest stays on the graph.

**On a phone** the same projects stand under each other, with **You** at the bottom.

<img src="docs/images/phone.png" alt="The graph on a phone: four projects under each other with their sessions and what each does now, the bar with the projects at rest, and You at the bottom with two decisions for you." width="340"> <img src="docs/images/waiting.png" alt="The list For you on a phone. The open decision says that a session is quiet and its orchestrator did not answer. It shows what is left to do, and offers Open, Mark as finished and Ask the orchestrator again. Two more stand under it, a line each: a question about half an egg, and a session that needs another project." width="340">

[More about the graph](docs/using.md#workspace-and-graph)

## Orchestrate the work

An **orchestrator** is an ordinary agent session that holds one role: it coordinates the changes of one repository. It
is not a part of this app that plans or decides for you. It follows the instructions that you give it, and reaches the
other sessions through the [coding mailbox](packages/coding-mailbox/README.md), a small local server that comes with
this app. The app shows what happens there. It can also start an orchestrator when you press **Start orchestrator** on
a project.

This is how one change can go, in two invented projects. `trail-map` shows hikes on a map, and `trail-api` sends it
the data:

1. **You ask.** You tell the orchestrator of `trail-map`: "Show on the map whether a hut is open today." It makes
   a worktree and starts a session there with a brief.
2. **The session needs another project.** It draws the label, then finds that `trail-api` sends no opening times. It
   says so in its status, and a card waits for you with the reason.
3. **You decide.** The card shows every message before it goes. Press **Ask trail-api**, and that project's
   orchestrator hears that you approve one session for this. Or keep the change in `trail-map`.
4. **Both halves work together.** The orchestrator of `trail-api` starts a session, and the two sessions settle the
   details with each other. Once their status names the feature, the app shows them together: how far each half is, what
   was decided, who waits for a reply and which half merges first.
5. **Hand-back, review, merge.** Each session hands its work back to its own orchestrator, which reviews it. It sends
   findings to fix, or merges the change. Each session's summary shows how far it is, from **Building** to **Merged**.

![The panel of the shared feature Opening times of huts beside the graph. It shows the session in trail-map and the one in trail-api with their stages, who waits for a reply, what was decided and that trail-api merges first.](docs/images/shared-feature.png)

What an orchestrator reviews, and when it may merge or push, is up to your instructions, so say so if it must ask you
first. Two short [skills](packages/coding-mailbox/README.md#optional-skills) can serve as a start.

**Handover.** A long session fills its context. **Hand over to a new session** asks the orchestrator to write down
what the next one must know, starts a new session with that, and stops the old one once the new one has the role.
[How a handover goes](docs/using.md#workspace-and-graph)

## What happens without your click

The app starts, messages, answers, resumes or stops a session only when you press the button for it on its screen. One
press on **Hand over** covers all steps of that handover, unless one fails. There are two exceptions, and each is
off until you set it up:

- **Automatic handover**, for one project, when its orchestrator's context is 80% full.
- **Another app of yours** that you name for one workspace. It may start sessions there and stop the ones it started.

Relay's own agent can list your repositories, save a draft and read its status. Inside Relay it can also get a picture
of this screen, an open Terminal included. Nothing runs until you press **Start** on the draft.

When you ask it about your coding work, it can read what needs you, what each session does and what was said in them,
old sessions included. That text then goes to the provider of Relay's chat. Workspaces you hide stay out, and reading
starts, sends and changes nothing.

The coding mailbox is separate from the app. Once you register it, your agents can write to each other without a
click, which also wakes a stopped session, and an orchestrator can start Claude Code sessions in its own repository.

## Workspace: chat, code and terminal

**Workspace** shows one project at a time. One press changes between the chat, the code and the terminal.

![Workspace: the sidebar lists the sessions of trail-map, and one conversation is open with its tool steps, the reply and the message box.](docs/images/workspace.png)

- **All your sessions**, also those you started in a terminal, with their status. A Claude Code session that is open in a
  terminal takes messages only there, until you run `/bg` in it.
- **Chat**: send messages and files, answer questions and approvals, change model or effort, resume or stop a run.
  To approve Claude Code's tools here, first [add its hook](docs/setup.md#claude-code-permission-hook).
- **Code**: open files, search, and review uncommitted changes in any worktree. Select code and choose **Ask agent** to
  quote it in your next message. You can save a version of a design or initialize Git in a local workspace.

  ![The code browser of the same session: the files of its worktree in the sidebar, and src/tiles.ts open with the change that the chat describes. Buttons above the code find text, copy the file and ask the agent.](docs/images/code.png)

- **Terminal**: a shell in any worktree on this computer.
- **Other machines**: browse a workspace on a laptop or robot over SSH, and let Codex work there
  ([remote devices](docs/remote-devices.md)).

Claude Code sessions run as its own background sessions, Codex conversations through Codex's shared app-server, and
Antigravity conversations through `agy acp`. OpenCode sessions run in a private `opencode serve` that this app starts;
they take no files, and write to other sessions or lead a project only with
[the coding mailbox's plugin](packages/coding-mailbox/README.md#opencode).

## Quick start

You need Node 24 (24.9 or later) and at least one of Claude Code, Codex, Antigravity (agy 1.5.10 or later)
or OpenCode (1.x, from 1.18.32).

```sh
npm install
cp targets.example.json targets.json
```

Edit [`targets.json`](docs/setup.md#targets) to list your repositories. Set each `directory` to the repository's
absolute path and list the `agents` you use there. Then start the app.

```sh
npm start
```

Open [http://127.0.0.1:3263/](http://127.0.0.1:3263/) on the same computer and press **Graph** to see your sessions
by project. Relay is optional.

The graph needs the coding mailbox for orchestrators, for the lines between sessions, and for their summaries and
questions:

1. [Register the mailbox](packages/coding-mailbox/README.md#install-for-your-user-account) with your agents. Sessions
   that you open after that can use it.
2. Choose a project's ring on the graph. Your other workspaces are in the bar at the bottom.
3. Press **Start orchestrator**, and tell the new session what you want to have done.

To open the same screen inside Relay on a computer or phone, [add the app to Relay](docs/setup.md#add-the-app-to-relay).

## Docs

- [Using the screen](docs/using.md): the graph, sessions, code browser, terminal
- [Setup](docs/setup.md): settings, repositories, devices and other apps
- [Coding mailbox](packages/coding-mailbox/README.md): how agents write to each other, and what an orchestrator can do
- [Remote devices](docs/remote-devices.md): workspaces on other machines, and what is not built yet
- [Protocol and screen API](docs/api.md): Relay operations and HTTP routes
- [Development](docs/development.md): tests, checks and what is verified
- [Architecture map](docs/architecture.md): where code belongs

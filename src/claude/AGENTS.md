# Claude Code rules

These rules add to the [root guide](../../AGENTS.md), which applies here too. They hold
for every file that touches this behaviour, not only the files in this folder.

- Claude Code's model and effort picker holds the only PTY besides the Terminal dock's.
  `src/claude/claude-picker-host.ts` runs `claude attach <short id>` for one checked,
  idle background worker and one model or effort change the user chose on the
  screen, and starts nothing else. It types only `/model` or `/effort`, the keys
  that reach the chosen row, the key the picker's footer names for this session
  only once the chosen row is selected (only when it offers one, and never a key
  that saves) and the confirmation of Claude Code's own switch notice; it never
  changes the user's defaults. It closes a picker it opened and the attach
  client once the change is confirmed or refused, which leaves the worker
  running. Nothing of that screen leaves the host but a fixed phrase or, when
  the attach client ends before Claude Code drew its own screen (input box or
  picker) and showed only one line (its refusal), that line (at most 300
  characters), shown as text. No Relay operation or view context reaches it.
- **Resume**, **Resume and send**, or a model or effort choice, resumes a stopped
  Claude Code conversation under its own id without a prompt, only when Claude Code's fresh
  list does not show it running (a job listed without a process gets a second
  look first), and counts only after a clean exit. A copy that Claude Code starts
  instead is stopped at once; it never gets a message.
  One other send resumes: a **Send** that Claude Code's daemon refuses because an
  idle worker runs an earlier Claude Code build (`ESKEW`) stops that worker, and once
  Claude Code's list no longer shows its process, resumes the conversation the same
  way, once per send. A worker in a turn or at a prompt keeps its run. A resume never
  carries the message; it is delivered only to the worker the resume confirmed. A send delivers only through the selected Claude Code worker’s daemon socket.
  A missing worker or a refused send keeps the draft for the user.
- The composer's **Keep running when idle** writes Claude's native pin under its
  own pin-file lock, for the checked saved background job, only on a Claude Code
  version whose pin code was read and listed. Another version shows the setting
  greyed out with its version. The sidebar pin is separate.
- A tool permission request from Claude Code's PermissionRequest hook (which the
  user adds to Claude Code's settings by hand; this app never edits them) is held
  in `src/claude/claude-permissions.ts` only for the conversation's own background
  worker in Claude Code's fresh list. Only the user's Approve, Always allow or
  Deny on the screen answers one: allow, allow with Claude Code's own suggested
  rules unchanged, or deny. Never send a changed tool input. Every other request,
  any failure, and a request Claude Code no longer waits on closes with no answer,
  so Claude Code's own prompt decides. The hook command imports only Node's own modules.
- A resume deletes a Claude Code process record (`sessions/<pid>.json` and that
  pid's `.key` files, never read) only on the user's second press, after the
  screen offered it, and only in `src/claude/claude-claims.ts`. The record names the
  checked conversation id, this machine (by a readable, nonempty machine id;
  without one nothing is stale) and another pid namespace that no
  visible process runs in, its own pid, and a start before the computer's; no
  process here has that pid; the file is regular with one link; Claude Code's
  fresh list does not show the conversation running; and the Claude Code
  version's record code was read and listed. The press checks it all again and
  removes only a file still the one checked, keys first.
- Claude Code's daemon control key is read only to send a message, at that
  send, and is never logged, returned or stored.

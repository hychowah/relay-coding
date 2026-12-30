# Rules for workspaces on another device

These rules add to the [root guide](../../AGENTS.md), which applies here too. They hold
for every file that touches this behaviour, not only the files in this folder.

A Codex conversation on a device also follows [the Codex rules](../codex/AGENTS.md).

- A workspace on another device (`devices.json`, `src/devices.ts`, `docs/remote-devices.md`) is reached only
  through `src/remote/`, by the user's own OpenSSH with the fixed options in `src/remote/ssh.ts`, to the
  destination the devices file names; nothing from the browser or a Relay operation becomes an SSH argument,
  and a host key that `known_hosts` lacks is never accepted. A remote command is one of that module's fixed
  scripts, with values checked to need no quoting. The one program this app puts on a device is Codex's own
  `codex-exec-server` (with, for Linux, the `bwrap` Codex ships beside it, which runs every command there), of
  this computer's Codex version, copied over SSH into a folder that, like each folder above it up to the home
  folder, is the user's own and closed to others' writes, and each file checked by SHA-256 on the device
  before every start; no sign-in, key, setting or other file of this computer goes there. Nothing connects
  until the user opens the device's workspace or acts on one of its conversations; listings use what was last
  read. A device that cannot be reached is refused with its reason, never replaced by this computer.
  A device's folders are place keys (`<device>:<path>`) wherever the server and screen pass folders. Code
  browsing there keeps the root guide's rules over the worker's calls, with two differences: the executor reads a
  file whole, so its kind and size are checked before and its path after, with no device-and-inode tie to
  what was read (a file that grows past about 6 MiB in between ends the worker's connection); and text search
  in a Git worktree is `git grep`'s own walk there.

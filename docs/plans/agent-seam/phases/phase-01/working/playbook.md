# Agent seam: playbook

Working note for the [agent seam refactor](../../../master-plan.md), deleted when
the plan closes. It records how slice 2 was done, and what its merge review
sent back, so the next slice can repeat the method, and the folder move of
slice 3. Everything was verified
only against the stand-ins.

## Steps

1. Reset the worktree to the slice's base, name the branch, link
   `node_modules` from the main checkout and make a scratch folder outside the
   repository.
2. Read the target design's section for the slice and check each of its claims
   against the code before editing: the names it removes, the equivalences the
   brief lists, and the order of reads.
3. Make one structural change, then run `npm test`, `npm run check` and the
   structure check. Commit it through /smart-commit with a bug review. Repeat.
   Slice 2 took five commits:
   - the contract file, Codex's module answering it, and the snapshot route
     building the session from one page. Claude Code's page became a local
     function in `src/server.ts` for this one commit;
   - that function moving into `src/claude/claude-conversations.ts`, with the
     constructor change, the one test edit and the agents table;
   - the session list taking the agents table;
   - the two-agent check line in four files;
   - the records.
4. Run the done measures and the third-agent probe on the last code commit,
   then `npm run test:browser`.
5. The merge review sent back four findings, fixed in three more commits: each
   agent's module owning its whole activity rule, the smaller reshapes
   together, and the records. See "What the merge review taught".

Moving inline code into a local function first, and into its module in the
next commit, kept each diff readable: the first shows the route's new shape,
the second is a move.

## Traps

- **Shell calls in an isolated worktree.** A call that mixes git with `cd`, a
  loop, a pipe, `$(...)` or a here-document is refused. Run one plain git
  command per call. `git show <commit>:<path> > <scratch file>` works alone and
  gives a base copy to count or compare against. Write a scratch script with
  the file tool, then run it in a call of its own.
- **Reviewers read the working tree.** The auditor and the bug reviewer run
  `git diff HEAD` themselves. Leave the tree alone until both have reported,
  or they review the next step's edits too.
- **A statement that starts with `(`.** The check line joins the statement
  before it unless that one ends with `;`. In all four files it follows an
  import or export line that does.
- **The check line sees additions only.** It fails when `Agent` gains a
  member or widens to `string`. It stays silent when a member is removed.
- **The probe reports more than five errors.** With a third member, `tsc` also
  stops at the agents table and at its two uses in `src/server.ts`. That is
  the table doing its job.
- **Counting the route's agent tests.** The plan's count of 11 includes
  `codexPage ?` written with a space. Use the pattern under Checks.
- **The design's comments are a start.** An audit reworded the check line's
  comment in `src/server.ts` and `src/transcripts.ts`, which also list the two
  agents by hand in places.
- **`canSend` for Codex.** The route used `!transcript.terminal` for both
  agents. `terminal` is always false for a Codex transcript, so Codex's page
  answers `true`.
- **The build version changes with every edit under `src/`.** Open screens
  reload once after a deploy of any slice. That is expected.

## What the merge review taught

- **Search the neutral files for the decision you are moving before you count
  it done.** Both agent modules called `conversationActivity` in
  `src/transcripts.ts`, which tested the agent twice. A shared function that
  tests the agent is a place that chooses, even when only the agent modules
  call it. Count the lines that test the agent in every file the rule passes
  through, before and after.
- **Break each branch before you move a rule.** Change one branch of the old
  function in scratch, run the whole default suite, note the test that fails,
  restore, and go to the next. A break that passes every test needs a pin
  before the code moves: stop and ask. Slice 2 ran eleven breaks from a scratch
  script that edited the file, ran `npm test` and restored it; each failed at
  least one test.
- **Keep the moment of each read.** In Claude Code's rule, `dismissed.get` was
  an argument of the old call, so it ran on every call, also for a blocked or
  busy conversation. Moved into the one branch that uses it, it would run less
  often, and a store that throws would throw in fewer states. Codex's rule read
  it only for a conversation no connection follows, before and after.
- **Take fields by name where a module's object goes to the screen.** A spread
  sends whatever the module left on the object, and the type check says
  nothing. The snapshot route names `status` and `asking`.
- **A move can turn one derivation into two copies.** Before the move, one
  list was built from the other in the same file. Check each list the moved
  code builds, and give it one derivation beside its agent's table
  (`MODEL_CHOICES` in `src/claude/claude.ts`, `MODE_CHOICES` in `src/codex/codex.ts`).
- **A comment above moved code may describe what left.** Read the comments
  around each place code moved out of.
- **One suite at a time.** Run whole-suite runs one after another, and the
  browser suite only when the 1-minute load (`cat /proc/loadavg`) is below
  about 8.

## A folder move (slice 3)

Slice 3 moved 14 files into `src/claude/` and `src/codex/` in three commits:

1. The move: `git mv` into folders made first with `mkdir`, the import paths,
   and the build version's walk, together, because the code does not run with
   the files moved and the imports unmoved. A scratch script rewrote every
   relative specifier by resolving it against the file's old place and
   writing it relative to the new one (53 specifiers, 12 of them in `tests/`).
   `git diff --cached --stat -M` showed the 14 as renames before the commit.
2. The two structure rules between the folders, and the paths in existing
   rules' `fix` texts.
3. The paths in text, and the records.

Traps:

- **Find paths by pattern, not by a list.** `git grep -nE 'src/(claude|codex)'`
  over the tracked files, outside the working notes, found every old path in
  text; a bare file name in a comment stays right, because names are kept.
  Globs such as `src/claude*.ts` in prose are not paths and need rewriting by
  hand.
- **The build version listed only the top of `src/`.** It now reads
  `readdirSync(..., { encoding: "utf8", recursive: true })`; without
  `encoding` the type check takes the result for `string | Buffer`. Check it
  with a scratch test that starts the app as `tests/screen.test.ts` does and
  prints `/api/version`, once per edit, each in a process of its own: the
  version is worked out when `src/server.ts` loads.
- **A file the server starts by path.** `src/terminal.ts` and
  `src/claude/claude-picker.ts` work out their PTY host's path when the module
  loads and start it at each use. A merge that moves or renames a host leaves
  the running server starting the old path until it restarts, so the
  orchestrator picks the merge time with the user.
- **An existing rule cannot change in a worker's commit.** The check's
  `loosening()` fails a change to a rule's `files` or `forbid`. The
  orchestrator added the moved host's path to the PTY host rule before the move
  and drops the old one after it. `why` and `fix` texts may change.
- **A rule's `why` is what a failing commit shows.** The first draft said the
  folders let either agent change without the other; the audit pointed out
  that `src/transcripts.ts` and `src/usage.ts` import from both. Keep the `why`
  to what the rule checks; the map says the rules see direct imports only.
- **Scratch imports prove a rule.** Append an import line to a file in one
  folder, run `python3 tools/check_structure.py`, read the rule it names, then
  `git checkout -- <file>`.
- **Checks that searched `src/*.ts`** no longer see the moved files; the
  commands below search `src/*.ts src/*/*.ts`.

## Checks

Prefix each with `PATH=$HOME/.local/bin:$PATH` where node is not on the path.

```sh
npm test                               # 162 of 162
npm run check                          # builds the screen, then tsc: no output
python3 tools/check_structure.py       # Structure follows the map.
npm run test:browser                   # 42 of 42; rerun a failed file once
git diff --stat <base> -- tests/       # only the test edits the brief allows
git diff --stat <base> -- tools/       # empty
```

The snapshot route holds no test of the agent (prints nothing):

```sh
awk '/app.get\(CONVERSATION,/,/^  \}\);/' src/server.ts \
  | grep -oE 'agent === "claude"|claude \?|claude &&|codexPage ?\?'
```

Where an activity rule is chosen, and where the Claude Code page is defined:

```sh
grep -n "stillAsks\|\.activity(" src/*.ts src/*/*.ts
# Lines that test the agent: 15 now, 17 while conversationActivity was there.
grep -cE '=== "claude"|=== "codex"|claude \?|claude &&' src/transcripts.ts
grep -n "claudeSettings\|settingsUnavailable\|keepRunningState(" src/*.ts src/*/*.ts
```

The third-agent probe: add `| "third"` to `Agent` in `src/config.ts`, run
`npx tsc`, expect `TS2741` in `src/config.ts` and `TS1360` in
`src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts`, then
revert the edit and confirm `git status` shows `src/config.ts` clean.

Names the slice removes, searched for after the last code commit (prints
nothing):

```sh
grep -n "ClaudeKnown\|HeaderSettings\|nativeClaudeModels\|codexPage\|setAside\|CodexPage\|CodexSettings\|codexActivity\|conversationActivity" src/*.ts src/*/*.ts
```

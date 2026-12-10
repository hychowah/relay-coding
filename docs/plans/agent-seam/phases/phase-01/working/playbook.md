# Agent seam: playbook

Working note for the [agent seam refactor](../../../master-plan.md), deleted when
the plan closes. It records how slice 2 was done, and what its merge review
sent back, so the next slice can repeat the method. Everything was verified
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
   - that function moving into `src/claude-conversations.ts`, with the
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
  (`MODEL_CHOICES` in `src/claude.ts`, `MODE_CHOICES` in `src/codex.ts`).
- **A comment above moved code may describe what left.** Read the comments
  around each place code moved out of.
- **One suite at a time.** Run whole-suite runs one after another, and the
  browser suite only when the 1-minute load (`cat /proc/loadavg`) is below
  about 8.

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
grep -n "stillAsks\|\.activity(" src/*.ts
# Lines that test the agent: 15 now, 17 while conversationActivity was there.
grep -cE '=== "claude"|=== "codex"|claude \?|claude &&' src/transcripts.ts
grep -n "claudeSettings\|settingsUnavailable\|keepRunningState(" src/*.ts
```

The third-agent probe: add `| "third"` to `Agent` in `src/config.ts`, run
`npx tsc`, expect `TS2741` in `src/config.ts` and `TS1360` in
`src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts`, then
revert the edit and confirm `git status` shows `src/config.ts` clean.

Names the slice removes, searched for after the last code commit (prints
nothing):

```sh
grep -n "ClaudeKnown\|HeaderSettings\|nativeClaudeModels\|codexPage\|setAside\|CodexPage\|CodexSettings\|codexActivity\|conversationActivity" src/*.ts
```

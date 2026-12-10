# Agent seam: playbook

Working note for the [agent seam refactor](../../../master-plan.md), deleted when
the plan closes. It records how slice 2 was done, so the next slice can repeat
the method. Everything was verified only against the stand-ins.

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
- **A page's activity.** `ConversationPage.activity` holds only `status` and
  `asking`. Each module takes `running` (and Codex's `followed`) off the
  answer before it returns the page, or the key reaches the snapshot.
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
- **The design's comments are a start.** Audits reworded two of them where the
  code said more than the comment: the page's `activity` in
  `src/agent-conversations.ts`, and the check line's comment in `src/server.ts`
  and `src/transcripts.ts`, which also list the two agents by hand in places.
- **`canSend` for Codex.** The route used `!transcript.terminal` for both
  agents. `terminal` is always false for a Codex transcript, so Codex's page
  answers `true`.
- **The build version changes with every edit under `src/`.** Open screens
  reload once after a deploy of any slice. That is expected.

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
grep -n "conversationActivity\|\.activity(" src/*.ts
grep -n "claudeSettings\|settingsUnavailable\|keepRunningState(" src/*.ts
```

The third-agent probe: add `| "third"` to `Agent` in `src/config.ts`, run
`npx tsc`, expect `TS2741` in `src/config.ts` and `TS1360` in
`src/server.ts`, `src/transcripts.ts`, `src/store.ts` and `src/relay.ts`, then
revert the edit and confirm `git status` shows `src/config.ts` clean.

Names the slice removes, searched for after the last code commit (prints
nothing):

```sh
grep -n "ClaudeKnown\|HeaderSettings\|nativeClaudeModels\|codexPage\|setAside\|CodexPage\|CodexSettings\|codexActivity" src/*.ts
```

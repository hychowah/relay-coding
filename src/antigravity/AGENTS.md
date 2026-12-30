# Antigravity rules

These rules add to the [root guide](../../AGENTS.md), which applies here too. They hold
for every file that touches this behaviour, not only the files in this folder.

- An Antigravity (`agy`) conversation is read from agy's files and driven only
  through `agy acp`, a child process of this server per conversation it acts on, in
  `src/antigravity/antigravity-acp.ts` over `src/json-rpc.ts`.
  - `src/antigravity/antigravity-transcript.ts` opens two names under agy's data
    folder, by fixed name and a checked conversation id: `conversation_summaries.db`,
    read only (SQLite keeps its `-wal` and `-shm` beside it, as agy does), and
    `brain/<id>/.system_generated/logs/transcript_full.jsonl`; its conversation module
    watches those and the database's `-wal`. It never lists that folder. Reading starts
    and attaches nothing.
  - `agy acp` is spawned with an argument list (`acp`, plus
    `--dangerously-skip-permissions` only for a conversation in Always proceed), never
    a shell. It runs in the conversation's folder, with the service's environment
    without this app's own settings, the launcher markers `src/config.ts` lists and
    npm's `PATH` entries, `~/.local/bin` on `PATH`, and nothing set or removed for
    agy's sign-in.
  - Only the user's start, send, stop or answer on the screen starts one. It closes
    after 10 quiet minutes, once agy's list shows the conversation idle with nothing in
    the background, and a service restart ends it.
  - The server runs two other agy commands, and only these: the model list,
    `agy --output-format=json models`, at server start and for the + form, the
    settings route, an orchestrator's choices and start, and a page's choices, at most once every ten minutes (a minute
    after a failed read); and account usage, `agy --output-format json -p /usage`,
    at server start and for Weekly usage, at most once a minute (a failed read
    included). Each runs one at a time, through one runner in
    `src/antigravity/antigravity-models.ts`, with execFile and an argument list in
    the home folder, with `agy acp`'s environment, standard input closed, a 15 s
    timeout and an output bound. Neither is asked anything else. These reads touch
    no conversation, start no turn and spend no tokens (observed:
    `docs/development.md`). `-p /usage` is agy's prompt mode, so a usage run that
    answers with a conversation id or a turn count above zero is logged as such
    (identifiers only), shows Unavailable, and usage is not run again until the
    server restarts. The reads at start run after the server listens and change
    only what is kept and the usage log; none is retried in a loop.
  - The last good list is kept in `antigravity-kept.json` in the data folder
    (only model ids and labels, and when it was read; nothing of any
    conversation). After a restart the saved list is an ordinary kept list with
    its true age (at most a day). agy's last logged usage reading under a day old
    stands in only until the first read ends (`accountUsage` in `src/usage.ts`).
    A model agy dropped since
    is refused by agy at `session/set_model`, which refuses that send with nothing
    written.
  - Every prompt follows the conversation's recorded mode (`session/set_mode`) and,
    once the user chose one, its recorded model (`session/set_model`, an id from
    agy's list, which the screen shows as a model and an effort); a refused one refuses that send, with nothing written. A
    conversation this app did not start runs in its workspace's mode, never Always
    proceed, else Default, and in the model agy keeps for it. Only the user's
    change on the screen sets a conversation's mode or model, from its next prompt;
    choosing to keep agy's current model clears the recorded one, with no list
    check, and agy keeps the conversation's current model.
    A change into or out of Always proceed also ends this app's process for the
    conversation, and with it anything that process still runs in the background;
    it is refused while that process runs a turn (a send under way included) or
    holds a request. A model or effort change worked out from the recorded model
    is refused when that record changed meanwhile.
  - Files for a start or send use the shared private staging and expiry rules. Give agy
    the staged paths in the text and native media only when supported. Confirm
    against the complete prompt text. Never retry automatically without the files.
  - One send at a time per conversation, from its start until agy answers its
    prompt. A message counts as sent only once agy wrote it to its transcript with the
    same text, or answered its prompt.
  - A queued message is the user's send delayed and may start an `agy acp`
    process. Hold up to ten text messages per conversation. Only a normal turn
    end advances the queue. Stop, interruption or failed or uncertain delivery
    halts it and keeps pending text. Never send twice. A restart clears the queue.
    Stop also cancels a direct Send still being prepared.
  - A message is never written twice by this app: not by a resume, a restart or a
    retry. A second press of the same send is written again only after that send's
    process ended with nothing typed after it.
  - No send is made while agy's list shows another program running the conversation.
  - Hold only the permission requests and questions agy asks that process for its
    conversation. Answer one only with the user's Approve (agy's one-time option,
    never an always option), Deny, reply or decline. Cancel them all only on the
    user's Stop, and drop them when the process ends. Any other request of agy's gets
    a method-not-found error.
  - An approval shows what it asks whole (`cardOf`), its folder included, or offers
    only Deny.
  - Never read, list or open `antigravity-oauth-token`; agy reads its own sign-in.

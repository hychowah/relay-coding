# Phase 1 probe notes

Working record, deleted when phase 1 closes. On 2026-12-11 the user ran one interactive `agy` (1.5.27) conversation
in a scratch folder. It ran a command, read a file, printed a long listing, and was interrupted on a second prompt
whose command had gone to the background. Afterwards its files were read once. These notes hold field names and
values only; no conversation text.

## Files (per conversation `<id>`, a UUID)

- `brain/<id>/.system_generated/logs/transcript.jsonl`: the compact transcript. Each `tool_calls[].args` value is a
  JSON-encoded string (a number appears as `"5000"`). Long fields are cut and listed in `truncated_fields`.
- `brain/<id>/.system_generated/logs/transcript_full.jsonl`: the same lines, step for step, complete. Args are plain
  JSON values, there is no `truncated_fields`, and contents are whole (one result was 10 KB here and 4 KB in the
  compact file). **Page this one.**
- `logs/chunks/transcript/00000000.jsonl` and `logs/chunks/transcript_full/00000000.jsonl` are byte-identical to the
  two files above in a conversation this short. Whether the top-level files stay complete once a second chunk
  exists is unknown (U9).
- Also present: `steps/<n>/output.txt` (a tool's raw output), `tasks/task-<n>.log`, `scratch/`, `.user_uploaded/`,
  and `conversations/<id>.db`. None of them is needed.
- `history.jsonl` lines: `{display, timestamp, workspace, conversationId?, type?}`. Not needed.
- No data-root environment variable appears in `agy --help` (U6), so the root is an injected option.

## Transcript lines

- Keys seen: `step_index`, `source`, `type`, `status`, `created_at`, `content`, `thinking`, `tool_calls`, `model`,
  `input_tokens`, `output_tokens`, `cache_read_tokens` (plus `truncated_fields` in the compact file).
- `created_at`: ISO 8601 UTC with `Z`, second precision (`2026-12-11T02:22:04Z`).
- `step_index` runs 0, 1, 2, … with no gaps.
- Values seen:
  - `source`: `USER_EXPLICIT`, `MODEL`
  - `type`: `USER_INPUT`, `PLANNER_RESPONSE`, `GENERIC`
  - `status`: `DONE`, `RUNNING`
- `USER_INPUT`: `content` wraps the user's text in `<USER_REQUEST>…</USER_REQUEST>`, followed by
  `<ADDITIONAL_METADATA>…</ADDITIONAL_METADATA>` and, on the first message, `<USER_SETTINGS_CHANGE>…</USER_SETTINGS_CHANGE>`.
  Show only the text inside `USER_REQUEST`.
- `PLANNER_RESPONSE`: `model` (an id string), token counts, optional `thinking`, optional `tool_calls`
  `[{name, args}]`, and optional `content`. The final reply is a planner step with `content` and no calls. Every
  planner step seen had at most one call.
- A tool's result is the next step, type `GENERIC` (for both `run_command` and `read_file`). Its `content` starts
  with `Created At: <local time>\n` and, once finished, `Completed At: <local time>\n`, then the output.
- Tools and args seen:
  - `run_command`: `CommandLine`, `WaitMsBeforeAsync`, `NotificationTimeoutSeconds`, `toolSummary`
  - `read_file`: `Path`
- A command that went to the background leaves its result step with `status: RUNNING` and content "Tool is running as
  a background task with task id: <id>/task-<n>". It stays `RUNNING` after the user interrupts and quits.

## Summaries database (`conversation_summaries.db`)

- One row per conversation. `workspace_uris` is a JSON array of `file://` URIs (one here). `parent_conversation_id` is
  `''` for a top-level conversation, and `conversation_parents` was empty.
- `title` and `preview` are both set.
- `last_modified_time` and `last_user_input_time` look like `2026-12-11 02:22:35.153072982+00:00`.
- After the interrupt and quit: `status = CASCADE_RUN_STATUS_IDLE`, `not_fully_idle = 1` (the background task never
  finished), `killed = 0`. So `not_fully_idle` is not a working signal. The working value of `status` was not
  observed: the user chose a single read afterwards over polling during the turn.
- The database was written about 5 s after the transcript's last write (U8: yes). An open page learns that the turn
  ended only from the database, so agy's watch covers the database file and its `-wal` as well as the transcript.
- `-wal` and `-shm` files exist beside it, so the database is in WAL mode.

## Still open

- The table name `conversation_summaries` and its id column `conversation_id` come from hapi's reader, not from the
  probe; checked at the exit evidence (a wrong name shows the listing warning).
- U4 (part): the `status` value while a turn runs. Design: `working` = `status` is not `CASCADE_RUN_STATUS_IDLE`,
  bounded by 15 minutes since `last_modified_time`.
- U5: whether a read-only `node:sqlite` open sees agy's current rows while agy writes (checked at the exit evidence).
- U7: whether the transcript is appended or replaced (checked at the exit evidence, on a live page).
- U9: chunk rollover for long conversations.

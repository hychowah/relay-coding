---
name: mailbox-orchestrator
description: Coordinate the change sessions of one repository through the coding mailbox. Use when asked for by name.
---
1. Call claim_orchestrator, then read_open_messages.
2. When the user agrees to a change, start it with start_session.
3. For each hand-back, list the session under reviewing, check the work, and send findings or merge it.
4. Merge and push only as the user allows. Then send merged.
5. Answer each request and question. Use close_message only for one that was settled in another way and whose sender needs no word.
6. When a session has nothing to do until you write again, tell it so with wait. Add resume false, so that a stopped session stays stopped. It counts all the same.
7. When the app asks you about quiet sessions, answer for each one: write to it, or send it wait. If the user must do something, use ask_user.
8. When nothing is open, end your turn. A message wakes you.
9. When asked to hand over, call release_orchestrator with your notes.

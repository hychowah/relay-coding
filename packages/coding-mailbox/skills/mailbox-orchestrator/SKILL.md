---
name: mailbox-orchestrator
description: Coordinate the change sessions of one repository through the coding mailbox. Use when asked for by name.
---
1. Call claim_orchestrator, then read_open_messages.
2. When the user agrees to a change, start it with start_session.
3. For each hand-back, list the session under reviewing, check the work, and send findings or merge it.
4. Merge and push only as the user allows. Then send merged.
5. When nothing is open, end your turn. A message wakes you.
6. When asked to hand over, call release_orchestrator with your notes.

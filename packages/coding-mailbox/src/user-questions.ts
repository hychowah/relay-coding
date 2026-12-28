// Questions to the user that stay open through later messages and a stopped session, until they are dealt with.
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Address } from "./message-log.ts";

/** Stores a question from `session` to the user and answers its ID. */
export function askUser(db: DatabaseSync, session: Address, { question, choices }: { question: string; choices: string[] }) {
  const id = randomUUID();
  db.prepare("INSERT INTO user_questions (id, session, asked_at, question, choices) VALUES (?, ?, ?, ?, ?)")
    .run(id, session, Date.now(), question, JSON.stringify(choices));
  return id;
}

/** Closes a question `session` asked. Closing it again changes nothing. */
export function closeQuestion(db: DatabaseSync, session: Address, id: string) {
  const closed = db.prepare("UPDATE user_questions SET closed_at = coalesce(closed_at, ?) WHERE id = ? AND session = ?").run(Date.now(), id.toLowerCase(), session);
  if (!closed.changes) throw new Error("This session asked no question with this ID.");
}

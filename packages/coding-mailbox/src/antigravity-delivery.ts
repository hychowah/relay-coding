import { fork } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Undelivered, type Provider } from "./message-log.ts";
import { openMailbox } from "./private-store.ts";

export function openWorkers(directory: string) {
  const db = openMailbox(directory);
  db.exec(`
    CREATE TABLE IF NOT EXISTS agy_workers (id TEXT PRIMARY KEY, owner TEXT NOT NULL, pid INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS agy_input (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, body TEXT NOT NULL, expires INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX IF NOT EXISTS agy_pending ON agy_input(owner, state);
    DELETE FROM agy_input WHERE expires < unixepoch() * 1000 - 60000;
  `);
  return db;
}

// A restarted worker never consumes requests addressed to an earlier process.
export function liveOwner(db: DatabaseSync, id: string): string | undefined {
  const row = db.prepare("SELECT owner, pid FROM agy_workers WHERE id = ?").get(id);
  if (!row) return;
  try { process.kill(Number(row.pid), 0); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    db.prepare("DELETE FROM agy_workers WHERE id = ? AND owner = ?").run(id, row.owner);
    return;
  }
  return String(row.owner);
}

export function savedFolder(id: string) {
  const file = join(homedir(), ".gemini/antigravity-cli/conversation_summaries.db");
  const db = new DatabaseSync(file, { readOnly: true, timeout: 3000 });
  try {
    const row = db.prepare("SELECT workspace_uris, status, not_fully_idle FROM conversation_summaries WHERE conversation_id = ? AND coalesce(parent_conversation_id,'') = ''").get(id);
    if (!row) throw new Error("No saved local Antigravity conversation with this ID.");
    if (row.status !== "CASCADE_RUN_STATUS_IDLE" || row.not_fully_idle !== 0) throw new Error("Antigravity still has work running in this conversation.");
    const uri = JSON.parse(String(row.workspace_uris)).find((entry: unknown) => typeof entry === "string" && entry.startsWith("file:"));
    if (!uri) throw new Error("The saved conversation has no local workspace.");
    const folder = fileURLToPath(uri);
    if (!existsSync(folder)) throw new Error("The folder this session ran in no longer exists, so it cannot go on.");
    return folder;
  } finally { db.close(); }
}

async function reopen(id: string, directory: string) {
  const child = fork(fileURLToPath(new URL("./antigravity-worker.ts", import.meta.url)), ["--resume", id], {
    detached: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, CODING_MAILBOX_DIR: directory },
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); reject(new Error("Antigravity worker startup timed out.")); }, 12_000);
      function finish(error?: Error) { clearTimeout(timer); if (error) reject(error); else resolve(); }
      child.once("message", (message: { ready?: string; error?: string }) => finish(message.ready === id ? undefined : new Error(message.error || "Unexpected worker ID.")));
      child.once("error", finish);
      child.once("exit", () => finish(new Error("Antigravity worker exited during startup.")));
    });
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

/** Where a worker returns its answer: the session that sent the message or, when it held one, its role's address. */
export type ReturnAddress = { provider: Provider; sessionId: string; role?: string };

export async function deliverToAntigravity(id: string, messageId: string, text: string, resume: boolean, replyTo: ReturnAddress | undefined, directory: string) {
  let db: DatabaseSync | undefined;
  let queued = false;
  try {
    db = openWorkers(directory);
    if (!liveOwner(db, id) && resume) await reopen(id, directory);
    const owner = liveOwner(db, id);
    if (!owner) throw new Error("No listening Antigravity worker for this session ID.");
    const expires = Date.now() + 32_000;
    // The role goes beside `replyTo`: a worker from before roles reads only that, and takes no other field in it.
    const { role: replyRole, ...session } = replyTo ?? {};
    db.prepare("INSERT INTO agy_input (id, owner, body, expires) VALUES (?, ?, ?, ?)")
      .run(messageId, owner, JSON.stringify({ text, replyTo: replyTo && session, replyRole }), expires);
    queued = true;
    const status = db.prepare("SELECT state FROM agy_input WHERE id = ?");
    while (Date.now() < expires && liveOwner(db, id) === owner) {
      if (status.get(messageId)?.state === "accepted") return {};
      await delay(100);
    }
    throw new Error("Worker unavailable or timed out.");
  } catch (error) {
    let unknown = false;
    if (queued && db) {
      // Cancel a still-pending send atomically with observing its final status. An expired or
      // abandoned call must never be picked up by a worker after being reported as failed.
      try {
        const row = db.prepare("DELETE FROM agy_input WHERE id = ? RETURNING state").get(messageId);
        queued = false;
        if (row?.state === "accepted") return {};
        unknown = row?.state !== "pending";
      } catch { unknown = true; }
    }
    throw new Undelivered(unknown ? "unknown" : "failed", error instanceof Error ? error.message : String(error), { cause: error });
  } finally {
    try { if (queued) db?.prepare("DELETE FROM agy_input WHERE id = ?").run(messageId); }
    finally { db?.close(); }
  }
}

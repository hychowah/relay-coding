// Own agy's documented stream-json stdin. Other sessions submit to this particular worker by UUID.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { sendToSession } from "./session-message.ts";
import type { ReturnAddress } from "./antigravity-delivery.ts";
import { defaultDirectory, liveOwner, openWorkers, savedFolder } from "./antigravity-delivery.ts";

async function returnReply(sender: string, address: ReturnAddress, inReplyTo: string, body: string) {
  // Keep complete Unicode characters across the mailbox's 4,000 UTF-16 unit boundary.
  let part = "";
  for (const character of body) {
    if (part.length + character.length > 4000) {
      if (part.trim()) await sendToSession(sender, { ...address, inReplyTo, body: part }, "antigravity", defaultDirectory());
      part = "";
    }
    part += character;
  }
  if (part.trim()) await sendToSession(sender, { ...address, inReplyTo, body: part }, "antigravity", defaultDirectory());
}

async function run() {
  const args = process.argv.slice(2);
  const resume = args[0] === "--resume";
  if ((resume && args.length !== 2) || (!resume && (args.length !== 1 || !args[0].trim()))) {
    throw new Error("Usage: node antigravity-worker.ts 'initial prompt' | --resume <saved UUID>");
  }
  let id = resume ? z.uuid().parse(args[1]).toLowerCase() : undefined;
  const db = openWorkers(defaultDirectory());
  const owner = randomUUID();
  const automatic = !!process.send;
  function claim(session: string) {
    liveOwner(db, session); // Reap a dead worker before the atomic claim.
    return !!db.prepare("INSERT OR IGNORE INTO agy_workers VALUES (?, ?, ?)").run(session, owner, process.pid).changes;
  }
  function ready(session: string) {
    if (process.send && process.connected) process.send({ ready: session });
    else console.log(`Antigravity worker ${session}`);
  }

  try {
    if (id && !claim(id)) {
      if (!automatic) throw new Error("A mailbox worker already owns this conversation.");
      ready(id);
      return;
    }
    const cwd = id ? savedFolder(id) : process.cwd();
    const env = { ...process.env };
    // GUI-launched MCP servers can inherit only the system PATH. Keep its search order.
    const userBin = join(homedir(), ".local", "bin");
    const searchPath = env.PATH ?? "/usr/bin:/bin";
    if (!searchPath.split(delimiter).includes(userBin)) {
      env.PATH = searchPath ? searchPath + delimiter + userBin : userBin;
    }
    delete env.CODEX_THREAD_ID;
    delete env.CLAUDE_CODE_SESSION_ID;
    delete env.ANTIGRAVITY_CONVERSATION_ID;
    const child = spawn(env.AGY_PATH || "agy", [
      "--input-format", "stream-json", "--output-format", "stream-json", "--disable-slash-commands",
      ...(id ? ["--conversation", id] : []),
    ], { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      let busy = !resume;
      let message: string | undefined;
      let reply: { address: ReturnAddress; inReplyTo: string } | undefined;
      let initialized = false;
      let idleSince = Date.now();
      let failure: Error | undefined;
      const lines = createInterface({ input: child.stdout });
      function stop() { child.kill(); }
      function fail(error: Error) { failure = error; stop(); }
      function write(text: string) {
        child.stdin.write(JSON.stringify({ event: "user", message: { content: text } }) + "\n");
      }
      const tick = setInterval(() => {
        if (!id || busy || child.killed) return;
        try {
          const row = db.prepare(`UPDATE agy_input SET state = 'submitting' WHERE id = (
            SELECT id FROM agy_input WHERE owner = ? AND state = 'pending' AND expires > ? ORDER BY rowid LIMIT 1
          ) RETURNING id, body`).get(owner, Date.now());
          if (row) {
            busy = true;
            message = String(row.id);
            const payload = JSON.parse(String(row.body));
            reply = payload.replyTo ? { address: payload.replyTo, inReplyTo: message } : undefined;
            write(payload.text);
          } else if (automatic && Date.now() - idleSince >= 60_000) stop();
        } catch (error) { fail(error as Error); }
      }, 100);
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      child.stdin.on("error", fail);
      child.once("error", err => { failure = err; });
      child.once("spawn", () => {
        if (id) ready(id);
        else write(args[0]);
      });
      lines.on("line", line => {
        try {
          const event = JSON.parse(line);
          if (event.event === "init") {
            const actual = z.uuid().parse(event.conversation_id).toLowerCase();
            if (id && actual !== id) throw new Error("Antigravity reported a different conversation ID.");
            if (!id) {
              if (!claim(actual)) throw new Error("Conversation already has a worker.");
              id = actual;
              ready(id);
            }
            initialized = true;
          }
          const step = event.step_update;
          if (initialized && message && event.event === "step_update" && step?.conversation_id === id &&
              step.step_type === "user_input" && step.state === "DONE") {
            db.prepare("UPDATE agy_input SET state = 'accepted' WHERE id = ? AND owner = ?").run(message, owner);
            message = undefined;
          }
          if (event.event === "result") {
            if (!initialized || event.result?.conversation_id !== id) throw new Error("Unexpected Antigravity result identity.");
            // A missing input confirmation is ambiguous, even if the provider reports a turn error.
            if (message) throw new Error("Antigravity ended the turn without confirming its input.");
            if (!automatic) console.log(event.result.response || event.result.error || event.result.status);
            const response = event.result.response;
            const target = reply;
            reply = undefined;
            const sent = target && id && event.result.status === "SUCCESS" && typeof response === "string"
              ? returnReply(id, target.address, target.inReplyTo, response) : Promise.resolve();
            void sent.catch(error => console.error(`Antigravity reply failed: ${error.message}`)).finally(() => {
              busy = false;
              idleSince = Date.now();
            });
          }
        } catch (error) { fail(error as Error); }
      });
      child.once("close", (code, signal) => {
        clearInterval(tick);
        lines.close();
        process.off("SIGINT", stop);
        process.off("SIGTERM", stop);
        if (failure) reject(failure);
        else if (code && !signal && !child.killed) reject(new Error(`agy exited with code ${code}`));
        else resolve();
      });
    });
  } finally {
    db.prepare("DELETE FROM agy_workers WHERE owner = ?").run(owner);
    db.close();
  }
}

run().catch(error => {
  const reason = error instanceof Error ? error.message : String(error);
  if (process.send && process.connected) process.send({ error: reason });
  console.error(reason);
  process.exitCode = 1;
});

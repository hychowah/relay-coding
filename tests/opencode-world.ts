// This app's driver over a synthetic database and the stand-in server (opencode-stand-in.ts), for the tests of the driver and
// of the messages that wait for it. No real OpenCode runs.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { createOpencodeDrive } from "../src/opencode/opencode-drive.ts";
import type { OpencodeMode } from "../src/opencode/opencode-modes.ts";
import { createOpencodeServer } from "../src/opencode/opencode-server.ts";
import { OpencodeChoices, OpencodeSends } from "../src/store.ts";
import { opencodeStore } from "./fixture.ts";
import { standInOpencode } from "./opencode-stand-in.ts";

delete process.env.XDG_RUNTIME_DIR; // no scope of the user's own systemd

export async function until(check: () => unknown) {
  for (let tries = 0; !check(); tries++) {
    if (tries > 400) throw new Error("timed out");
    await new Promise((done) => setTimeout(done, 10));
  }
}
export function world(t: TestContext) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "opencode-drive-"))), root = join(dir, "store"), folder = join(dir, "notes"), dataDir = join(dir, "data");
  mkdirSync(folder);
  const store = opencodeStore(root), opencode = standInOpencode(t, dir, root);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  /** The app; another one over the same folders is the app after a restart. */
  const app = (confirm = 5_000, lost = 300_000, answer = 30_000) => {
    const server = createOpencodeServer({ command: opencode.command, dataDir, waits: { again: 10, answer } });
    const drive = createOpencodeDrive({ server, root, sends: new OpencodeSends(dataDir), choices: new OpencodeChoices(dataDir), waits: { confirm, late: 300, lost, look: 10, again: 10 } });
    return { ...drive, get unreadable() { return drive.unreadable; }, get forgotten() { return drive.forgotten; }, send: (id: string, message: { text: string; requestId: string }, free = () => {}) => drive.send(id, message, free) };
  };
  const rows = (query: string, ...values: string[]) => { const database = new DatabaseSync(join(root, "opencode.db"), { readOnly: true, timeout: 2_000 }); try { return database.prepare(query).all(...values); } finally { database.close(); } };
  const texts = (id: string) => rows("SELECT p.data FROM part p WHERE p.session_id = ? ORDER BY p.time_created, p.id", id).map(({ data }) => JSON.parse(data as string).text);
  const prompts = () => opencode.requests().filter(({ path }) => path.endsWith("/prompt_async"));
  const drive = app();
  /** A session this app started, whose first message is "First". */
  const started = async (mode: OpencodeMode = "own-rules") => {
    const outcome = await drive.start(folder, "First", mode);
    assert.equal(outcome.kind, "started");
    return (outcome as { conversationId: string }).conversationId;
  };
  return { dir, root, folder, store, opencode, app, drive, started, rows, texts, prompts, sent: () => opencode.requests().filter(({ method }) => method !== "GET").length,
    put: async (state: Parameters<typeof opencode.put>[0]) => { await opencode.put(state); await opencode.event(folder, "session.status"); } };
}

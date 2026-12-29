// Sessions for the mailbox's tests: each connects as one Claude Code session does, to a mailbox process of its own, all
// on one temporary mailbox, home folder and stand-in Claude Code. Nothing here reaches the user's own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { openLog } from "../src/message-log.ts";
import { claudeAgents, standInDaemon } from "../../../tests/claude-stand-in.ts";

export async function mailboxSessions(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mailbox-sessions-")));
  const config = join(root, "claude"), mail = join(root, "mail"), hidden = join(root, "hidden");
  mkdirSync(join(config, "daemon"), { recursive: true });
  writeFileSync(join(config, "daemon", "control.key"), "synthetic-control-key\n", { mode: 0o600 });
  const daemon = await standInDaemon(t, config);
  daemon.answer({ ok: true, op: "reply" });
  // The stand-in `claude`, whose list is empty while the `hidden` file is there: a session it never shows.
  const claude = join(root, "claude-command");
  writeFileSync(claude, `#!/bin/sh\nif [ "$1" = agents ] && [ -e '${hidden}' ]; then echo '[]'; exit 0; fi\nexec '${claudeAgents.command}' "$@"\n`, { mode: 0o755 });
  const db = openLog(mail);
  const clients: Client[] = [];
  t.after(async () => {
    await Promise.all(clients.map(client => client.close()));
    db.close();
    writeFileSync(claudeAgents.list, "[]");
    claudeAgents.ran();
    rmSync(root, { recursive: true, force: true });
  });

  /** A git repository with a linked worktree. */
  function repository(name: string) {
    const folder = join(root, name), worktree = join(root, `${name}-change`);
    const git = (...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { stdio: "pipe" });
    mkdirSync(folder, { recursive: true });
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "Start");
    git("worktree", "add", "--quiet", worktree);
    return { folder, worktree };
  }

  /** A session that works in `folder`. `running` lists it as a background worker, so messages reach the daemon. */
  async function session(folder: string, { id = randomUUID() as string, running = true } = {}) {
    mkdirSync(join(config, "projects", "-work"), { recursive: true });
    writeFileSync(join(config, "projects", "-work", `${id}.jsonl`), JSON.stringify({ type: "user", uuid: "u1", sessionId: id, cwd: folder,
      timestamp: "2026-01-01T00:00:01.000Z", message: { role: "user", content: "Work." } }) + "\n");
    if (running) workers.set(id, { id: id.slice(0, 8), sessionId: id, kind: "background", pid: process.pid, status: "idle", state: "done" });
    writeFileSync(claudeAgents.list, JSON.stringify([...workers.values()]));
    const client = new Client({ name: "session", version: "1" });
    clients.push(client);
    const transport = new StdioClientTransport({
      command: process.execPath, args: [fileURLToPath(new URL("../src/mailbox-mcp.ts", import.meta.url)), mail, "claude", "codex"],
      cwd: root, stderr: "pipe",
      env: { PATH: process.env.PATH!, HOME: root, TMPDIR: root, CLAUDE_CONFIG_DIR: config, CLAUDE_PATH: claude, CLAUDE_CODE_SESSION_ID: id, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR! },
    });
    await client.connect(transport);
    async function answer(name: string, input: object = {}) {
      const result = await client.callTool({ name, arguments: { ...input } });
      assert.ok(Array.isArray(result.content) && result.content[0].type === "text");
      return { error: !!result.isError, text: result.content[0].text as string };
    }
    return {
      id, address: `claude:${id}`, client, transport,
      async call(name: string, input: object = {}) {
        const { error, text } = await answer(name, input);
        assert.ok(!error, text);
        return JSON.parse(text);
      },
      async refused(name: string, input: object, reason: RegExp) {
        const { error, text } = await answer(name, input);
        assert.ok(error, text);
        assert.match(text, reason);
        return text;
      },
    };
  }
  const workers = new Map<string, object>();
  const rows = (sql: string, ...values: string[]) => db.prepare(sql).all(...values).map(row => ({ ...row }) as Record<string, any>);
  /** The first row `sql` finds, once it finds one. */
  async function row(sql: string, ...values: string[]) {
    for (let i = 0; i < 400; i++) {
      const [found] = rows(sql, ...values);
      if (found) return found;
      await delay(10);
    }
    throw new Error(`No row: ${sql}`);
  }
  return { root, mail, db, rows, row, daemon, repository, session, hidden, environment: { HOME: root, CLAUDE_CONFIG_DIR: config, CLAUDE_PATH: claude, CODING_MAILBOX_DIR: mail } };
}

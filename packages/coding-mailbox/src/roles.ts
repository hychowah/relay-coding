// The orchestrator of a repository: who holds the role, how it passes on, and its fixed address `orchestrator:<project>`.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename, isAbsolute } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { conversationContext } from "../../../src/claude/claude-delivery.ts";
import { adoptOpenMessages, atomically, record, roleOf, type Address } from "./message-log.ts";

const run = promisify(execFile);

const ROLE = "orchestrator:";
/** A project's orchestrator as a recipient, whoever holds the role when the message is sent. */
export const roleAddress = (project: string) => ROLE + project;
/** The project a recipient names, by folder name or path, or nothing when it is not a role address. */
export const roleTarget = (recipient: string) => recipient.startsWith(ROLE) ? recipient.slice(ROLE.length) : undefined;

/** The repository `folder` is in, by its main worktree's path, and every worktree it has now, all as real paths. */
export async function projectOf(folder: string): Promise<{ project: string; worktrees: string[] }> {
  const { stdout } = await run("git", ["-C", folder, "worktree", "list", "--porcelain"], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })
    .catch(error => { throw new Error(`Git finds no repository at ${folder}.`, { cause: error }); });
  const listed = stdout.split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
  // A worktree whose folder is gone stays listed until git prunes it.
  const present = await Promise.all(listed.map(path => realpath(path).catch(() => undefined)));
  if (!present[0]) throw new Error(`Git finds no main worktree for ${folder}.`);
  return { project: present[0], worktrees: present.filter(path => path !== undefined) };
}

/**
 * The repository a session works in: for Claude Code, from the folder its transcript records; for the others, and for
 * a Claude Code session whose folder is gone, from the folder this mailbox process was started in.
 */
async function callerProject(caller: Address) {
  const folder = caller.startsWith("claude:") ? (await conversationContext(caller.slice("claude:".length), false))?.folder : undefined;
  const found = folder ? await projectOf(folder).catch(() => undefined) : undefined;
  return (found ?? await projectOf(process.cwd())).project;
}

/**
 * Makes `caller` the orchestrator of its repository and answers that project. Refused while another session holds the
 * role, unless `replace`, and while `caller` holds another project's. Claiming a role it holds changes nothing.
 * The messages to and from `caller` that still need a reply become the role's, so they pass on with it. That cannot be
 * undone, so a claim is refused when `repository`, where the caller says it works, is not the project found for it.
 */
export async function claimRole(db: DatabaseSync, caller: Address, { repository, replace }: { repository: string; replace: boolean }) {
  const project = await callerProject(caller), meant = (await projectOf(repository)).project;
  if (meant !== project) throw new Error(`Nothing was claimed: the mailbox finds this session in ${project}, not in ${meant}. Tell the user.`);
  return atomically(db, () => {
    const other = roleOf(db, caller);
    if (other === project) return { project };
    if (other) throw new Error(`This session is the orchestrator of ${other}. Release that role first.`);
    const holder = holderOf(db, project);
    if (holder && !replace) throw new Error(`${holder} is the orchestrator of ${project}. Tell the user. It can release the role, or the user can ask you to replace it.`);
    // A release leaves its handover for the next holder. A holder that was replaced left none.
    db.prepare(`
      INSERT INTO orchestrators (project, session, changed_at) VALUES (:project, :caller, :now)
      ON CONFLICT (project) DO UPDATE SET handover = CASE WHEN session IS NULL THEN handover END, session = :caller, changed_at = :now
    `).run({ project, caller, now: Date.now() });
    adoptOpenMessages(db, caller, project);
    return { project, ...(holder ? { replaced: holder } : {}) };
  });
}

/** Gives up the role `caller` holds and leaves `handover` for the next session that claims it. */
export function releaseRole(db: DatabaseSync, caller: Address, handover: string) {
  return atomically(db, () => {
    const project = roleOf(db, caller);
    if (!project) throw new Error("This session is not an orchestrator.");
    const id = randomUUID();
    record(db, { id, from: caller, role: project, kind: "note", body: handover }, "waiting");
    db.prepare("UPDATE orchestrators SET session = NULL, changed_at = ?, handover = ? WHERE project = ?").run(Date.now(), id, project);
    return { project, messageId: id };
  });
}

/** The session that holds a project's role now, if any. */
export function holderOf(db: DatabaseSync, project: string): Address | undefined {
  return db.prepare("SELECT session FROM orchestrators WHERE project = ?").get(project)?.session as Address | undefined ?? undefined;
}

/**
 * The project that `orchestrator:<name>` means: a full path in any worktree of it, or its folder's name when only one
 * project the mailbox knows (the sender's own, and those that had an orchestrator) has that name.
 */
export async function namedProject(db: DatabaseSync, name: string, sender: Address) {
  const known = new Set(db.prepare("SELECT project FROM orchestrators").all().map(row => String(row.project)));
  if (known.has(name)) return name;
  if (isAbsolute(name)) return (await projectOf(name)).project;
  const own = await callerProject(sender).catch(() => undefined);
  if (own) known.add(own);
  const named = [...known].filter(project => basename(project) === name);
  if (named.length === 1) return named[0];
  throw new Error(named.length ? `More than one project is named ${name}. Use the full path: ${named.join(" or ")}.`
    : `No project named ${name} has had an orchestrator. Use the project's full path.`);
}

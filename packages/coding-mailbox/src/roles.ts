// The orchestrator of a repository: who holds the role, how it passes on, and its fixed address `orchestrator:<project>`.
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { conversationContext } from "../../../src/claude/claude-delivery.ts";
import { adoptOpenMessages, atomically, record, roleOf, type Address } from "./message-log.ts";

const run = promisify(execFile);
const git = async (folder: string, ...args: string[]) => (await run("git", ["-C", folder, ...args], { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 })).stdout;

const ROLE = "orchestrator:";
/** A project's orchestrator as a recipient, whoever holds the role when the message is sent. */
const roleAddress = (project: string) => ROLE + project;
/** The project a recipient names, by folder name or path, or nothing when it is not a role address. */
export const roleTarget = (recipient: string) => recipient.startsWith(ROLE) ? recipient.slice(ROLE.length) : undefined;

/**
 * The repository `folder` is in, all as real paths. `project` is the path git lists first. Everything stored about a
 * project goes by it, because every mailbox process, of any age and from any worktree, finds the same one, and so one
 * session at a time holds the role. `main` is the folder one works in, for everything a session reads or is told: it is
 * another one when the Git data is in a folder of its own. `worktrees` are the worktrees it has now, `main` first.
 */
export async function projectOf(folder: string): Promise<{ project: string; main: string; worktrees: string[] }> {
  const listing = await git(folder, "worktree", "list", "--porcelain")
    .catch(error => { throw new Error(`Git finds no repository at ${folder}.`, { cause: error }); });
  const listed = listing.split("\n").filter(line => line.startsWith("worktree ")).map(line => line.slice("worktree ".length));
  // A worktree whose folder is gone stays listed until git prunes it.
  const present = await Promise.all(listed.map(path => realpath(path).catch(() => undefined)));
  const [project, ...linked] = present;
  if (!project) throw new Error(`Git finds no main worktree for ${folder}.`);
  const main = await workingFolder(project, folder);
  return { project, main, worktrees: [main, ...linked.filter(path => path !== undefined)] };
}

/**
 * The working folder of the repository git lists as `project`, asked from `folder`; `project` when it is that folder, or
 * when nothing says for certain. Only a folder that leads back to the Git data by itself counts: `core.worktree` can be
 * missing or name a folder of something else. A submodule stays as git lists it. The Relay app holds the same rule
 * (src/workspaces/worktrees.ts), and tests/repositories.ts tests both.
 */
async function workingFolder(project: string, folder: string): Promise<string> {
  if (await stat(join(project, ".git")).catch(() => undefined)) return project;
  for (const from of new Set([folder, project])) {
    const top = (await git(from, "rev-parse", "--show-toplevel").catch(() => "")).replace(/\n$/, "");
    // Asked there, because git inside a submodule's own Git folder does not say that it is one.
    if (top && await git(top, "rev-parse", "--absolute-git-dir", "--show-superproject-working-tree").catch(() => "") === `${project}\n`) return top;
  }
  return project;
}
/** The working folder of a stored project, or the project itself when git cannot say, as when it is gone. */
export const folderOf = (project: string) => workingFolder(project, project);

/**
 * The repository a session works in: for Claude Code, from the folder its transcript records; for the others, and for
 * a Claude Code session whose folder is gone, from the folder this mailbox process was started in.
 */
export async function callerProject(caller: Address) {
  const folder = caller.startsWith("claude:") ? (await conversationContext(caller.slice("claude:".length), false))?.folder : undefined;
  const found = folder ? await projectOf(folder).catch(() => undefined) : undefined;
  return found ?? await projectOf(process.cwd());
}

/**
 * Makes `caller` the orchestrator of its repository and answers that project's folder. Refused while another session holds the
 * role, unless `replace`, and while `caller` holds another project's. Claiming a role it holds changes nothing.
 * The messages to and from `caller` that still need a reply become the role's, so they pass on with it. That cannot be
 * undone, so a claim is refused when `repository`, where the caller says it works, is not the project found for it.
 */
export async function claimRole(db: DatabaseSync, caller: Address, { repository, replace }: { repository: string; replace: boolean }) {
  // The app cannot start one as an orchestrator or hand the role over to it yet.
  if (caller.startsWith("opencode:")) throw new Error("Nothing was claimed: an OpenCode session cannot be an orchestrator yet. Tell the user.");
  const { project, main } = await callerProject(caller), meant = await projectOf(repository);
  if (meant.project !== project) throw new Error(`Nothing was claimed: the mailbox finds this session in ${main}, not in ${meant.main}. Tell the user.`);
  const { other, ...claimed } = atomically(db, () => {
    const other = roleOf(db, caller);
    if (other === project) return { project: main };
    if (other) return { project: main, other };
    const holder = holderOf(db, project);
    if (holder && !replace) throw new Error(`${holder} is the orchestrator of ${main}. Tell the user. It can release the role, or the user can ask you to replace it.`);
    // A release leaves its handover for the next holder. A holder that was replaced left none.
    db.prepare(`
      INSERT INTO orchestrators (project, session, changed_at) VALUES (:project, :caller, :now)
      ON CONFLICT (project) DO UPDATE SET handover = CASE WHEN session IS NULL THEN handover END, session = :caller, changed_at = :now
    `).run({ project, caller, now: Date.now() });
    adoptOpenMessages(db, caller, project);
    return { project: main, ...(holder ? { replaced: holder } : {}) };
  });
  if (other) throw new Error(`This session is the orchestrator of ${await folderOf(other)}. Release that role first.`);
  return claimed;
}

/** Gives up the role `caller` holds and leaves `handover` for the next session that claims it. */
export async function releaseRole(db: DatabaseSync, caller: Address, handover: string) {
  const { project, messageId } = atomically(db, () => {
    const project = roleOf(db, caller);
    if (!project) throw new Error("This session is not an orchestrator.");
    const id = randomUUID();
    record(db, { id, from: caller, role: project, kind: "note", body: handover }, "waiting");
    db.prepare("UPDATE orchestrators SET session = NULL, changed_at = ?, handover = ? WHERE project = ?").run(Date.now(), id, project);
    return { project, messageId: id };
  });
  return { project: await folderOf(project), messageId };
}

/** The session that holds a project's role now, if any. */
export function holderOf(db: DatabaseSync, project: string): Address | undefined {
  return db.prepare("SELECT session FROM orchestrators WHERE project = ?").get(project)?.session as Address | undefined ?? undefined;
}

const storedProjects = (db: DatabaseSync) => db.prepare("SELECT project FROM orchestrators").all().map(row => String(row.project));

/**
 * The address of a project's role: by its working folder, unless a role is stored under that folder itself, from before
 * the repository's Git data moved out of it. Mailbox processes from before `main` would send to that one.
 */
export const addressOfRole = (db: DatabaseSync, { project, main }: { project: string; main: string }) => roleAddress(storedProjects(db).includes(main) ? project : main);

/**
 * The project that `orchestrator:<name>` means, and its folder: a full path in any worktree of it, or its folder's name
 * when only one project the mailbox knows (the sender's own, and those that had an orchestrator) has that name. The path
 * and name of a separate Git folder count too, because earlier messages gave them as the address. A role stored under what is now another project's
 * working folder is out of date, and that project is meant.
 */
export async function namedProject(db: DatabaseSync, name: string, sender: Address) {
  const stored = storedProjects(db);
  if (stored.includes(name)) {
    const now = await projectOf(name).catch(() => undefined);
    return now?.main === name ? now : { project: name, main: await folderOf(name) };
  }
  if (isAbsolute(name)) return projectOf(name);
  const own = await callerProject(sender).catch(() => undefined);
  const known = [...own ? [own] : [], ...await Promise.all(stored.filter(project => project !== own?.project).map(async project => ({ project, main: await folderOf(project) })))];
  const named = known.filter(({ project, main }) => (basename(main) === name || basename(project) === name) && !known.some(other => other.project !== project && other.main === project));
  if (named.length === 1) return named[0];
  throw new Error(named.length ? `More than one project is named ${name}. Use the full path: ${named.map(({ main }) => main).join(" or ")}.`
    : `No project named ${name} has had an orchestrator. Use the project's full path.`);
}

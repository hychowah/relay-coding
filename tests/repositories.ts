// Repositories of every shape whose main worktree has to be told, made for one test. The app (src/workspaces/worktrees.ts) and the
// coding mailbox (packages/coding-mailbox/src/roles.ts) each hold that rule, without shared code, so both are tested
// with these same cases. `atlas`, at the end, is no repository but a made-up listing of one, for the app's tests alone.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const git = (folder: string, ...args: string[]) => execFileSync("git", ["-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.com",
  "-c", "protocol.file.allow=always", ...args], { stdio: "pipe", encoding: "utf8" });

/** A repository in `folder` with one commit and a linked worktree at `<folder>-change`. */
export function ordinary(folder: string) {
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  git(folder, "commit", "-q", "--allow-empty", "-m", "Start");
  git(folder, "worktree", "add", "-q", `${folder}-change`);
  return { folder, linked: `${folder}-change` };
}

/** The same with its Git data in `<folder>/.git-local`, which `core.worktree` leads back from, as `worktree` gives it. */
export function separate(folder: string, worktree: string | false = folder) {
  const gitFolder = join(folder, ".git-local");
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  renameSync(join(folder, ".git"), gitFolder);
  writeFileSync(join(folder, ".git"), "gitdir: .git-local\n");
  if (worktree) git(folder, "config", "core.worktree", worktree);
  git(folder, "commit", "-q", "--allow-empty", "-m", "Start");
  git(folder, "worktree", "add", "-q", `${folder}-change`);
  return { folder, linked: `${folder}-change`, gitFolder };
}

/** Asked from the folder `from`, git lists `project` first, which every process computes alike; one works in `folder`. */
export interface Case { name: string; from: string; project: string; folder: string }

/** Every case, in the empty folder `root`, a real path. */
export function repositories(root: string): Case[] {
  const plain = ordinary(join(root, "plain")), inside = separate(join(root, "inside")), relative = separate(join(root, "relative"), "..");
  mkdirSync(join(inside.folder, "docs"));

  const apart = { folder: join(root, "apart"), gitFolder: join(root, "apart-git"), linked: join(root, "apart-change") };
  git(root, "init", "-q", "-b", "main", "--separate-git-dir", apart.gitFolder, apart.folder);
  git(apart.folder, "commit", "-q", "--allow-empty", "-m", "Start");
  git(apart.folder, "worktree", "add", "-q", apart.linked);

  const parent = ordinary(join(root, "parent"));
  git(parent.folder, "submodule", "--quiet", "add", plain.folder, "part");
  const part = join(parent.folder, "part"), partGit = join(parent.folder, ".git", "modules", "part");

  // A bare repository with a worktree beside it, and a `.git` file that leads to it from the folder around both.
  const bare = join(root, "bare", ".bare"), beside = join(root, "bare", "main");
  mkdirSync(dirname(bare));
  git(root, "clone", "-q", "--bare", plain.folder, bare);
  writeFileSync(join(dirname(bare), ".git"), "gitdir: ./.bare\n");
  git(bare, "worktree", "add", "-q", beside, "main");

  // Git data that names a folder whose own `.git` does not lead back: a home folder's settings, and a project moved since.
  const settings = join(root, "home", ".settings"), moved = separate(join(root, "before"));
  git(root, "init", "-q", "--bare", settings);
  git(settings, "config", "core.bare", "false");
  git(settings, "config", "core.worktree", dirname(settings));
  renameSync(moved.folder, join(root, "after"));
  const movedGit = join(root, "after", ".git-local");

  return [
    { name: "an ordinary repository", from: plain.folder, project: plain.folder, folder: plain.folder },
    { name: "an ordinary repository, from a linked worktree", from: plain.linked, project: plain.folder, folder: plain.folder },
    { name: "a separate Git folder", from: inside.folder, project: inside.gitFolder, folder: inside.folder },
    { name: "a separate Git folder, from a folder inside", from: join(inside.folder, "docs"), project: inside.gitFolder, folder: inside.folder },
    { name: "a separate Git folder, from a linked worktree", from: inside.linked, project: inside.gitFolder, folder: inside.folder },
    { name: "a separate Git folder, from itself", from: inside.gitFolder, project: inside.gitFolder, folder: inside.folder },
    { name: "a separate Git folder with a relative core.worktree", from: relative.linked, project: relative.gitFolder, folder: relative.folder },
    { name: "a separate Git folder without core.worktree", from: apart.folder, project: apart.gitFolder, folder: apart.folder },
    { name: "a separate Git folder without core.worktree, from a linked worktree", from: apart.linked, project: apart.gitFolder, folder: apart.gitFolder },
    { name: "a separate Git folder without core.worktree, from itself", from: apart.gitFolder, project: apart.gitFolder, folder: apart.gitFolder },
    { name: "a submodule", from: part, project: partGit, folder: partGit },
    { name: "a submodule, from its Git folder", from: partGit, project: partGit, folder: partGit },
    { name: "a bare repository", from: bare, project: bare, folder: bare },
    { name: "a bare repository, from its worktree", from: beside, project: bare, folder: bare },
    { name: "a bare repository, from a folder whose .git leads to it", from: dirname(bare), project: bare, folder: bare },
    { name: "Git data for a folder that does not lead back", from: settings, project: settings, folder: settings },
    { name: "a moved separate Git folder, from itself", from: movedGit, project: movedGit, folder: movedGit },
  ];
}

export const separateGit = "/srv/atlas/.git-local";
/** Workspaces of one repository whose Git data is at `git`: its working folder's, and a linked worktree's that may not know that folder. */
export const atlas = (git = separateGit, linkedKnows = true) => {
  const own = { target: { id: "atlas", name: "Atlas", directory: "/srv/atlas", agents: [] } as any, trees: [{ folder: "/srv/atlas", gitName: git }, { folder: "/srv/atlas-fix" }] as any };
  const fix = { target: { id: "fix", name: "Atlas fix", directory: "/srv/atlas-fix", agents: [] } as any, trees: [linkedKnows ? own.trees[0] : { folder: git }, { folder: "/srv/atlas-fix" }] as any };
  return { own, fix };
};

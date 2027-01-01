// The rules of what a folder belongs to, over the workspaces' worktrees as listed: which workspace, worktree and branch,
// and which project; and of the projects the app knows: a project's name and working folder, where an orchestrator can start, and which projects a saved hidden choice means.
// Each is a function of what it is given; only `exists`, passed in, asks the disk.
import type { Target } from "../config.ts";
import { deviceOf, LOCAL_DEVICE, placeKey, placeOf } from "../devices.ts";
import { projectIn, sessionFolders, treeOf, type Worktree } from "./worktrees.ts";

/**
 * A workspace with its worktrees, the main one first, all from one listing. `trees` is empty for a folder outside git,
 * for an added folder that is not itself one of its repository's worktrees, whose sessions run in the folder itself, and
 * while git cannot list a target. `sessionFolders`: every folder whose sessions are the workspace's, which can be one
 * more than its worktrees' (`treeOf`). Nothing new starts or opens in that one.
 */
export interface WorkspaceListing { target: Target; trees: Worktree[]; sessionFolders: string[] }

/** Where a session's folder is among listed workspaces. Without git, `worktree` is the folder and `branch` is empty;
    `branch` is empty for a detached worktree too. */
export interface WorkspacePlace { target: Target; worktree: string; branch: string; hasGit: boolean }
/** The first workspace whose sessions run in exactly this folder, and the worktree it belongs to. */
export function placeIn(listed: WorkspaceListing[], folder: string): WorkspacePlace | undefined {
  const space = listed.find(({ sessionFolders }) => sessionFolders.includes(folder)), tree = space && treeOf(space.trees, folder);
  return space && { target: space.target, worktree: tree?.folder ?? folder, branch: tree?.branch ?? "", hasGit: !!tree };
}

// Two rules say which project a session's folder is in: `groupOf` for All projects, and `placesOf` for the graph and
// everything that keeps something by project. They differ, which is known, and joining them would change what the user
// sees, so it is the user's decision (docs/architecture.md, Known debt). For a folder outside its own repository's
// `.claude/worktrees`:
// - a linked worktree is a project of its own in the first, and part of its repository in the second;
// - a folder inside a worktree, the main one included, is a project of its own in the first, and in its worktree's
//   project in the second.
// The first names a project by a folder and the second by `projectIn`, so do not compare their answers.

/** The folder All projects groups a session under: its listed worktree's, else its own, cut before `/.claude/worktrees/`,
    where Claude Code puts a repository's worktrees. */
export const groupOf = (listed: WorkspaceListing[], folder: string) =>
  (placeIn(listed, folder)?.worktree ?? folder).replace(/\/\.claude\/worktrees\/.*$/, "").replace(/\/+$/, "");

/** A project the app knows. `path` is what it is called by wherever something is kept by project (`projectIn`), and
    `folder` its main worktree's folder, which is another one when its Git data is in a folder of its own.
    `canStart`: one of its workspaces `startsOrchestrator`. `targets`: the ids of its workspaces. */
export interface KnownProject { path: string; folder: string; name: string; targets: string[]; canStart?: true }
/** Whether an orchestrator can start in a workspace: a Git repository on this computer, with an agent it allows. */
export const startsOrchestrator = ({ target, trees }: { target: Target; trees: Worktree[] }) => deviceOf(target) === LOCAL_DEVICE && target.agents.length > 0 && trees.length > 0;
/** Where a session's folder is. `listed`: in a worktree or folder some workspace lists, so its project is certain.
    `linked`: a linked worktree that still exists. */
export interface Place { project: string; listed: boolean; linked: boolean; onDevice?: boolean }
/** The projects the app knows, in menu order, and where any folder belongs. */
export interface Places { projects: KnownProject[]; placeOf(folder: string): Place }

/**
 * The places the listed workspaces make, a project being a repository (`projectIn`), or a folder outside git. When
 * several workspaces list one repository, the one that can tell its working folder is right about it.
 * A session in a folder inside a worktree belongs to that worktree. A folder in no workspace is a project of its own,
 * except in a repository's `.claude/worktrees`, where Claude Code puts them. A listing can be older than a removed
 * worktree, so `exists` asks the disk; a device's is taken as last listed.
 */
export function placesOf(listed: { target: Target; trees: Worktree[] }[], exists: (folder: string) => boolean): Places {
  const names = new Map<string, string>(), folders = new Map<string, string>(), trees: { folder: string; root: string; project: string; whole: boolean }[] = [];
  const starts = new Set(listed.filter(startsOrchestrator).map(({ trees }) => projectIn(trees)));
  const spaces = listed.map(({ target, trees }) => {
    const directory = placeKey(deviceOf(target), target.directory);
    return { id: target.id, directory, name: target.name, trees, project: projectIn(trees) ?? directory };
  });
  for (const { directory, trees: [main], project } of spaces) if (!folders.has(project) || main?.gitName) folders.set(project, main?.folder ?? directory);
  for (const { directory, name, trees: own, project } of spaces) {
    const folder = folders.get(project)!;
    if (directory === folder || !names.has(project)) names.set(project, directory === folder ? name : lastName(folder));
    trees.push(...own.length ? own.flatMap((tree, index) => sessionFolders([tree]).map((at) => ({ folder: at, root: index ? tree.folder : folder, project, whole: true })))
      : [{ folder: directory, root: directory, project, whole: false }]);
  }
  const known = new Map<string, Place>();
  const find = (folder: string): Place => {
    const onDevice = placeOf(folder).device !== LOCAL_DEVICE;
    const tree = trees.filter((tree) => folder === tree.folder || (tree.whole && folder.startsWith(`${tree.folder}/`)))
      .sort((a, b) => b.folder.length - a.folder.length)[0];
    const nested = /^(.+?)\/\.claude\/worktrees\/[^/]+/.exec(folder);
    const root = nested && (!tree || tree.folder === nested[1]) ? nested[0] : tree?.root ?? folder;
    const project = tree?.project ?? nested?.[1] ?? folder;
    return { project, listed: !!tree || !!nested, linked: root !== (folders.get(project) ?? project) && (onDevice || exists(root)), ...(onDevice ? { onDevice } : {}) };
  };
  return { projects: [...names].map(([path, name]) => ({ path, folder: folders.get(path)!, name, targets: spaces.filter(({ project }) => project === path).map(({ id }) => id), ...(starts.has(path) ? { canStart: true } : {}) })),
    placeOf(folder) {
      const place = known.get(folder) ?? find(folder);
      known.set(folder, place);
      return place;
    } };
}

/**
 * What the user chose for projects, by project, from the folders it was saved under. A separate Git folder saved from the
 * time when a project went by it says nothing: the user chose for what that name said, and not for the project.
 */
export function chosenIn<T>(saved: Iterable<readonly [string, T]>, { projects }: { projects: Pick<KnownProject, "path" | "folder">[] }): Map<string, T> {
  const byFolder = new Map(projects.map(({ path, folder }) => [folder, path])), separate = new Set(projects.flatMap(({ path, folder }) => path === folder ? [] : [path]));
  return new Map([...saved].filter(([folder]) => !separate.has(folder)).map(([folder, choice]) => [byFolder.get(folder) ?? folder, choice]));
}
/** The projects the user hides, from the folders that were saved. */
export const hiddenIn = (saved: ReadonlySet<string>, places: Parameters<typeof chosenIn>[1]): ReadonlySet<string> => new Set(chosenIn([...saved].map((folder) => [folder, true] as const), places).keys());

/** A project's name: a workspace's, or else its folder's. */
export const namesOf = ({ projects }: Places) => {
  const menu = new Map(projects.map(({ path, name }) => [path, name]));
  return (project: string) => menu.get(project) ?? lastName(project);
};
/** What a project's orchestrator is called, by the project's name. */
export const orchestratorOf = (name: string) => `${name} orchestrator`;
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? path;

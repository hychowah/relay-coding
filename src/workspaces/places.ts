// The rules of which project a folder belongs to, over the workspaces' worktrees as listed: the projects the app knows, a
// project's name and working folder, where an orchestrator can start, and which projects a saved hidden choice means.
// Each is a function of what it is given; only `exists`, passed in, asks the disk.
import type { Target } from "../config.ts";
import { deviceOf, LOCAL_DEVICE, placeKey, placeOf } from "../devices.ts";
import { projectIn, sessionFolders, type Worktree } from "./worktrees.ts";

/** A project the app knows. `path` is what it is called by wherever something is kept by project (`projectIn`), and
    `folder` its main worktree's folder, which is another one when its Git data is in a folder of its own.
    `canStart`: one of its workspaces `startsOrchestrator`. */
export interface KnownProject { path: string; folder: string; name: string; canStart?: true }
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
    return { directory, name: target.name, trees, project: projectIn(trees) ?? directory };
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
  return { projects: [...names].map(([path, name]) => ({ path, folder: folders.get(path)!, name, ...(starts.has(path) ? { canStart: true } : {}) })),
    placeOf(folder) {
      const place = known.get(folder) ?? find(folder);
      known.set(folder, place);
      return place;
    } };
}

/**
 * The projects the user hides, from the folders that were saved. A separate Git folder saved from the time when a
 * project went by it hides nothing: the user hid what that name said, and not the project.
 */
export function hiddenIn(saved: ReadonlySet<string>, { projects }: Places): ReadonlySet<string> {
  const byFolder = new Map(projects.map(({ path, folder }) => [folder, path])), separate = new Set(projects.flatMap(({ path, folder }) => path === folder ? [] : [path]));
  return new Set([...saved].filter((folder) => !separate.has(folder)).map((folder) => byFolder.get(folder) ?? folder));
}

/** A project's name: a workspace's, or else its folder's. */
export const namesOf = ({ projects }: Places) => {
  const menu = new Map(projects.map(({ path, name }) => [path, name]));
  return (project: string) => menu.get(project) ?? lastName(project);
};
const lastName = (path: string) => path.split("/").filter(Boolean).at(-1)?.slice(0, 200) ?? path;

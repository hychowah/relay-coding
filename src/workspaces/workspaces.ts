// The workspaces of this app: which exist and which the menu shows, their worktrees, and what a session's folder and a
// project mean among them. What a listing says of a folder or a project is decided in places.ts, and git is read in
// worktrees.ts, on the machine a workspace's folders are on (workspace-host.ts). A method's name says what it reads:
// `listNow` and `openable` ask git now, `relistFor` lists this computer's workspaces again when it has to, and `gitSetup`
// probes one folder here. The other reads use the last listing, which never connects to a device.
import { existsSync } from "node:fs";
import type { Target } from "../config.ts";
import { LOCAL_DEVICE, placeOf } from "../devices.ts";
import type { WorkspaceHost } from "../workspace-host.ts";
import { placeIn, placesOf, startsOrchestrator, type Places, type WorkspaceListing } from "./places.ts";
import { projectIn, relistFor, sessionFolders, treeOf, type Worktree } from "./worktrees.ts";

export interface Workspaces {
  /** The configured targets, then the folders the user added, hidden ones included. */
  all(): Target[];
  /** Those the menu shows, in its order. */
  visible(): Target[];
  /** One the menu shows. Not for a draft or a Relay operation, which use only the targets file. */
  find(id: string): Target | undefined;
  /** Whether the user added it on the screen; else it is in the targets file. */
  isAdded(target: Target): boolean;
  /** The workspace as git lists it now. Throws a phrase safe to show, or `DeviceUnavailable`; an added folder that git
      cannot list has no worktrees instead. `quiet`: without connecting to a device (`WorkspaceHost.worktrees`). */
  listNow(target: Target, quiet?: boolean): Promise<WorkspaceListing>;
  /** `folder` when something may start or open in it, by a fresh listing: one of the workspace's worktrees, or an added
      folder itself while it has none (`git: false`). Throws as `listNow` does, whatever `folder` is. */
  openable(target: Target, folder: unknown): Promise<{ folder: string; git: boolean } | undefined>;
  /** The workspaces the menu shows, as last listed, in its order. It never connects to a device, and runs git here only
      for a workspace that was not listed yet. */
  listed(): Promise<WorkspaceListing[]>;
  /** Lists this computer's workspaces again when one of the sessions' `folders` is new to them; hidden ones too, whose
      new worktrees still need their permission mode on a later send. */
  relistFor(folders: string[]): Promise<void>;
  /** The permission mode of the workspace `folder` belongs to, as last listed. A hidden workspace still decides it. */
  permissionModeFor(folder: string): Promise<string | undefined>;
  /** The projects of the workspaces the menu shows, and where any folder belongs, as last listed. */
  places(): Promise<Places>;
  /** Where the user can initialize Git for this project. Only the workspace folder itself qualifies. */
  gitSetup(project: string): Promise<{ id: string; folder: string } | undefined>;
  /**
   * The workspace of the menu that a project's orchestrator starts in, as last listed: the one on the project's working
   * folder, else the first whose own listing has that folder as its main worktree. So one that cannot tell the working
   * folder is passed over while another can; when none can, the Git folder stands for it.
   */
  orchestratorSpace(project: string): Promise<WorkspaceListing | undefined>;
}

/** `targets` are the targets file's; `folders` are the user's added folders and which workspaces they hid. */
export function createWorkspaces({ targets, folders, hostOf }: { targets: Target[]; folders: { list(): Target[]; visible(id: string): boolean };
  hostOf: (target: Target) => Pick<WorkspaceHost, "worktrees" | "known" | "gitSetup"> }): Workspaces {
  const all = () => [...targets, ...folders.list()];
  const visible = () => all().filter((target) => folders.visible(target.id));
  // By the targets, because `folders.list()` makes new objects each time.
  const isAdded = (target: Target) => !targets.includes(target);
  function listing(target: Target, found: Worktree[]): WorkspaceListing {
    const added = isAdded(target), trees = !added || treeOf(found, target.directory) ? found : [];
    return { target, trees, sessionFolders: added && !trees.length ? [target.directory] : sessionFolders(trees) };
  }
  const lastListed = (spaces: Target[]) => Promise.all(spaces.map(async (target) => listing(target, await hostOf(target).known(target))));
  const listed = () => lastListed(visible());
  async function listNow(target: Target, quiet = false) {
    const found = hostOf(target).worktrees(target, quiet);
    return listing(target, await (isAdded(target) ? found.catch(() => []) : found));
  }
  return {
    all, visible, isAdded, listNow, listed,
    find: (id) => visible().find((target) => target.id === id),
    async openable(target, folder) {
      const { trees } = await listNow(target), git = trees.length > 0;
      const open = git ? trees.some((tree) => tree.folder === folder) : isAdded(target) && folder === target.directory;
      return open ? { folder: folder as string, git } : undefined;
    },
    relistFor: (folders) => relistFor(all().filter((target) => !target.device), folders.filter((folder) => placeOf(folder).device === LOCAL_DEVICE)),
    permissionModeFor: async (folder) => placeIn(await lastListed(all()), folder)?.target.permissionMode,
    places: async () => placesOf(await listed(), existsSync),
    async gitSetup(project) {
      const target = visible().find((target) => !target.device && target.directory === project);
      if (target && await hostOf(target).gitSetup?.available(project)) return { id: target.id, folder: project };
    },
    async orchestratorSpace(project) {
      const spaces = (await listed()).filter((space) => startsOrchestrator(space) && projectIn(space.trees) === project), folder = placesOf(spaces, existsSync).projects[0]?.folder;
      return spaces.find(({ target }) => target.directory === folder) ?? spaces.find(({ trees }) => trees[0]!.folder === folder);
    },
  };
}

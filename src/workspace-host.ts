// The machine a workspace's folders are on: this computer (`localHost`), or another device (remote/remote-workspace.ts).
// Each answers the same reads by the same rules, on its own file system and with its own git: worktrees, changes and
// diffs through workspaces/worktrees.ts, and the code browser through code-browser.ts. A route picks a workspace's host once and
// asks it. Folders are place keys (devices.ts), and a host is given only its own. A device that cannot be reached
// throws its own reason (`DeviceUnavailable`); no host stands in for another.
import { PRIVATE_PREFIX } from "./config.ts";
import { realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import * as codeBrowser from "./code-browser.ts";
import { saveLocalVersion } from "./design-versions.ts";
import type { Target } from "./config.ts";
import type { Diff } from "./diff.ts";
import { viewerFile } from "./viewer-file.ts";
import { changes, fileDiff, knownWorktrees, lastChange, localGitSetup, worktrees, type Change, type Worktree } from "./workspaces/worktrees.ts";

export interface WorkspaceHost {
  /** The device's id; none for this computer. */
  readonly device?: string;
  /** Whether the user's terminal opens in its folders: a shell on this computer. */
  readonly terminal: boolean;
  /** Only a host with exclusive, no-follow creation of a new snapshot can save. */
  readonly saveVersion?: typeof saveLocalVersion;
  /** Offer Git setup for a local folder outside Git. Initialization checks again and refreshes the worktree listing. */
  readonly gitSetup?: typeof localGitSetup;
  /**
   * The worktrees git lists now in the target's folder, main first; throws a phrase safe to show. With `quiet`, a
   * device answers what it last listed instead of connecting, else the target's folder as its main worktree.
   */
  worktrees(target: Target, quiet?: boolean): Promise<Worktree[]>;
  /** The worktrees as last listed, for the sidebar: this computer lists once when it has not, a device never connects. */
  known(target: Target): Promise<Worktree[]>;
  changes(folder: string): Promise<Change[]>;
  /** One changed file's diff; undefined for a file the code browser never shows. */
  fileDiff(folder: string, change: Change): Promise<Diff | undefined>;
  /** When the worktree's last commit was made, in ms; 0 when git cannot tell. */
  lastChange(folder: string): Promise<number>;
  /** Whether `folder` is still itself: a folder, its own canonical path, not a symbolic link. */
  isRoot(folder: string): Promise<boolean>;
  directory(root: string, path: string, revisionFor?: (name: string) => boolean): ReturnType<typeof codeBrowser.directory>;
  fileRevision(root: string, path: string): Promise<string | undefined>;
  /** A checked working HTML preview gets a larger read only on this computer. */
  fileText(root: string, path: string, purpose?: "preview"): ReturnType<typeof codeBrowser.fileText>;
  /** One file for the screen's viewer (viewer-file.ts). Only this computer has it: a device's worker cannot answer files as
      large as the viewer's. */
  readonly viewerFile?: (root: string, path: string) => ReturnType<typeof viewerFile>;
  search(root: string, query: string, mode: "names" | "text", git: boolean): ReturnType<typeof codeBrowser.search>;
}

/** This computer. `protectedPaths` are the files the code browser and diffs never show (Claude Code's daemon key, the password and output of this app's OpenCode server). */
export function localHost(protectedPaths: () => string[]): WorkspaceHost {
  return {
    terminal: true,
    saveVersion: process.platform === "linux" ? saveLocalVersion : undefined,
    gitSetup: process.platform === "linux" ? localGitSetup : undefined,
    worktrees: (target) => worktrees(target),
    known: (target) => knownWorktrees(target),
    changes: (folder) => changes(folder),
    async fileDiff(folder, change) {
      const path = join(folder, change.file);
      const scope = await codeBrowser.protection(protectedPaths());
      if (codeBrowser.isProtected(scope, path, await stat(path).catch(() => null))) return;
      const diff = await fileDiff(folder, change);
      // A copy of this app's own secret, in the file now or in Git's history, as `localFiles` refuses it.
      return diff.hunks.some(({ lines }) => lines.some(({ text }) => text.startsWith(PRIVATE_PREFIX))) ? undefined : diff;
    },
    lastChange: (folder) => lastChange(folder),
    isRoot: async (folder) => await realpath(folder) === folder,
    directory: (root, path, revisionFor) => codeBrowser.directory(codeBrowser.localFiles(protectedPaths), root, path, revisionFor),
    fileRevision: (root, path) => codeBrowser.fileRevision(codeBrowser.localFiles(protectedPaths), root, path),
    fileText: (root, path, purpose) => codeBrowser.fileText(codeBrowser.localFiles(protectedPaths), root, path, purpose),
    viewerFile: (root, path) => viewerFile(codeBrowser.localFiles(protectedPaths), root, path),
    search: (root, query, mode, git) => codeBrowser.search(codeBrowser.localFiles(protectedPaths), root, query, mode, git),
  };
}

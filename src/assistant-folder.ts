// The page assistant's folder: an empty one of this app's own in its data folder. A conversation in it is the
// assistant's, whoever asks, also one whose start this app never heard the end of. Each agent keeps every conversation
// there without tools (claude-sealed.ts, codex-sealed.ts), and nothing counts one among the user's sessions.
import { lstatSync, mkdirSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

export const ASSISTANT = "Assistant"; // the name its sessions show under

/** Its path, as both agents record it: without links. The folder itself may not exist yet. */
export function assistantFolder(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return join(realpathSync(dataDir), "assistant");
}

/** Makes the folder for a new session, or throws a phrase when what is there is not an empty folder of the user's. */
export function readyAssistantFolder(folder: string) {
  try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw new Error("The assistant's folder could not be made"); }
  const info = lstatSync(folder);
  if (!info.isDirectory() || info.uid !== process.getuid?.()) throw new Error("The assistant's folder is not a folder of this user's");
  // A project's settings or instructions there would reach the session.
  if (readdirSync(folder).length) throw new Error("The assistant's folder in this app's data folder is not empty. Empty it, then try again");
}

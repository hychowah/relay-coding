// This app once had a page assistant. Its sessions, without tools, each ran in this one folder in the data folder. Their
// transcripts are still with Claude Code and Codex, whose modules treat one as no conversation of this app, as they do a
// subagent's: it is in no list, and nothing is sent to it.
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

/** Its path, as both agents record it: without links. The folder itself may not exist. */
export function assistantFolder(dataDir: string): string {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  return join(realpathSync(dataDir), "assistant");
}

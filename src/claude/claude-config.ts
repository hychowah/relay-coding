import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** A path in Claude Code's config folder: CLAUDE_CONFIG_DIR, else ~/.claude, resolved. The variable is read at each call. */
export const claudeConfig = (...parts: string[]) => join(resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude")), ...parts);

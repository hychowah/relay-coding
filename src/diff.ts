import { parsePatch, structuredPatch, type StructuredPatchHunk } from "diff";

/** One file's changes, as the page's single diff renderer draws them. */
export interface Diff {
  file: string;
  added: number;
  removed: number;
  hunks: { lines: { kind: "add" | "remove" | "context"; text: string; oldLine?: number; newLine?: number }[] }[];
}

// Above this many lines on either side, or when the diff takes longer than this many milliseconds, only the
// line counts of the two sides are kept: a whole-file write would otherwise fill the snapshot and memory.
// workspaces/worktrees.ts applies the same line limit to a git patch.
export const MAX_LINES = 2_000;
const MAX_MS = 50;

/** A line diff of two texts. Line numbers are left out: the texts are usually snippets of a file. */
export function fromStrings(file: string, before: string, after: string): Diff {
  const lines = (text: string) => text ? text.split("\n").length : 0;
  const patch = lines(before) > MAX_LINES || lines(after) > MAX_LINES ? undefined
    : structuredPatch(file, file, before, after, "", "", { context: 3, timeout: MAX_MS });
  return patch ? toDiff(file, patch.hunks, false) : { file, added: lines(after), removed: lines(before), hunks: [] };
}

/** The files of a unified diff (Codex's patches; `git diff` in step 2), with their line numbers. */
export function fromPatch(text: string): Diff[] {
  return parsePatch(text).map((patch) => toDiff((patch.newFileName ?? patch.oldFileName ?? "").replace(/^[ab]\//, ""), patch.hunks, true));
}

function toDiff(file: string, hunks: StructuredPatchHunk[], numbered: boolean): Diff {
  let added = 0, removed = 0;
  return { file, hunks: hunks.map((hunk) => {
    let oldLine = hunk.oldStart, newLine = hunk.newStart;
    const lines: Diff["hunks"][number]["lines"] = [];
    for (const line of hunk.lines) {
      const text = line.slice(1);
      const old = numbered ? { oldLine: oldLine } : {}, now = numbered ? { newLine: newLine } : {};
      if (line[0] === "+") { added++; newLine++; lines.push({ kind: "add", text, ...now }); }
      else if (line[0] === "-") { removed++; oldLine++; lines.push({ kind: "remove", text, ...old }); }
      else if (line[0] === " ") { oldLine++; newLine++; lines.push({ kind: "context", text, ...old, ...now }); }
      // "\ No newline at end of file" is not a line.
    }
    return { lines };
  }), added, removed };
}

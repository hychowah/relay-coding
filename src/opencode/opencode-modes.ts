// The permission modes this app offers for OpenCode, as data: the agent each one sends, whether it skips approvals, and
// the rules a session gets. It knows no server and no process.
//
// Read from OpenCode's source at 1.18.32: a tool's rules are its agent's, then the session's, and the last one that
// matches wins (permission/index.ts, session/tools.ts). So a session rule beats every rule of the user's, a "deny"
// included, and plain "ask" rules on the session would open what the user closed. Ask first is made from the user's own
// rules, as OpenCode resolved them, instead.
import type { Rule } from "./opencode-server.ts";

/** Each mode is one of OpenCode's own agents; Ask first adds rules to the session. OpenCode's own rules and Plan both run commands without asking. */
export const MODES = {
  "own-rules": { label: "OpenCode's own rules", agent: "build", skipsPermissions: true, note: "OpenCode asks only where your OpenCode settings say so, as in its terminal." },
  plan: { label: "Plan", agent: "plan", skipsPermissions: true, note: "OpenCode plans with its file editing off. It can still run commands without asking." },
  "ask-first": { label: "Ask first", agent: "build", skipsPermissions: false, note: "OpenCode asks before it changes a file or runs a command, and what your OpenCode settings deny stays denied. "
    + "Subagents and tools of plugins are off. Two gaps stay. A shell line without a command, such as “> file”, runs without asking and can empty a file. "
    + "And a command you approve can reach the password of this app’s OpenCode server, so it could answer later approvals itself." },
} as const satisfies Record<string, { label: string; agent: string; skipsPermissions: boolean; note: string }>;
export type OpencodeMode = keyof typeof MODES;
export const isMode = (mode: unknown): mode is OpencodeMode => typeof mode === "string" && Object.hasOwn(MODES, mode);
/** As a form offers them. `note`: what the user must know of the mode before they start in it. */
export const MODE_CHOICES = Object.entries(MODES).map(([id, { label, note }]) => ({ id, label, note }));

/** What an Ask first session carries in OpenCode's own data, so its mode needs no record here. */
export const ASK_FIRST_METADATA = { codingSessionsMode: "ask-first" } as const;
/** The mode of a session, from its metadata and the agent its last message used. */
export const modeOf = ({ metadata, agent }: { metadata?: Record<string, unknown> | null; agent?: string | null }): OpencodeMode =>
  metadata?.codingSessionsMode === ASK_FIRST_METADATA.codingSessionsMode ? "ask-first" : agent === MODES.plan.agent ? "plan" : "own-rules";

/** The permissions that stay without a question where the user allows them: they read, search, keep a to-do list, load a
    skill or ask the user. `external_directory` only opens a folder; what is done there asks for itself. */
const QUIET = ["read", "glob", "grep", "list", "todowrite", "question", "skill", "external_directory"];
/** The tools of OpenCode's own that ask by themselves before they act. */
const BUILT_IN = new Set(["invalid", "question", "bash", "read", "glob", "grep", "edit", "write", "task", "webfetch", "todowrite", "websearch", "skill", "apply_patch", "lsp", "plan_exit"]);
/** OpenCode turns these off by the name `edit`. */
const EDITS = new Set(["edit", "write", "apply_patch"]);

/** OpenCode's own match of a name or pattern against a rule's (core/src/util/wildcard.ts): `*` is anything, `?` one
    character, and ` *` at the end also matches nothing. */
export function matches(input: string, pattern: string): boolean {
  let escaped = pattern.replaceAll("\\", "/").replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  if (escaped.endsWith(" .*")) escaped = escaped.slice(0, -3) + "( .*)?";
  return new RegExp(`^${escaped}$`, "s").test(input.replaceAll("\\", "/"));
}

/**
 * The session rules of Ask first, from the rules OpenCode resolved for the user's `build` agent and its list of tool ids.
 *
 * The invariant: for every permission and pattern, what the user denies stays denied, and nothing becomes looser than the
 * user's own rules. It holds because the user's list is copied whole, in its order: a deny or an ask stays as it is, and
 * an allow becomes an ask, but for the quiet permissions it covered. Then come only denies:
 * - tools that are not OpenCode's own (a plugin's or the user's), because they may act without asking. One that took the name
 *   of a built-in tool is listed twice, and closes that name. MCP tools are not in the list, and OpenCode asks for each;
 * - subagents, because OpenCode does not give a subagent its parent's "ask" rules.
 */
export function askFirstRules(build: Rule[], tools: string[]): Rule[] {
  const deny = (permission: string): Rule => ({ permission, pattern: "*", action: "deny" });
  const foreign = new Set(tools.filter((tool, index) => !BUILT_IN.has(tool) || tools.indexOf(tool) !== index).map((tool) => EDITS.has(tool) ? "edit" : tool));
  return [
    { permission: "*", pattern: "*", action: "ask" },
    ...build.flatMap((rule): Rule[] => rule.action !== "allow" ? [rule] : [{ ...rule, action: "ask" },
      ...QUIET.filter((name) => matches(name, rule.permission)).map((permission): Rule => ({ permission, pattern: rule.pattern, action: "allow" }))]),
    ...[...foreign].map(deny), deny("task"),
  ];
}

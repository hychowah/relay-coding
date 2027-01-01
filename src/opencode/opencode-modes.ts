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
    + "Subagents and tools of plugins are off, except the coding mailbox’s, which run without asking; only starting a worker asks. Two gaps stay. A shell line without a command, such as “> file”, runs without asking and can empty a file. "
    + "And a command you approve can reach the password of this app’s OpenCode server, so it could answer later approvals itself." },
} as const satisfies Record<string, { label: string; agent: string; skipsPermissions: boolean; note: string }>;
export type OpencodeMode = keyof typeof MODES;
export const isMode = (mode: unknown): mode is OpencodeMode => typeof mode === "string" && Object.hasOwn(MODES, mode);
/** As a form offers them. `note`: what the user must know of the mode before they start in it. */
export const MODE_CHOICES = Object.entries(MODES).map(([id, { label, note }]) => ({ id, label, note }));

/** What an Ask first session carries in OpenCode's own data, with its rules, so its mode needs no record here. */
export const ASK_FIRST_METADATA = { codingSessionsMode: "ask-first" } as const;
/** What a session that left Ask first keeps as its last rule: a deny for a tool nobody has. OpenCode's rules only grow, but
    for a message's deprecated `tools` field, which replaces them all when it is not empty. A copy of the user's rules at
    the end instead would keep subagents and plugin tools closed, because a subagent inherits every deny in the list. */
const LEFT = "coding-sessions-own-rules";
const ASK_ALL: Rule = { permission: "*", pattern: "*", action: "ask" }; // how the rules of Ask first begin
const isAskAll = (rule: unknown) => { const { permission, pattern, action } = (rule ?? {}) as Partial<Rule>; return permission === ASK_ALL.permission && pattern === ASK_ALL.pattern && action === ASK_ALL.action; };

/** The mode of a session, from its metadata, its rules and the agent its last message used. It says Ask first only while
    those rules stand: a fork in the terminal copies the metadata without them. */
export function modeOf({ metadata, agent, rules = [] }: { metadata?: Record<string, unknown> | null; agent?: string | null; rules?: unknown[] }): OpencodeMode {
  const left = rules.findLastIndex((rule) => (rule as Partial<Rule> | null)?.permission === LEFT);
  if (metadata?.codingSessionsMode === ASK_FIRST_METADATA.codingSessionsMode && rules.slice(left + 1).some(isAskAll)) return "ask-first";
  return agent === MODES.plan.agent ? "plan" : "own-rules";
}

/** Whether a session that is not in Ask first can enter it: with an ask-all of its own, its rules could not be told from
    this app's afterwards, and what it denies would be lost. */
export const canAskFirst = (rules: unknown[]) => !rules.some(isAskAll);
/** The rules a session had of its own before Ask first, as those `opencode run` gives it. */
export const ownRules = (rules: unknown[]): Rule[] => {
  const first = rules.findIndex(isAskAll);
  return (first < 0 ? rules : rules.slice(0, first)).filter((rule): rule is Rule => !!rule && (rule as Rule).permission !== LEFT);
};
/** The `tools` of the message that leaves Ask first: the session's own rules again, then the mark. Nothing when `tools`
    cannot say one of them: it knows only whole tools, on or off. */
export function leaving(rules: unknown[]): Record<string, boolean> | undefined {
  const own = ownRules(rules);
  if (own.some(({ pattern, action }) => pattern !== "*" || action === "ask") || new Set(own.map(({ permission }) => permission)).size !== own.length) return undefined;
  return Object.fromEntries([...own.map(({ permission, action }) => [permission, action === "allow"]), [LEFT, false]]);
}

/** The permissions that stay without a question where the user allows them: they read, search, keep a to-do list, load a
    skill or ask the user. `external_directory` only opens a folder; what is done there asks for itself. */
const QUIET = ["read", "glob", "grep", "list", "todowrite", "question", "skill", "external_directory"];
/** The tools of OpenCode's own that ask by themselves before they act. */
const BUILT_IN = new Set(["invalid", "question", "bash", "read", "glob", "grep", "edit", "write", "task", "webfetch", "todowrite", "websearch", "skill", "apply_patch", "lsp", "plan_exit"]);
/** The coding mailbox's tools, as its plugin names them in OpenCode. The user let them run without a question here. They stay
    off where another plugin took their name too, as does the one that starts a worker, which asks. Only the
    name says that a tool is the mailbox's: one of a plugin or MCP server that has such a name alone runs without a question too. */
export const MAILBOX_TOOLS = ["send_to_session", "read_open_messages", "close_message", "post_status", "ask_user", "show_file", "remove_file", "close_question", "claim_orchestrator", "release_orchestrator", "post_message", "read_inbox"]
  .map((name) => `coding-mailbox_${name}`);
/** Without it a session cannot take the orchestrator role. */
export const CLAIM_ROLE = "coding-mailbox_claim_orchestrator";
/** The user wants a question for this one. */
export const START_WORKER = "coding-mailbox_start_session";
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
 * The session rules of Ask first, from the rules OpenCode resolved for the user's `build` agent, then the session's own, and
 * its list of tool ids.
 *
 * The invariant: for every permission and pattern, what the user denies stays denied, and nothing becomes looser than the
 * user's own rules. It holds because the user's list is copied whole, in its order: a deny or an ask stays as it is, and
 * an allow becomes an ask, but for the quiet permissions and the coding mailbox's tools it covered. Then come only denies:
 * - tools that are neither OpenCode's own nor the coding mailbox's (a plugin's or the user's), because they may act without asking. One that took the name
 *   of a built-in tool is listed twice, and closes that name. MCP tools are not in the list, and OpenCode asks for each;
 * - subagents, because OpenCode does not give a subagent its parent's "ask" rules.
 */
export function askFirstRules(build: Rule[], tools: string[]): Rule[] {
  const deny = (permission: string): Rule => ({ permission, pattern: "*", action: "deny" });
  const quiet = [...QUIET, ...MAILBOX_TOOLS.filter((name) => tools.filter((tool) => tool === name).length === 1)];
  const foreign = new Set(tools.filter((tool, index) => !(BUILT_IN.has(tool) || MAILBOX_TOOLS.includes(tool) || tool === START_WORKER) || tools.indexOf(tool) !== index).map((tool) => EDITS.has(tool) ? "edit" : tool));
  return [
    ASK_ALL,
    ...build.flatMap((rule): Rule[] => rule.action !== "allow" ? [rule] : [{ ...rule, action: "ask" },
      ...quiet.filter((name) => matches(name, rule.permission)).map((permission): Rule => ({ permission, pattern: rule.pattern, action: "allow" }))]),
    ...[...foreign].map(deny), deny("task"),
  ];
}

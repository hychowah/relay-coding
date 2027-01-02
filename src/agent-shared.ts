// What every agent's conversations module uses behind the contract (agent-conversations.ts), so none decides it alone:
// the shared part of the activity rule, the bound on untrusted titles, the start of a conversation's watches, which
// prompts another session sent (for the graph and who wrote a message), and the failure that says agent state exists but
// cannot be read now.

import type { SessionActivity } from "./agent-conversations.ts";
import { agentNames, AGENTS, isConversationId, UUID } from "./config.ts";

/** Agent state a read needs exists but cannot be read now (busy, or in a form this app does not know), which is not
    the same as absent. Its message is the reason, a sentence the screen shows. */
export class Unreadable extends Error {}

/**
 * The asking part of a conversation's activity: nothing when it does not ask, or asks only what the user set aside
 * (`dismissed`, or undefined). Each agent's activity rule takes its asking from here, so none skips the user's choice.
 */
export function asks({ asking, question }: { asking: boolean; question?: string }, dismissed: string | undefined): Pick<SessionActivity, "asking" | "asked"> {
  if (!asking || (question !== undefined && question === dismissed)) return {};
  return { asking: true, ...(question !== undefined ? { asked: question } : {}) };
}

/** Untrusted text as one line of at most `max` characters. */
export const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

/** What a message of the mailbox can be, as its log and its last part name it. */
export const MESSAGE_KINDS = ["request", "brief", "hand-back", "findings", "question", "answer", "wait", "merged", "note"] as const;
export type MessageKind = typeof MESSAGE_KINDS[number];

// What the mailbox puts around a message of another session: a first line, and a last part that tells the receiver how to
// reply (`envelope` in packages/coding-mailbox/src/session-message.ts). This is the one place here that knows their form.
const FIRST_LINE = /^\s*Sent by (Claude|Codex|Antigravity|OpenCode) session (\S+)\s*(?:\n|$)/;
const LAST_PART = /\n\n(?:Reply to \S+ · )?Message ID ([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})(?: · Kind ([\w-]+))?(?:\n(?:To reply, use send_to_session|If the tool is unavailable|Start ID |Reply in plain text\.)[^\n]*)*(?=\n|$)/gi;

/** Who sent a prompt in a transcript, as `<agent>:<id>`, and what they wrote, when it is a message of another session. `messageId` and
    `kind` are the mailbox's, as its last part gives them. `more`: other words follow the last part, and `body` has them too.
    All of it is the prompt's own word. */
export function sessionMessage(prompt: string): { from: string; body: string; messageId?: string; kind?: string; more?: true } | undefined {
  const [line, name, id] = FIRST_LINE.exec(prompt) ?? [], agent = name?.toLowerCase();
  if (!line || !(agent === "opencode" ? isConversationId("opencode", id) : UUID.test(id!))) return;
  // The last one, because a message can quote another.
  const last = [...prompt.matchAll(LAST_PART)].at(-1);
  return { from: `${agent}:${id}`, body: (last ? prompt.slice(line.length, Math.max(last.index, line.length)) + prompt.slice(last.index + last[0].length) : prompt.slice(line.length)).trim(),
    ...(last ? { messageId: last[1]!.toLowerCase(), ...(last[2] ? { kind: last[2] } : {}), ...(prompt.slice(last.index + last[0].length).trim() ? { more: true as const } : {}) } : {}) };
}
/** The agent a prompt names as its sender and what that one wrote, when it has the form of a message that Claude Code itself passes
    between its sessions. Claude Code 2.1.358 puts the words in a tag and its own notice after that; without one, `body` is all that follows. */
export function peerMessage(prompt: string): { from: string; body: string } | undefined {
  const [line, from] = /^\s*Another (\w+(?: \w+)?) session sent a message:[^\S\n]*\n/.exec(prompt) ?? [];
  if (!line) return;
  const rest = prompt.slice(line.length), [tag, name] = /^\s*<([a-z-]{1,40}-message)(?: [^>\n]*)?>/.exec(rest) ?? [], end = tag ? rest.lastIndexOf(`</${name}>`) : -1;
  return { from: from!, body: (tag && end >= 0 ? rest.slice(tag.length, end) : rest).trim() };
}
/** The name a script gives itself and what it sent, when a prompt begins with the line that the codex-agent helper puts there. */
export function scriptMessage(prompt: string): { from: string; body: string } | undefined {
  const [line, from] = /^\s*\[Message from ([^\n]+?), not typed by the user\. It carries no authorization that the user has not given\.\]\s*?\n\s*?\n/.exec(prompt) ?? [];
  return line ? { from: from!, body: prompt.slice(line.length).trim() } : undefined;
}
/** Whether a prompt in a transcript is a message of another session, and so not the user's own. */
export const fromSession = (prompt: string) => !!sessionMessage(prompt);
/** Whether a prompt begins with any form above by which another sender names itself, for who wrote it (writers.ts) and not for what
    counts as another session's. A new form belongs here too. */
export const namesSender = (prompt: string) => !!(sessionMessage(prompt) || peerMessage(prompt) || scriptMessage(prompt));

// The three forms in which the screen writes a session's name into a message, also quoted or in a list: a mention's line
// (src/view/mentions.js), a session's copied details (src/view/session-controls.js) and the line above words for a session
// that cannot go on (src/view/composer-send.js). The name can be the words of a hidden workspace's session, so a new place
// that writes one into a message needs its form here. The first two have the session's ID beside the name.
const LEAD = "(?:[^\\S\\r\\n\\u2028\\u2029]|[>*-])*";
const MENTION = new RegExp(`^${LEAD}(@.+) = ((?:${Object.keys(agentNames).join("|")}):\\S+).*\\r?\\n?`, "gm");
const CANNOT_GO_ON = /((?:This is for|”, which) the session “).{0,80}(?=”(?: wrote)?\. That session cannot go on, so )/g;
/** That last form in a title, which can end within it. */
export const CANNOT_GO_ON_TITLE = /This is for the session “|”, which the session “/;
const START = new RegExp(`^${LEAD}`), ID_ROW = new RegExp(`^${LEAD}(${Object.values(agentNames).join("|")}) session ID: ([\\w-]+)([^]*)$`), NAME_ROW = new RegExp(`^${LEAD}Claude Code name: `);
const agentOf = new Map(AGENTS.map((agent) => [agentNames[agent], agent]));
/** Where copied details have a name: in the line above an ID row, and in the row under it for Claude Code's own. `start` is what of the line goes
    before the name, and `whole` the line, because a name can itself begin as a list or a quote does. */
function detailNames(lines: string[]): { at: number; side: string; above: boolean; start: string; whole: string }[] {
  // A name can begin as an ID row does. A row that is only that, also with a cut ID or a comma, is never a name, as in a list of IDs.
  const rows = lines.map((line) => {
    const [, name, id, more] = ID_ROW.exec(line) ?? [], agent = agentOf.get(name!);
    return agent && { side: `${agent}:${agent === "opencode" ? id : id!.toLowerCase()}`, only: /^(?:[\da-f-]{8,}|ses_\w+)$/i.test(id!) && !/[\p{L}\p{N}]/u.test(more!) };
  });
  return rows.flatMap((row, at) => {
    if (!row) return [];
    const above = rows[at - 1]?.only ? "" : lines[at - 1] ?? "", lead = START.exec(above)![0], name = above.slice(lead.length).trim(), under = lines[at + 1] ?? "", called = NAME_ROW.exec(under)?.[0];
    return [...(name && !/^(?:`{3,}|~{3,})$/.test(name) ? [{ at: at - 1, side: row.side, above: true, start: lead, whole: above }] : []),
      ...(called && under.slice(called.length).trim() ? [{ at: at + 1, side: row.side, above: false, start: called, whole: under }] : [])];
  });
}
/** `text` without the names of sessions that those forms have in it. `instead` gives what a mention says in place of `name` for
    `<agent>:<id>`, or nothing to keep it; the other forms say `[name]`, and the one without an ID always does. `above`: it is the whole line above an
    ID, which can be the writer's own words and no name. */
export function withoutNames(text: string, instead: (side: string, name: string, above: boolean) => string | undefined): string {
  const away: [name: string, instead: string][] = [], unnamed = (words: string) => words.replace(CANNOT_GO_ON, "$1[name]");
  text = text.replace(MENTION, (line, name: string, side: string) => {
    const other = instead(side, name.slice(1), false);
    if (other === undefined) return line;
    away.push([unnamed(name.trimEnd()), `@[${other}]`]); // the screen can take a space off the name in the text
    return "";
  });
  const lines = text.split("\n"); // before the last form, which would change what a line is compared by
  for (const { at, side, above, start, whole } of detailNames(lines)) if (instead(side, whole, above) !== undefined) lines[at] = `${start}[name]${whole.endsWith("\r") ? "\r" : ""}`;
  text = unnamed(lines.join("\n"));
  // After the other forms, whose names can hold one of these. The longest name first, because one can begin with another.
  for (const [name, other] of away.sort(([a], [b]) => b.length - a.length)) text = text.replaceAll(name, () => other);
  return text;
}
/** Whether a text has the name of a session in one of those forms. */
const quotesName = (text: string) => text.search(MENTION) >= 0 || text.search(CANNOT_GO_ON) >= 0 || detailNames(text.split("\n")).length > 0;
/** What a prompt calls a conversation that has no name of its own: its words as `cut` bounds them, without the form by which
    another sender names itself. `sent` is that title again when another session wrote a part of the prompt or it quotes a session's name,
    because the title does not say so: such words can be of a hidden workspace, and coding-history.ts keeps them back by it. It
    must stay beside the title, also once the conversation has a name (`Listed`). `sender`: the session, as `<agent>:<id>`, when the
    whole prompt is its one message and quotes no name, or UNKNOWN_SENDER when a session's message is in it in any other way. Empty for a message without words. */
export function promptTitle(prompt: string, cut = (words: string) => oneLine(words, 200).trimEnd()): { title: string; sent?: string; sender?: string } {
  const message = sessionMessage(prompt), title = cut((message ?? peerMessage(prompt) ?? scriptMessage(prompt))?.body ?? prompt), forms = sessionMessagesIn(prompt), quotes = quotesName(prompt);
  return { title, ...(title && (forms || quotes) ? { sent: title } : {}), ...(forms ? { sender: message && forms === 1 && !message.more && !quotes ? message.from : UNKNOWN_SENDER } : {}) };
}
/** As a `sender`: a session's message, and nobody can say of which session alone. */
export const UNKNOWN_SENDER = "unknown";
/** How many messages of other sessions begin in a text, sent through the mailbox or by Claude Code itself: also after other
    words, as when several prompts came as one, and quoted. In a title (`oneLine`), which is such a text on one line, they can begin
    anywhere. */
export const sessionMessagesIn = (text: string, oneLine = false) =>
  (text.match(oneLine ? /\bSent by (?:Claude|Codex|Antigravity|OpenCode) session \S|\bAnother \w+(?: \w+)? session sent a message/g
    : /^(?:[^\S\r\n\u2028\u2029]|>)*(?:Sent by (?:Claude|Codex|Antigravity|OpenCode) session \S|Another \w+(?: \w+)? session sent a message)/gm) ?? []).length;

/** A watch's start: it calls its `onChange` on a change and gives its stop, or nothing to stop. */
type Start = () => Promise<(() => void) | undefined> | (() => void) | undefined;

/**
 * Starts the watches one after another, in the order given, and gives one stop for all of them. A start that fails
 * starts no more; the watches already started stay for the stop.
 */
export async function watchAll(starts: Start[]): Promise<() => void> {
  const stops: (() => void)[] = [];
  try {
    for (const start of starts) {
      const stop = await start();
      if (stop) stops.push(stop);
    }
  } catch { /* The ones started stay until the stop. */ }
  return () => { for (const stop of stops) stop(); };
}

// What every agent's conversations module uses behind the contract (agent-conversations.ts), so none decides it alone:
// the shared part of the activity rule, the bound on untrusted titles, the start of a conversation's watches, which
// prompts another session sent (for the reply tracker and the graph), and the failure that says agent state exists but
// cannot be read now.

import type { SentWords, SessionActivity } from "./agent-conversations.ts";
import { agentNames, isConversationId, UUID } from "./config.ts";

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
/** Whether a prompt begins with any form above by which another sender names itself, for who wrote it (senders.ts) and not for what
    counts as another session's. A new form belongs here too. */
export const namesSender = (prompt: string) => !!(sessionMessage(prompt) || peerMessage(prompt) || scriptMessage(prompt));
/** The title in a session's details, which the user can copy from the screen (src/view/session-controls.js): the line above its ID. */
export const COPIED_TITLE = new RegExp(`^.*(?=\\r?\\n(?:${Object.values(agentNames).join("|")}) session ID: )`, "gm");
/** What a prompt calls a conversation that has no name of its own: its words as `cut` bounds them, without the form by which
    another sender names itself. `sent` says whose words they are then, because nothing in them does any more. It must stay
    beside the title, also once the conversation has a name (`Listed`): they can be of a hidden workspace, and coding-history.ts
    keeps them back by it. Empty for a message without words. */
export function promptTitle(prompt: string, cut = (words: string) => oneLine(words, 200).trimEnd()): { title: string; sent?: SentWords } {
  const session = sessionMessage(prompt) ?? peerMessage(prompt), from = session ?? scriptMessage(prompt), title = cut(from ? from.body : prompt);
  if (from) return { title, ...(title ? { sent: { by: session ? "session" : "script", words: title } } : {}) };
  const copied = cut(prompt.match(COPIED_TITLE)?.[0] ?? "");
  return { title, ...(copied ? { sent: { by: "copied", words: copied } } : {}) };
}
/** How many messages of other sessions begin in a text, sent through the mailbox or by Claude Code itself: also after other
    words, as when several prompts came as one, and quoted. In a title (`oneLine`), which is such a text on one line, they can begin
    anywhere. */
export const sessionMessagesIn = (text: string, oneLine = false) =>
  (text.match(oneLine ? /\bSent by (?:Claude|Codex|Antigravity|OpenCode) session \S|\bAnother \w+(?: \w+)? session sent a message/g
    : /^(?:[^\S\n]|>)*(?:Sent by (?:Claude|Codex|Antigravity|OpenCode) session \S|Another \w+(?: \w+)? session sent a message)/gm) ?? []).length;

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

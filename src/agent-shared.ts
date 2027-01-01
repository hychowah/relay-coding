// What every agent's conversations module uses behind the contract (agent-conversations.ts), so none decides it alone:
// the shared part of the activity rule, the bound on untrusted titles, the start of a conversation's watches, which
// prompts another session sent (for the reply tracker and the graph), and the failure that says agent state exists but
// cannot be read now.

import type { SessionActivity } from "./agent-conversations.ts";
import { isConversationId, UUID } from "./config.ts";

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

/** Whether a prompt in a transcript is a message of another session, by the first line the mailbox gives each one
    (`envelope` in packages/coding-mailbox/src/session-message.ts), and so not the user's own. */
export const fromSession = (prompt: string) => {
  const [, name, id] = /^\s*Sent by (Claude|Codex|Antigravity|OpenCode) session (\S+)\s*(?:\n|$)/.exec(prompt) ?? [];
  return name === "OpenCode" ? isConversationId("opencode", id) : UUID.test(id ?? "");
};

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

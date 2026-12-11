// What every agent's conversations module uses behind the contract (agent-conversations.ts), so none decides it alone:
// the shared part of the activity rule, the bound on untrusted titles, the start of a conversation's watches, and the
// failure that says agent state exists but cannot be read now.

/** Agent state a read needs exists but cannot be read now (busy, or in a form this app does not know), which is not
    the same as absent. Its message is the reason, a sentence the screen shows. */
export class Unreadable extends Error {}

/**
 * Whether the conversation still asks for the user's reply. `dismissed` is the question the user said no longer needs
 * them, or undefined; asking only that, it no longer asks. Each agent's activity rule takes its asking from here, so
 * none skips the user's choice.
 */
export function stillAsks(conversation: { asking: boolean; question?: string }, dismissed: string | undefined): boolean {
  return conversation.asking && (conversation.question === undefined || conversation.question !== dismissed);
}

/** Untrusted text as one line of at most `max` characters. */
export const oneLine = (text: string, max: number) => text.replace(/\s+/g, " ").trim().slice(0, max);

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

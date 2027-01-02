// Whether a conversation at rest asks the user something in its latest reply, decided once for every agent: what counts
// as a question, how long one counts, and what the user did to end it. Each agent's activity rule asks here, after the
// questions and prompts of its own forms.
import type { SessionActivity } from "./agent-conversations.ts";
import { asks } from "./agent-shared.ts";
import type { Agent } from "./config.ts";
import type { ConversationPins, DismissedQuestions, GraphChoices, SessionCleanup } from "./store.ts";
import type { LatestReply } from "./transcripts.ts";

// [^] also takes the line separators that . does not, so a long run of marks never fails to match and is read once.
const FENCE = /^\s*(`{3,}|~{3,})([^]*)/, LIST_MARKS = /^\s*(?:(?:[-*+]|\d+[.)])\s+)+/, LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/, INDENTED = /^(?: {4}|\t)/;
const CLOSING = new Set("*_~\"'”’»“‘)]}"); // Markdown's emphasis, quotes and closing brackets; not `, which ends code
const LINE_END = 1000; // characters of the last line looked at: a reply is untrusted, and only its end counts

/** Each line of a reply: whether it is fenced code or the fence itself, and whether it is an item of a list. */
function linesOf(text: string): { line: string; code: boolean; item: boolean }[] {
  let fence = "";
  return text.trimEnd().split(/\r?\n/).map((line) => {
    const item = LIST_ITEM.test(line), inside = !!fence;
    // A fence can open on a list item's own line, but not close there.
    const [, marks = "", rest = ""] = FENCE.exec(fence || !item ? line : line.replace(LIST_MARKS, "")) ?? [];
    if (!fence) { if (marks && !(marks[0] === "`" && rest.includes("`"))) fence = marks; }
    else if (marks[0] === fence[0] && marks.length >= fence.length && !rest.trim()) fence = "";
    return { line, code: inside || !!fence, item: !inside && item };
  });
}
// A link ends with its address, so it counts as its words.
const withoutLinks = (line: string) => line.replace(/\[([^\][]*)\]\([^()\s]*\)/g, "$1");
const isQuoted = (line: string) => /^\s*>/.test(line);

/**
 * The lines of a reply that ask something, in order, each without Markdown's marks around it: a sentence of at least three
 * words that ends with a question mark, also with more after it. Code, quoted lines and headings ask nothing.
 */
export function questionsIn(text: string): string[] {
  if (!/[?？؟]/.test(text)) return [];
  let list = false;
  return linesOf(text).flatMap(({ line, code, item }) => {
    list ||= item;
    if (code || isQuoted(line) || /^\s*#/.test(line) || (!list && INDENTED.test(line)) || !/[?？؟]/.test(line)) return [];
    const plain = withoutLinks(line).replace(LIST_MARKS, "").replace(/`[^`]*`/g, (quoted) => quoted.replace(/[?？؟]/g, " ")).replace(/[*_~]{2,}/g, "").trim();
    const asks = plain.split(/(?<=[.!。！])\s+/).some((sentence) => sentence.search(/[？؟]/) >= 3
      || sentence.split(/\s+/).some((word, index) => index >= 2 && !word.includes("://") && /\?["'”’»)\]*_.,;:]*$/.test(word)));
    return asks ? [plain] : [];
  });
}

/**
 * Whether a reply's closing paragraph ends with a question mark, once emphasis, quotes and closing brackets are taken
 * off. One in the middle, in code or in a quoted line does not count.
 */
export function endsWithQuestion(text: string): boolean {
  if (!/[?？؟]/.test(text)) return false;
  const lines = linesOf(text), last = lines.at(-1)!;
  if (last.code || isQuoted(last.line)) return false;
  // An indented block after a blank line is code, except inside a list, where it goes on with an item.
  const start = lines.findLastIndex(({ line }) => !line.trim()) + 1;
  if (!lines.some(({ item }) => item) && INDENTED.test(lines[start]!.line)) return false;
  const line = withoutLinks(last.line.slice(-LINE_END));
  let end = line.length;
  while (end && (CLOSING.has(line[end - 1]!) || !line[end - 1]!.trim())) end--;
  return /[?？؟]!*$/.test(line.slice(Math.max(0, end - 10), end));
}

const DAY = 86_400_000;
/** How many days back a question counts where automatic cleanup finishes nothing. */
export const QUESTION_DAYS = 30;

export type ReplyQuestions = ReturnType<typeof createReplyQuestions>;
/** The rule over what the user chose: Not waiting (`dismissed`), Finish and automatic cleanup, and Close in the graph. */
export function createReplyQuestions({ dismissed, cleanup, closed, pins }: { dismissed: Pick<DismissedQuestions, "get">;
  cleanup: Pick<SessionCleanup, "days" | "choice" | "restsSince" | "finishesAt">; closed: Pick<GraphChoices, "get">; pins: Pick<ConversationPins, "has"> }) {
  /** Whether a question of a conversation without a process still counts, by its age: until cleanup finishes it, so that
      an old one does not come back. One that cleanup never finishes counts for QUESTION_DAYS, or the user's days if
      more, so that a pin never shortens it. */
  function mayAsk(agent: Agent, id: string, lastWriteAt: number) {
    const finishesAt = cleanup.finishesAt(agent, id, lastWriteAt, pins.has(agent, id));
    return Date.now() < (finishesAt < Infinity ? finishesAt
      : cleanup.restsSince(agent, id, lastWriteAt) + Math.max(cleanup.days ?? 0, QUESTION_DAYS) * DAY);
  }
  return { mayAsk,
    /**
     * The asking part of the activity of a conversation at rest, from its latest reply: nothing when the user has written
     * since, or marked that reply. `said`: the agent itself says the reply asks. It says so of any reply that waits for
     * something, so that counts only when the reply answers the user, not just other sessions or a script, or is only an error,
     * which nobody else deals with. `running`: it still has a process, so its question counts at any age.
     */
    of(agent: Agent, { id, lastWriteAt, reply }: { id: string; lastWriteAt: number; reply: LatestReply },
      { said = false, running = false } = {}): Pick<SessionActivity, "asking" | "asked"> {
      const { replyRevision: position, answered, endsAsking, hasText, askedBy } = reply;
      if (answered || !(endsAsking || said && (!hasText || !askedBy || askedBy === "user")) || !(running || mayAsk(agent, id, lastWriteAt))) return {};
      if (!position) return asks({ asking: true }, undefined);
      // Finish and Close hold for the replies there were, so for this one unless it is newer.
      const choice = closed.get(agent, id), ended = Math.max(cleanup.choice(agent, id)?.finishedAtByte ?? 0, choice?.choice === "closed" ? choice.replyRevision : 0);
      return position <= ended ? {} : asks({ asking: true, question: replyQuestion(position) }, dismissed.get(agent, id));
    } };
}

/** The id of the question a reply asks, by the reply's position: the same after a restart, and changed only by the
    agent's next reply, because agents also append titles, costs, modes and summaries to an idle transcript. */
export const replyQuestion = (position: number) => `reply:${position}`;

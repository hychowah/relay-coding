// What a session asks the user in its own conversation, each thing apart: from its snapshot, one rule for every agent.
// What it asks through the coding mailbox is not here (mailbox-log.ts).
import type { Opened } from "./agent-conversations.ts";
import { oneLine } from "./agent-shared.ts";
import type { Block, FollowUp } from "./blocks.ts";
import type { Side } from "./mailbox-log.ts";

/**
 * One thing the user can answer. `id` names it within its session, and another request or a later reply has another.
 * `approval`: a tool or change to approve or deny; `form`: a question of the agent's own form, or several at once;
 * `follow-up`: a question that waits beside the turn; `reply`: the latest reply ends with a question; `prompt`: something
 * only the agent's own program can say; `held`: messages other sessions sent it that do not go on, the first `from` one of
 * them, since `at` (ms). `text` is a line that says what it is, in the session's or this app's words.
 */
export interface SessionAsk { id: string; kind: "approval" | "form" | "follow-up" | "reply" | "prompt" | "held"; text: string; from?: Side; at?: number }

const LINE = 300;
type Step = Extract<Block, { kind: "step" }>;
const stepsIn = (blocks: Block[]): Step[] => blocks.filter((block) => block.kind === "step");

/** The question a reply ends with: the last sentence of its last line, without Markdown's marks around it. */
export function closingQuestion(text: string) {
  const line = oneLine(text.trimEnd().split(/\r?\n/).findLast((line) => line.trim()) ?? "", 2_000).replace(/\[([^\][]*)\]\([^()\s]*\)/g, "$1").replace(/[*_`~]+/g, "");
  const from = Math.max(...[". ", "! ", "? ", "。", "？"].map((end) => { const at = line.slice(0, -1).lastIndexOf(end); return at < 0 ? 0 : at + end.length; }));
  return oneLine(line.slice(from).replace(/^(?:[-+#>]|\d+[.)])\s+/, ""), LINE);
}

/** What the session asks, a request of its turn before what waits beside it. `answeredAt`: when the user last wrote, in the
    part of the transcript that was read, else 0. */
export function asksIn({ listed, page }: Pick<Opened, "listed" | "page">, agentName: string): { asks: SessionAsk[]; answeredAt: number } {
  const { prompt, permissionRequest, messageQueue: queue } = page.waits ?? {};
  const pending = stepsIn(page.blocks).flatMap(({ approval, title }) => approval?.state === "pending" ? [{ approval, title }] : []);
  const followUp = ({ id, text }: FollowUp): SessionAsk => ({ id, kind: "follow-up", text: oneLine(text, LINE) || "It has a question for you" });
  const asks: SessionAsk[] = [
    ...(permissionRequest ? [{ id: permissionRequest.requestId, kind: "approval" as const, text: oneLine(`${agentName} asks to use ${permissionRequest.tool}`, LINE) }] : []),
    ...pending.flatMap(({ approval, title }): SessionAsk[] => approval.followUp ? [] : [{ id: approval.requestId, kind: "approval", text: oneLine(`${agentName} asks to ${title.toLowerCase()}`, LINE) }]),
    ...(prompt?.group ? [{ id: prompt.group.id, kind: "form" as const, text: `${agentName} has ${prompt.group.questions.length} questions` }] : []),
    ...(prompt?.question ? [{ id: prompt.question.id, kind: "form" as const, text: oneLine(prompt.question.text, LINE) }] : []),
    ...pending.flatMap(({ approval }) => approval.followUp ? [{ ...followUp(approval.followUp), id: approval.requestId }] : []),
  ];
  const { status, asking, asked } = listed.activity;
  const said = page.blocks.findLast((block) => block.kind === "agent") as { text: string } | undefined;
  if (!asks.length && asking && status !== "waiting") {
    asks.push({ id: asked ?? `reply:${listed.replyRevision}`, kind: "reply", text: closingQuestion(said?.text ?? listed.lastReply) || "It asks you something" });
  }
  // It waits, and nothing here says for what. A turn can stop at several prompts with no reply between them, but not with no step.
  if (!asks.length && (asking || status === "waiting" || status === "blocked")) asks.push({ id: `prompt:${asked ?? `${listed.replyRevision}:${listed.lastEntryAt}`}`, kind: "prompt", text: oneLine(prompt?.reason ?? "", LINE) || "It waits at a prompt" });
  // Another stop is another matter, also of the same message.
  if (listed.activity.held && queue?.error) asks.push({ id: `held:${queue.queued[0]!.requestId}:${queue.stoppedAt}`, kind: "held", from: queue.queued[0]!.from, at: queue.stoppedAt,
    text: queue.queued.length > 1 ? `${queue.queued.length} messages wait for you to let them go on, the first from` : "A message waits for you to let it go on, from" });
  return { asks, answeredAt: Math.max(0, ...page.blocks.flatMap((block) => block.kind === "user" ? [block.at] : [])) };
}

// What a session asks the user in its own conversation, each thing apart: from its snapshot, one rule for every agent.
// What it asks through the coding mailbox is not here (mailbox-log.ts).
import type { Opened } from "./agent-conversations.ts";
import { oneLine } from "./agent-shared.ts";
import type { Block, FollowUp } from "./blocks.ts";
import type { PendingPrompt } from "./claude/claude.ts";
import type { HeldPermission } from "./claude/claude-permissions.ts";
import type { Side } from "./mailbox-log.ts";

/**
 * One thing the user can answer. `id` names it within its session, and another request or a later reply has another.
 * `approval`: a tool or change to approve or deny; `form`: a question of the agent's own form, or several at once;
 * `follow-up`: a question that waits beside the turn; `reply`: the latest reply ends with a question; `prompt`: something
 * only the agent's own program can say; `held`: messages other sessions sent it that do not go on, the first `from` one of
 * them, since `at` (ms). `text` is a line that says what it is, in the session's or this app's words.
 * `whole`: all that is asked, where that is more, and `options` the answers its form offers.
 */
export interface SessionAsk { id: string; kind: "approval" | "form" | "follow-up" | "reply" | "prompt" | "held"; text: string; whole?: string; options?: string[]; from?: Side; at?: number }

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
    part of the transcript that was read, else 0. `reply`: the id of its latest reply there. */
export function asksIn({ listed, page }: Pick<Opened, "listed" | "page">, agentName: string): { asks: SessionAsk[]; answeredAt: number; reply?: string } {
  const { prompt, permissionRequest } = (page.own ?? {}) as { prompt?: PendingPrompt; permissionRequest?: HeldPermission };
  const { messageQueue: queue } = (page.own ?? {}) as { messageQueue?: { queued: { requestId: string; from?: Side }[]; error?: string; stoppedAt?: number } };
  const pending = stepsIn(page.blocks).flatMap(({ approval, title, detail, diffs }) => approval?.state === "pending" ? [{ approval, title, whole: approval.asks ?? [detail, ...(diffs ?? []).map(({ file }) => file)].filter(Boolean).join("\n") }] : []);
  const followUp = ({ id, text }: FollowUp): SessionAsk => ({ id, kind: "follow-up", text: oneLine(text, LINE) || "It has a question for you", whole: text });
  const asks: SessionAsk[] = [
    ...(permissionRequest ? [{ id: permissionRequest.requestId, kind: "approval" as const, text: oneLine(`${agentName} asks to use ${permissionRequest.tool}`, LINE), whole: `${permissionRequest.tool}\n${permissionRequest.input}` }] : []),
    ...pending.flatMap(({ approval, title, whole }): SessionAsk[] => approval.followUp ? [] : [{ id: approval.requestId, kind: "approval", text: oneLine(`${agentName} asks to ${title.toLowerCase()}`, LINE), whole: `${title}\n${whole}` }]),
    ...(prompt?.group ? [{ id: prompt.group.id, kind: "form" as const, text: `${agentName} has ${prompt.group.questions.length} questions`, whole: prompt.group.questions.map(({ text }) => text).join("\n") }] : []),
    ...(prompt?.question ? [{ id: prompt.question.id, kind: "form" as const, text: oneLine(prompt.question.text, LINE), whole: prompt.question.text, options: prompt.question.options.map(({ label }) => label) }] : []),
    ...pending.flatMap(({ approval }) => approval.followUp ? [{ ...followUp(approval.followUp), id: approval.requestId }] : []),
  ];
  const { status, asking, asked } = listed.activity;
  const said = page.blocks.findLast((block) => block.kind === "agent") as { id: string; text: string } | undefined;
  if (!asks.length && asking && status !== "waiting") {
    asks.push({ id: asked ?? `reply:${listed.replyRevision}`, kind: "reply", text: closingQuestion(said?.text ?? listed.lastReply) || "It asks you something" });
  }
  // It waits, and nothing here says for what. A turn can stop at several prompts with no reply between them, but not with no step.
  if (!asks.length && (asking || status === "waiting" || status === "blocked")) asks.push({ id: `prompt:${asked ?? `${listed.replyRevision}:${listed.lastEntryAt}`}`, kind: "prompt", text: oneLine(prompt?.reason ?? "", LINE) || "It waits at a prompt" });
  // Another stop is another matter, also of the same message.
  if (listed.activity.held && queue?.error) asks.push({ id: `held:${queue.queued[0]!.requestId}:${queue.stoppedAt}`, kind: "held", from: queue.queued[0]!.from, at: queue.stoppedAt,
    text: queue.queued.length > 1 ? `${queue.queued.length} messages wait for you to let them go on, the first from` : "A message waits for you to let it go on, from", whole: queue.error });
  return { asks, answeredAt: Math.max(0, ...page.blocks.flatMap((block) => block.kind === "user" ? [block.at] : [])), ...(said ? { reply: said.id } : {}) };
}

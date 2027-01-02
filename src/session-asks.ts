// What a session asks the user in its own conversation, each thing apart: from its words (agent-conversations.ts), one rule for every agent.
// What it asks through the coding mailbox is not here (mailbox-log.ts).
import type { Words } from "./agent-conversations.ts";
import { oneLine } from "./agent-shared.ts";
import type { Block, FollowUp } from "./blocks.ts";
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
    part of the transcript that was read, else 0. */
export function asksIn({ listed, page }: Pick<Words, "listed" | "page">, agentName: string): { asks: SessionAsk[]; answeredAt: number } {
  const { prompt, permissionRequest, messageQueue: queue } = page.waits ?? {};
  const pending = stepsIn(page.blocks).flatMap(({ approval, title, detail, diffs }) => approval?.state === "pending" ? [{ approval, title, whole: approval.asks ?? [detail, ...(diffs ?? []).map(({ file }) => file), approval.unreadable].filter(Boolean).join("\n") }] : []);
  const labels = ({ options }: FollowUp) => options.map(({ label }) => label);
  const followUp = (ask: FollowUp): SessionAsk => ({ id: ask.id, kind: "follow-up", text: oneLine(ask.text, LINE) || "It has a question for you", whole: ask.text, options: labels(ask) });
  const asks: SessionAsk[] = [
    ...(permissionRequest ? [{ id: permissionRequest.requestId, kind: "approval" as const, text: oneLine(`${agentName} asks to use ${permissionRequest.tool}`, LINE), whole: `${permissionRequest.tool}\n${permissionRequest.input}` }] : []),
    ...pending.flatMap(({ approval, title, whole }): SessionAsk[] => approval.followUp ? [] : [{ id: approval.requestId, kind: "approval", text: oneLine(`${agentName} asks to ${title.toLowerCase()}`, LINE), whole: `${title}\n${whole}` }]),
    ...(prompt?.group ? [{ id: prompt.group.id, kind: "form" as const, text: `${agentName} has ${prompt.group.questions.length} questions`, whole: prompt.group.questions.map((one) => [one.text, ...labels(one).map((label) => `- ${label}`)].join("\n")).join("\n") }] : []),
    ...(prompt?.question ? [{ id: prompt.question.id, kind: "form" as const, text: oneLine(prompt.question.text, LINE), whole: prompt.question.text, options: labels(prompt.question) }] : []),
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

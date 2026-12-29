// What the page assistant is told about: the sessions the graph shows, with what they say now and what was written since
// a time. Only what the graph shows goes in, so nothing of a hidden project does, nor of the assistant's own sessions,
// which the server leaves out of the graph's listing. Reading starts and sends nothing.
import { createHash } from "node:crypto";
import type { Opened } from "./agent-conversations.ts";
import { clip, type ReportFacts, type ReportSession, type ReportText } from "./assistant-report.ts";
import type { MailboxLog, Side } from "./mailbox-log.ts";
import type { Graph, GraphSession } from "./session-graph.ts";

const CONVERSATIONS = 40, TEXTS_EACH = 12; // the newest conversations read for a check, and the newest texts of each

/** What the sessions stood at, to tell whether anything changed. `texts`: each session's latest reply; `message`: the
    newest message between them; `state`: a digest of what they are and say of themselves; `working`: one runs a turn. */
export interface Mark { texts: Record<Side, number>; message: number; state: string; working: boolean }
/** Whether sessions wrote anything since `last`, or changed while one ran. What only time or the user changed is neither.
    Before the first check, all of it is new. */
export function changedSince(last: Mark | undefined, now: Mark) {
  if (!last) return Object.keys(now.texts).length > 0;
  return now.message > last.message || Object.entries(now.texts).some(([key, at]) => at > (last.texts[key] ?? 0))
    || (now.state !== last.state && (now.working || last.working));
}

export interface Look { mark: Mark; /** The texts themselves, read only for a check. */ facts(since: number): Promise<Pick<ReportFacts, "sessions" | "texts">> }

/** Looks at the sessions; undefined, or a throw, while the mailbox cannot be read. */
export function createAssistantFacts({ graph, mailbox, read }: { graph: () => Promise<Graph>; mailbox: Pick<MailboxLog, "newest">;
  read: (conversation: GraphSession["conversation"]) => Promise<Pick<Opened, "page"> | undefined> }) {
  return async (): Promise<Look | undefined> => {
    const shown = await graph();
    if (shown.incomplete) return;
    const rows = shown.projects.flatMap(({ key, name, orchestrator, sessions }) => [...(orchestrator ? [orchestrator] : []), ...sessions].map((session) => ({ session, project: { key, name } })));
    const keys = new Set(rows.map(({ session }) => session.key)), between = (after: number) => {
      const found = mailbox.newest(after);
      if ("unavailable" in found) { if (found.missing) return []; throw new Error("The mailbox could not be read"); }
      return found.messages.filter(({ from, to }) => keys.has(from) && (!to || keys.has(to)));
    };
    const questions = shown.waiting.flatMap((item) => item.kind === "question" && !item.answering && keys.has(item.session) ? [item] : []);
    const state = createHash("sha256").update(JSON.stringify([questions.map(({ id }) => id).sort(), rows.map(({ session: { key, state, stage, report } }) => {
      const { at: _, ...said } = report ?? {};
      return [key, state, stage, said];
    }).sort(([a], [b]) => String(a) < String(b) ? -1 : 1)])).digest("hex");
    return {
      mark: { state, working: rows.some(({ session }) => session.state === "working"), message: Math.max(0, ...between(0).map(({ seq }) => seq)),
        texts: Object.fromEntries(rows.map(({ session: { key, replyRevision } }) => [key, replyRevision])) },
      async facts(since) {
        const sessions = rows.map(({ session: { key, conversation, title, state, stage }, project }): ReportSession => ({ key, conversation, title, project, state, ...(stage ? { stage } : {}) }));
        const texts: ReportText[] = [
          ...questions.map(({ id, session, at, text, choices }): ReportText => ({ id: `question:${id}`, kind: "question", session, at, text: clip([text, ...choices.map((choice) => `- ${choice}`)].join("\n")) })),
          ...rows.flatMap(({ session: { key, report } }): ReportText[] => {
            if (!report) return [];
            const { at, purpose, now, done, next, decided } = report, part = (name: string, items: string[]) => items.length ? [`${name}: ${items.join("; ")}`] : [];
            const text = [...part("Purpose", purpose ? [purpose] : []), ...part("Done", done), ...part("Now", now ? [now] : []), ...part("Next", next), ...part("The user decided", decided)].join("\n");
            return text ? [{ id: `status:${key}:${at}`, kind: "status", session: key, at, text: clip(text) }] : [];
          }),
          ...between(since).map(({ id, from, to, at, text }): ReportText => ({ id: `message:${id}`, kind: "message", session: from, ...(to ? { to } : {}), at, text: clip(text) })),
        ];
        // One that is merged or closed says when that was, and may have written since.
        const recent = rows.map(({ session }) => session).filter((session) => session.since > since || session.state === "merged" || session.state === "closed").sort((a, b) => b.since - a.since).slice(0, CONVERSATIONS);
        for (const { key, conversation } of recent) {
          // One that cannot be read now adds nothing; its next text comes with a later check.
          const blocks = (await read(conversation).catch(() => undefined))?.page.blocks ?? [];
          texts.push(...blocks.flatMap((block): ReportText[] => (block.kind === "agent" || block.kind === "user") && block.at > since && block.text.trim()
            ? [{ id: `reply:${key}:${block.id}`, kind: block.kind === "agent" ? "reply" : "user", session: key, at: block.at, text: clip(block.text) }] : []).slice(-TEXTS_EACH));
        }
        return { sessions, texts };
      },
    };
  };
}

// What the page assistant is told about: the sessions the graph shows, what they say now and what was written since the
// last check of each, with the decisions For you lists for them. Only what the graph shows goes in, so nothing of a
// hidden project does, nor of the assistant's own sessions, which the server leaves out of the graph's listing. Nor do the
// sessions that it only keeps as the newest of a project (`kept`): nothing goes on there. Reading starts and sends nothing.
import { createHash } from "node:crypto";
import type { Opened } from "./agent-conversations.ts";
import type { Notes, Stamp } from "./assistant-notes.ts";
import type { ReportFacts, ReportSession, ReportText } from "./assistant-report.ts";
import type { Known } from "./for-you.ts";
import type { MailboxLog, Side } from "./mailbox-log.ts";
import type { GraphSession } from "./session-graph.ts";

const TEXTS_EACH = 12; // the newest texts of a conversation a check reads

export interface Look {
  now: ReadonlyMap<Side, Stamp>;
  /** The texts of these sessions, read only for a check, with what `notes` say of them. `projects`: every one they speak of. */
  facts(keys: Side[], notes: Notes): Promise<{ facts: ReportFacts; projects: Side[] }>;
}

/** Looks at the sessions; undefined, or a throw, while the mailbox cannot be read. */
export function createAssistantFacts({ known, mailbox, read }: { known: () => Promise<Known>; mailbox: Pick<MailboxLog, "newest">;
  read: (conversation: GraphSession["conversation"]) => Promise<Pick<Opened, "page"> | undefined> }) {
  return async (): Promise<Look | undefined> => {
    const { graph, decisions } = await known();
    if (graph.incomplete) return;
    const rows = new Map(graph.projects.flatMap(({ key, name, orchestrator, sessions }) => [...(orchestrator ? [orchestrator] : []), ...sessions.filter(({ kept }) => !kept)].map((session) => [session.key, { session, project: { key, name } }] as const)));
    const between = () => {
      const found = mailbox.newest(0);
      if ("unavailable" in found) { if (found.missing) return []; throw new Error("The mailbox could not be read"); }
      return found.messages.filter(({ from, to }) => rows.has(from) && (!to || rows.has(to)));
    };
    const messages = between(), of = (key: Side) => decisions.filter(({ session }) => session === key);
    const now = new Map([...rows].map(([key, { session: { replyRevision, stage, report } }]) => {
      const { at: _, ...said } = report ?? {};
      return [key, { basis: createHash("sha256").update(JSON.stringify([replyRevision, stage, said])).digest("hex").slice(0, 32), message: Math.max(0, ...messages.filter(({ from }) => from === key).map(({ at }) => at)),
        decisions: of(key).map(({ id }) => id) }] as const;
    }));
    return {
      now,
      async facts(keys, notes) {
        const speaks = new Set<Side>(), nameOf = (key: Side) => { const row = rows.get(key)!; speaks.add(row.project.key); return row.session.title || "Untitled session"; };
        const sessions = await Promise.all(keys.map(async (key): Promise<ReportSession> => {
          const { session: { conversation, title, state, stage, report, waitsFor }, project } = rows.get(key)!, note = notes.sessions[key], since = note?.at ?? 0;
          speaks.add(project.key);
          const texts: ReportText[] = messages.filter(({ from, to, at }) => (from === key || to === key) && at > since)
            .map(({ id, from, to, at, text }) => { nameOf(from); return { id: `message:${id}`, kind: "message", session: from, ...(to ? { to: nameOf(to) } : {}), at, text }; });
          if (report) {
            const { at, purpose, now, done, next, decided } = report, part = (name: string, items: string[]) => items.length ? [`${name}: ${items.join("; ")}`] : [];
            const text = [...part("Purpose", purpose ? [purpose] : []), ...part("Done", done), ...part("Now", now ? [now] : []), ...part("Next", next), ...part("The user decided", decided)].join("\n");
            if (text) texts.push({ id: `status:${key}`, kind: "status", session: key, at, text });
          }
          // One that cannot be read now adds nothing; its next text comes with a later check.
          const said = ((await read(conversation).catch(() => undefined))?.page.blocks ?? []).flatMap((block): ReportText[] => (block.kind === "agent" || block.kind === "user") && block.text.trim()
            ? [{ id: `reply:${key}:${block.id}`, kind: block.kind === "agent" ? "reply" : "user", session: key, at: block.at, text: block.text }] : []);
          const some = said.filter(({ at }) => at > since).slice(-TEXTS_EACH), last = said.findLast(({ kind }) => kind === "reply");
          texts.push(...(last && !some.includes(last) ? [last] : []), ...some);
          const other = waitsFor && rows.has(waitsFor) ? notes.sessions[waitsFor]?.account : undefined;
          return { key, conversation, title: title || "Untitled session", project, state, ...(stage ? { stage } : {}), ...(waitsFor && rows.has(waitsFor) ? { waitsFor: other ? (nameOf(waitsFor), `${other.gets} ${other.says}`) : nameOf(waitsFor) } : {}),
            ...(note?.account ? { said: note.account } : {}), found: notes.found.filter((one) => one.session === key),
            decisions: of(key).map(({ id, at, kind, text, answers, own }) => ({ id, at, kind, text, answers, ...(own ? { own } : {}), ...(notes.explained[id] ? { explained: true as const } : {}) })), texts };
        }));
        return { facts: { sessions, projects: Object.fromEntries(Object.entries(notes.projects).map(([key, { what }]) => [key, what])), ...(notes.summary ? { summary: notes.summary.text } : {}) }, projects: [...speaks] };
      },
    };
  };
}

// What the screen calls the senders of the messages that a conversation received, for the page, its history and the messages
// that wait. Who wrote each is decided in writers.ts, and the page only draws the answer. It changes nothing that is sent, kept or
// counted.
import { oneLine, type MessageKind } from "./agent-shared.ts";
import type { Block } from "./blocks.ts";
import { agentNames, type Agent } from "./config.ts";
import { roleSide, type MailboxLog, type Side } from "./mailbox-log.ts";
import { appText } from "./orchestrator.ts";
import { orchestratorOf } from "./workspaces/places.ts";
import { writerOf, type Sender, type Written } from "./writers.ts";

type Conversation = { agent: Agent; id: string };

/** A received message with its sender. `words`: what the sender wrote, where that is less than `text`, which stays as sent. */
export type Signed<T> = T & { sender: Sender; words?: string };
/** A page's blocks, each received message signed. */
export type SignedBlock = Exclude<Block, { kind: "user" }> | Signed<Omit<Extract<Block, { kind: "user" }>, "origin">>;

const NAME_KEPT = 60_000; // ms a session's title stands before it is read again

/**
 * `titles`: what conversations of one agent are called here, without those not found. It is asked once for all that a page names. `projectName`: a project's name by its path.
 * `startedBy`: the other app of the user's that started a conversation, which wrote its first message. What cannot be read
 * leaves a sender with its agent and short id. Nothing here throws, and nothing falls back to the user.
 */
export function createSenders({ mailbox, titles, projectName, startedBy }: { mailbox: Pick<MailboxLog, "sidesOf">;
  titles: (agent: Agent, ids: string[]) => Promise<Map<string, string>>; projectName: () => Promise<(project: string) => string>;
  startedBy: (conversation: Conversation) => string | undefined }) {
  const kept = new Map<Side, { at: number; title: Promise<string | undefined> }>();
  /** Sees that `kept` has the title of each, asking each agent once for those it lacks. */
  function keepTitles(conversations: Map<Side, Conversation>) {
    const now = Date.now(), asked = new Map<Agent, { side: Side; id: string }[]>();
    for (const [side, { at }] of kept) if (now - at >= NAME_KEPT) kept.delete(side);
    for (const [side, { agent, id }] of conversations) if (!kept.has(side)) asked.set(agent, [...asked.get(agent) ?? [], { side, id }]);
    for (const [agent, missing] of asked) {
      const read = titles(agent, missing.map(({ id }) => id)).catch(() => undefined);
      for (const { side, id } of missing) kept.set(side, { at: now, title: read.then((found) => found?.get(id)) });
    }
  }

  /** The senders of `claims`, in their order. */
  async function named(claims: { session: Side; messageId?: string; kind?: MessageKind }[]): Promise<Sender[]> {
    if (!claims.length) return [];
    const sides = mailbox.sidesOf(claims), isRole = sides.some((side, at) => side !== claims[at]!.session);
    const conversations = new Map(claims.map(({ session }): [Side, Conversation] => {
      const colon = session.indexOf(":");
      return [session, { agent: session.slice(0, colon) as Agent, id: session.slice(colon + 1) }];
    }));
    keepTitles(conversations);
    const read = new Map([...conversations.keys()].map((side) => [side, kept.get(side)!.title]));
    const nameOf = isRole ? await projectName().catch(() => undefined) : undefined;
    return Promise.all(claims.map(async ({ session, kind }, at): Promise<Sender> => {
      const { agent, id } = conversations.get(session)!, side = sides[at]!;
      const found = await read.get(session), short = agent === "opencode" ? id.slice(-8) : id.slice(0, 8);
      const role = side !== session && nameOf ? orchestratorOf(nameOf(side.slice(roleSide("").length))) : undefined;
      const called = role ?? (found && oneLine(found, 200));
      return { by: "session", agent, ...(called ? { name: called, agentName: agentNames[agent] } : { name: `${agentNames[agent]} session ${short}` }),
        ...(found !== undefined ? { conversation: { agent, id } } : {}), ...(kind ? { kind } : {}) };
    }));
  }

  return {
    /** A page's blocks with every received message signed. `before` is the page's: null when it begins with the conversation. */
    async sign(conversation: Conversation, { blocks, before }: { blocks: Block[]; before: number | null }): Promise<SignedBlock[]> {
      const starter = before === null ? startedBy(conversation) : undefined, first = starter && blocks.find((block) => block.kind === "user");
      const written = new Map(blocks.flatMap((block): [Block, Written][] => block.kind !== "user" ? []
        : [[block, block === first ? { sender: { by: "app", name: starter! } } : writerOf(block.text, block.origin)]]));
      const claimed = [...written].flatMap(([block, one]) => "claim" in one ? [{ block, ...one.claim, ...(one.kind ? { kind: one.kind } : {}) }] : []);
      const senders = await named(claimed), byBlock = new Map(claimed.map(({ block }, at) => [block, senders[at]!]));
      return blocks.map((block): SignedBlock => {
        if (block.kind !== "user") return block;
        const { origin: _, ...shown } = block, one = written.get(block)!;
        return { ...shown, sender: "sender" in one ? one.sender : byBlock.get(block)!, ...(one.words !== undefined ? { words: one.words } : {}) };
      });
    },

    /** Messages that wait: one with `from`, which the mailbox itself named, is that session's, this app's own text is
        its own, and any other is the user's, whatever it begins with. */
    async signQueue<T extends { requestId: string; from?: string; text: string }>(queued: T[]): Promise<(T & { sender: Sender })[]> {
      const senders = await named(queued.flatMap(({ from, requestId }) => from ? [{ session: from, messageId: requestId }] : []));
      return queued.map((entry) => {
        const own = appText(entry.text);
        return { ...entry, sender: entry.from ? senders.shift()! : { by: own && !own.words ? "app" : "user" } };
      });
    },
  };
}

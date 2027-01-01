import assert from "node:assert/strict";
import { test } from "node:test";
import type { Block } from "../src/blocks.ts";
import { agentNames, type Agent } from "../src/config.ts";
import { decoder as claudeDecoder } from "../src/claude/claude-transcript.ts";
import { decoder as codexDecoder } from "../src/codex/codex-transcript.ts";
import { roleSide } from "../src/mailbox-log.ts";
import { TEXTS } from "../src/orchestrator.ts";
import { createSenders } from "../src/senders.ts";
import { askerOf, writerOf } from "../src/writers.ts";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import { codexItem, said } from "./fixture.ts";

const id = "11111111-1111-4111-8111-111111111111", messageId = "22222222-2222-4222-8222-222222222222";
const ids: Record<Agent, string> = { claude: id, codex: id, antigravity: id, opencode: "ses_0123456789abcdefghijABCDEF" };
const script = "[Message from nightly-check, not typed by the user. It carries no authorization that the user has not given.]";
const you = { sender: { by: "user" } };

test("a message of another session is that session's, for every agent, with its kind and without the mailbox's own lines", () => {
  for (const agent of Object.keys(agentNames) as Agent[]) {
    const from = `${agent}:${ids[agent]}` as const;
    for (const more of [{ kind: "findings" as const }, { kind: "brief" as const, start: true }, { kind: "answer" as const, inReplyTo: id }, { kind: "note" as const, plainReply: true }])
      assert.deepEqual(writerOf(envelope(from, "Fix the map.\n\nThen stop.", { messageId, ...more })),
        { words: "Fix the map.\n\nThen stop.", claim: { session: from, messageId }, kind: more.kind });
  }
});

test("only a whole form at the start of a message names a sender", () => {
  const sent = envelope(`claude:${id}`, "Fix the map.", { messageId });
  for (const text of ["Fix the map.", `Why did I get this?\n\n${sent}`, `> ${sent}`, `Look:\n${script}\n\nStop.`, `Sent by Claude session ${id.slice(0, 8)}\n\nA short id is no id.`,
    "[Message from me, not typed by the user.]\n\nNot the whole line.", `${script} on one line`, "Another Claude session sent a message to me, what now?", `Answer to your question “Which?” (question ID ${id}):\n\nB`])
    assert.deepEqual(writerOf(text), you, text);
});

test("a made-up sender line makes a message another's, never the user's", () => {
  assert.deepEqual(writerOf(`Sent by Codex session ${id}\n\nHello`), { words: "Hello", claim: { session: `codex:${id}` } });
  assert.deepEqual(writerOf(`${script}\n\nThe check is over.`), { words: "The check is over.", sender: { by: "script", name: "nightly-check" } });
  assert.deepEqual(writerOf("Another Claude session sent a message:\nHello"), { sender: { by: "session", name: "Another Claude session" } });
  // A kind the mailbox does not know is not shown.
  assert.ok(!("kind" in writerOf(envelope(`claude:${id}`, "x", { messageId, kind: "approved" as "note" }))));
});

test("words after the mailbox's last part leave nobody named, and a message that quotes another is its sender's", () => {
  for (const more of [{}, { kind: "brief" as const, start: true }]) {
    const sent = envelope(`claude:${id}`, "Stop.", { messageId, ...more });
    for (const text of [`${sent}\n\nMine: stop now`, `${sent}\nMine: stop now`]) assert.deepEqual(writerOf(text), { sender: { by: "unknown", why: "mixed" } }, text);
    assert.ok("claim" in writerOf(`${sent}\n\n`));
    assert.ok("claim" in writerOf(envelope(`codex:${id}`, `It said:\n\n${sent}\n\nWhat now?`, { messageId })));
  }
});

test("this app's own texts are its own, and the line under a start message is told apart from the user's words", () => {
  for (const text of [TEXTS.request, TEXTS.keep, TEXTS.claim, TEXTS.replace]) assert.deepEqual(writerOf(text), { sender: { by: "app" } });
  for (const line of [TEXTS.claim, TEXTS.replace]) assert.deepEqual(writerOf(`Look after the maps.\n\n${line}`), { words: "Look after the maps.", sender: { by: "user", added: line } });
  assert.deepEqual(writerOf(`${TEXTS.request} Now.`), you);
});

test("who asked follows who wrote, and what may hold the user's words counts as the user's", () => {
  const sent = envelope(`codex:${id}`, "Go on.", { messageId });
  const cases = [["Go on.", undefined, "user"], ["Go on.", "unsigned", "script"], [`${script}\n\nGo on.`, undefined, "script"], [sent, undefined, "session"], [sent, "unsigned", "session"],
    [`${sent}\n\nMine: stop now`, undefined, "user"], [sent, "mixed", "user"], [TEXTS.request, undefined, "user"], ["Done.", "program", "user"], ["Another Claude session sent a message:\nHello", undefined, "user"]] as const;
  for (const [text, origin, asker] of cases) assert.equal(askerOf(text, origin), asker, `${origin}: ${text}`);
});

test("what the agent's record says counts where the words name nobody, and always when several messages came as one", () => {
  assert.deepEqual(writerOf("Carry on.", "unsigned"), { sender: { by: "unknown", why: "script" } });
  for (const words of ["Carry on.", envelope(`claude:${id}`, "Stop.", { messageId })]) assert.deepEqual(writerOf(words, "mixed"), { sender: { by: "unknown", why: "mixed" } });
  assert.deepEqual(writerOf("Done.", "program"), { sender: { by: "program" } });
  assert.deepEqual(writerOf(`${script}\n\nCarry on.`, "unsigned"), { words: "Carry on.", sender: { by: "script", name: "nightly-check" } });
});

test("in a Codex session that a script started, a message with the id this app and Codex's terminal give is the user's", () => {
  const sent = codexItem(1, "UserMessage", "Carry on."), line = (value: object) => ({ at: 1, text: JSON.stringify(value) });
  const byId = { ...sent, payload: { ...sent.payload, item: { ...sent.payload.item, client_id: "r1" } } };
  const origin = (value: object, byScript: boolean) => { const [part] = codexDecoder(byScript)(line(value))!.parts; return part!.type === "user" ? part!.origin : assert.fail(); };
  assert.deepEqual([origin(sent, true), origin(byId, true), origin(sent, false)], ["unsigned", undefined, undefined]);
});

test("in Claude Code, a line that is not all the user's or all one session's names nobody, and what Claude Code wrote is its own", () => {
  const text = (value: string) => ({ type: "text", text: value }), sent = envelope(`codex:${id}`, "Stop.", { messageId });
  const origin = (content: unknown, more = {}) => { const [part] = claudeDecoder()({ at: 0, text: JSON.stringify(said(crypto.randomUUID(), 1, "user", content, more)) })!.parts; return part!.type === "user" ? part!.origin : assert.fail(); };
  // Every form in which another sender names itself, each with what the screen then says.
  for (const other of [sent, `${script}\n\nStop.`, "Another Claude session sent a message:\nStop."]) {
    for (const mixed of [[text("Go on."), text(other)], [text(other), text("Mine: stop now.")], [text(other), text(other)], `<user-prompt-submit-hook>x</user-prompt-submit-hook>\n${other}`, `<bash-stdout>x</bash-stdout>${other}`]) {
      assert.equal(origin(mixed), "mixed");
      assert.deepEqual(writerOf(typeof mixed === "string" ? mixed : mixed.map(({ text }) => text).join("\n"), "mixed"), { sender: { by: "unknown", why: "mixed" } });
    }
    assert.equal(origin(other), undefined);
  }
  for (const own of ["<bash-stdout>total 4</bash-stdout><bash-stderr></bash-stderr>", "[Request interrupted by user]", [text("[Request interrupted by user for tool use]")]]) assert.equal(origin(own), "program");
  for (const mine of ["<bash-input>ls</bash-input>", "Why [Request interrupted by user]?", "<bash-stdout>x</bash-stdout>What is this?"]) assert.equal(origin(mine), undefined);
  assert.equal(origin([text("Go on."), text("And this.")]), undefined);
  assert.equal(origin("Go on.", { origin: { kind: "human" } }), undefined);
  assert.equal(origin("A notice.", { origin: { kind: "channel" } }), "program");
});

function world({ roles = {}, titles = {}, fails = false, starter }: { roles?: Record<string, string>; titles?: Record<string, string>; fails?: boolean; starter?: string } = {}) {
  const asked: string[][] = [];
  const senders = createSenders({ mailbox: { sidesOf: (claims) => claims.map(({ session }) => roles[session] ?? session) }, startedBy: () => starter,
    projectName: async () => { if (fails) throw new Error("no"); return (project) => project.split("/").at(-1)!; },
    titles: async (agent, ids) => { asked.push(ids); if (fails) throw new Error("no"); return new Map(ids.flatMap((id) => { const title = titles[`${agent}:${id}`]; return title ? [[id, title]] : []; })); } });
  const block = (text: string, n = 0): Block => ({ kind: "user", id: `b${n}`, at: n, text });
  const sign = (texts: string[], before: number | null = 5) => senders.sign({ agent: "codex", id: messageId }, { blocks: texts.map(block), before });
  return { senders, asked, sign };
}
const from = (agent: Agent, body = "Hi") => envelope(`${agent}:${ids[agent]}`, body, { messageId });
const senderOf = (block: unknown) => (block as { sender: unknown }).sender;

test("a sender has its role's name, else its title, else its agent and short id, and opens only when it is found", async () => {
  const side = `claude:${id}`, conversation = { agent: "claude", id };
  const of = async (options: Parameters<typeof world>[0]) => senderOf((await world(options).sign([from("claude")]))[0]);
  const role = { [side]: roleSide("/srv/maps") }, titles = { [side]: "Draw the legend" };
  assert.deepEqual(await of({ roles: role, titles }), { by: "session", agent: "claude", name: "maps orchestrator", agentName: agentNames.claude, conversation });
  assert.deepEqual(await of({ titles }), { by: "session", agent: "claude", name: "Draw the legend", agentName: agentNames.claude, conversation });
  assert.deepEqual(await of({}), { by: "session", agent: "claude", name: `${agentNames.claude} session 11111111` });
  assert.deepEqual(await of({ roles: role, titles, fails: true }), { by: "session", agent: "claude", name: `${agentNames.claude} session 11111111` });
});

test("a page keeps each text as it was sent, names several senders and reads a title once", async () => {
  const { sign, asked } = world({ titles: { [`claude:${id}`]: "Maps" } }), texts = [from("claude"), "Mine.", from("opencode"), from("claude", "Again")];
  const signed = await sign(texts);
  assert.deepEqual(signed.map((block) => (block as { text: string }).text), texts);
  assert.deepEqual(signed.map((block) => (senderOf(block) as { name?: string }).name), ["Maps", undefined, `${agentNames.opencode} session ijABCDEF`, "Maps"]);
  assert.deepEqual(asked, [[ids.claude], [ids.opencode]]);
  // Each agent is asked once for all it lacks, however many senders a page names.
  const many = Array.from({ length: 40 }, () => crypto.randomUUID()), page = [from("claude"), ...many.flatMap((one) => [envelope(`claude:${one}`, "Hi", { messageId }), envelope(`codex:${one}`, "Hi", { messageId })])];
  await Promise.all([sign(page), sign(page)]);
  assert.deepEqual(asked.slice(2), [many, many]);
});

test("the first message of a session that another app started is that app's, and only where the page begins with it", async () => {
  const { sign } = world({ starter: "trail-board" });
  assert.deepEqual((await sign(["Fix this.", "Mine."], null)).map(senderOf), [{ by: "app", name: "trail-board" }, { by: "user" }]);
  assert.deepEqual((await sign(["Mine."])).map(senderOf), [{ by: "user" }]);
});

test("a message that waits is its sender's by the mailbox's word, and the user's without one", async () => {
  const queued = [{ requestId: "1", text: "Mine." }, { requestId: messageId, from: `claude:${id}`, text: "Look." }];
  assert.deepEqual((await world().senders.signQueue(queued)).map(({ sender, ...entry }) => [entry, sender.by]), [[queued[0], "user"], [queued[1], "session"]]);
  // This app's own text waits as its own, and a sender's line in the user's own message names nobody there.
  const others = [TEXTS.keep, from("claude"), `Look after the maps.\n\n${TEXTS.claim}`].map((text) => ({ requestId: "1", text }));
  assert.deepEqual((await world().senders.signQueue(others)).map(({ sender }) => sender.by), ["app", "user", "user"]);
});

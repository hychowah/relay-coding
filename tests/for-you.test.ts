import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationWaits } from "../src/agent-conversations.ts";
import type { Block } from "../src/blocks.ts";
import { createDecisions } from "../src/decisions.ts";
import { createForYou, type Undelivered } from "../src/for-you.ts";
import type { AskedQuestion } from "../src/mailbox-log.ts";
import { asksIn, closingQuestion } from "../src/session-asks.ts";
import type { GraphWaiting, Instead } from "../src/session-graph.ts";
import { ForYouChoices, SettledQuestions } from "../src/store.ts";

const minute = 60_000, start = Date.now() - 10 * 60 * minute;

/** Sessions that ask, and the list over them. Times are minutes after `start`. */
function world(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "for-you-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const waiting: GraphWaiting[] = [], away: GraphWaiting[] = [], questions: AskedQuestion[] = [], pages = new Map<string, any>(), waitsFor = new Map<string, string>();
  const state: { incomplete: boolean; messagesWaiting?: number; stuck?: boolean } = { incomplete: false }, aside: string[] = [], followUps: string[] = [], asked: string[] = [], quieted: string[] = [];
  const stands = new Map<string, object>(), cut = new Map<string, Instead>(); // a session's state and title, and which cannot get a message
  const undelivered: Undelivered[] = [], lead: { id?: string } = {};
  const decisions = createDecisions({ settled: new SettledQuestions(dir), queued: () => false,
    mailbox: { question: (id) => questions.find((question) => question.id === id) } });
  const known = () => [...new Set([...waiting.map(({ session }) => session), ...waitsFor.keys()])].filter((key) => !key.startsWith("orchestrator:"));
  const list = (store = new ForYouChoices(dir)) => createForYou({ quietly: async () => { throw new Error("Not read here"); }, decisions, store, undelivered: async () => undelivered,
    graph: async () => ({ ...(state.incomplete ? { incomplete: true } : {}), waiting: waiting.filter(({ kind, ...item }) => kind !== "question" || decisions.stands((item as any).id) !== "settled"), waitingHidden: new Map([["orchestrator:/srv/hidden", away]]),
      projects: [{ key: "orchestrator:/srv/one", name: "One", messagesWaiting: state.messagesWaiting, ...(lead.id ? { orchestrator: { key: "orchestrator:/srv/one", conversation: { agent: "claude", id: lead.id }, status: "idle", instead: cut.get("orchestrator:/srv/one") } } : {}), sessions: known().map((key) => ({ key, ...stands.get(key), instead: cut.get(key), conversation: { agent: key.split(":")[0], id: key.split(":")[1] }, waitsFor: waitsFor.get(key) })) }],
      quiet: [],
      workspaces: [{ key: "orchestrator:/srv/one" }, { key: "orchestrator:/srv/hidden", hidden: true }] }) as any,
    wordsOf: async ({ agent, id }) => pages.get(`${agent}:${id}`), mailbox: { read: () => ({ questions }) as any },
    notWaiting: (_, id) => { aside.push(id); }, answered: (_, id) => { aside.push(id); }, dismissFollowUp: async (_, id) => { followUps.push(id); }, dismissAsk: async ({ id }) => { asked.push(id); return undefined; }, settleQuiet: (id) => { quieted.push(id); }, askQuiet: async (id) => { quieted.push(`${id} again`); return state.stuck ? "stuck" : undefined; } });
  const forYou = list();
  const of = (key: string) => ({ agent: key.split(":")[0] as "claude", id: key.split(":")[1]! });
  return { stands, cut, undelivered, lead, waiting, away, questions, waitsFor, state, aside, followUps, asked, quieted, decisions, forYou, list, of, pages, dir,
    session: (agent = "claude") => `${agent}:${randomUUID()}`,
    question(session: string, at: number, text: string) {
      const id = randomUUID();
      questions.push({ id, session, at: start + at * minute, text, choices: [] });
      waiting.push({ kind: "question", session, at: start + at * minute, id, text, choices: [], laterMessages: 0 });
      return id;
    },
    /** A session whose own conversation asks: its latest reply, or what `page` adds. `userAt`: when the user last wrote. */
    asks(session: string, at: number, { reply = "Shall I go on?", userAt = 0, blocks = [], waits, activity = { status: "idle", asking: true, asked: "a".repeat(64) } }: { reply?: string; userAt?: number; blocks?: Block[]; waits?: ConversationWaits; activity?: object } = {}, into = waiting) {
      into.push({ kind: "request", session, at: start + at * minute, conversation: of(session) });
      pages.set(session, { listed: { replyRevision: at, lastEntryAt: start + at * minute, lastReply: reply, activity }, page: { waits, blocks: [{ kind: "user", text: "Do it", at: start + userAt * minute }, { kind: "agent", id: `r${at}`, text: reply }, ...blocks] } });
    },
    /** Sessions of one project are quiet, and its orchestrator gave no answer, or with `asked` false there is none. */
    stop(sessions: string[], at: number, { title = "A change", into = waiting, asked = true }: { title?: string; into?: GraphWaiting[]; asked?: boolean } = {}) {
      const id = randomUUID();
      into.push({ kind: "stopped", session: "orchestrator:/srv/one", at: start + at * minute, id, ...(asked ? { asked: start, again: true as const } : { cutOff: true as const }), sessions: sessions.map((key) => ({ key, title, since: start })) });
      return id;
    },
    read: async () => (await forYou.read()).forYou,
    kinds: async () => (await forYou.read()).forYou.decisions.map(({ kind }) => kind) };
}
const approval = (requestId: string, title = "Run command"): Block => ({ kind: "step", tone: "command", title, detail: "npm test", output: null, state: "pending", at: start, approval: { requestId, state: "pending" } }) as any;

test("what blocks other work comes first, then the oldest, then what the user put off, in that order", async (t) => {
  const w = world(t), [old, young, blocks, stopped] = [w.session(), w.session(), w.session(), w.session()];
  w.question(young, 60, "Young?"); w.question(old, 10, "Old?"); w.stop([stopped], 30, { title: "A".repeat(500) }); w.question(blocks, 90, "Blocks?");
  w.waitsFor.set(w.session(), blocks);
  const says = async () => (await w.read()).decisions.map(({ says }) => says.slice(0, 7));
  assert.deepEqual(await says(), ["Blocks?", "Old?", "“AAAAAA", "Young?"]);
  const { decisions, count } = await w.read();
  assert.deepEqual([count, decisions[0]!.blocks, decisions[2]!.says.length < 140], [4, true, true], "a title can be a whole prompt");
  await w.forYou.later(decisions[0]!.id);
  await new Promise((done) => setTimeout(done, 5));
  await w.forYou.later(decisions[1]!.id);
  assert.deepEqual(await says(), ["“AAAAAA", "Young?", "Blocks?", "Old?"]);
  assert.equal((await w.read()).count, 4, "what waits for later still waits");
  assert.deepEqual((await w.list().read()).forYou.decisions.map(({ says }) => says.slice(0, 7)), ["“AAAAAA", "Young?", "Blocks?", "Old?"], "also after a restart");
});

test("a decision has a reference that stays with it and gives away no folder", async (t) => {
  const w = world(t), one = w.session(), lead = "orchestrator:/srv/one";
  w.lead.id = randomUUID();
  w.waiting.push({ kind: "request", session: lead, at: start + 30 * minute, conversation: { agent: "claude", id: w.lead.id } });
  const stop = w.stop([one], 20); w.question(one, 10, "Which?");
  const refs = async () => (await w.read()).decisions.map(({ id, ref }) => [id, ref] as const), found = await refs();
  const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
  assert.deepEqual(found.map(([id, ref]) => [id, ref]), [[found[0]![0], digest(found[0]![0])], [stop, digest(stop)], [`${lead}:unread:${start + 30 * minute}`, digest(`claude:${w.lead.id}:unread:${start + 30 * minute}`)]]);
  assert.deepEqual((await w.list().read()).forYou.decisions.map(({ ref }) => ref), found.map(([, ref]) => ref), "also after a restart");
});

test("a mailbox question and the reply of the same turn are one matter; pairs that only look alike are not", async (t) => {
  const w = world(t), same = w.session(), other = w.session(), earlier = w.session(), twice = w.session();
  // Written in the reply too, in the turn that asked.
  w.question(same, 20, "May I use the small package? It has no dependencies.");
  w.asks(same, 21, { reply: "The search is ready.\n\n**May I use the small package?**", userAt: 10 });
  assert.deepEqual((await w.read()).decisions.map((one) => [one.kind, "also" in one]), [["question", false]]);
  // The same words in another session are another matter.
  w.asks(other, 22, { reply: "May I use the small package?", userAt: 10 });
  assert.deepEqual(await w.kinds(), ["question", "reply"]);
  // A question from before the user last wrote, and a reply that asks something new.
  w.question(earlier, 5, "Which colour?");
  w.asks(earlier, 23, { reply: "Which colour?", userAt: 15 });
  assert.equal((await w.read()).decisions.filter(({ session }) => session === earlier).length, 2);
  // Two questions of one session stay two, in the same words as well, and a reply that asks more shows at the newest.
  w.question(twice, 30, "Which name?"); w.question(twice, 31, "Which name?");
  w.asks(twice, 32, { reply: "Which name? And may I delete the old one?", userAt: 10 });
  const two = (await w.read()).decisions.filter(({ session }) => session === twice);
  assert.deepEqual(two.map((one) => [one.kind, (one as any).also]), [["question", undefined], ["question", "And may I delete the old one?"]]);
});

test("after a turn too long to read back to the user's message, what the reply asks still shows, with the turn's question", async (t) => {
  const w = world(t), long = w.session();
  w.question(long, 20, "Which colour?");
  w.asks(long, 90, { reply: "May I delete the old one?" });
  const { page } = w.pages.get(long);
  page.blocks = page.blocks.filter(({ kind }: Block) => kind !== "user");
  assert.deepEqual((await w.read()).decisions.map((one) => [one.kind, (one as any).also]), [["question", "May I delete the old one?"]]);
});

test("a question listed as a need of another project, or answered beside an open one, hides no other question of the reply", async (t) => {
  const w = world(t), needs = w.session(), two = w.session();
  // The graph leaves such a question out, because the need of the other project shows for it.
  const cover = (session: string, text: string) => { const id = w.question(session, 20, text); w.waiting.splice(w.waiting.findIndex((item: any) => item.id === id), 1); };
  cover(needs, "Its schema must change.");
  w.asks(needs, 21, { reply: "May I delete the old table?", userAt: 10 });
  assert.deepEqual(await w.kinds(), ["reply"]);
  w.pages.get(needs).page.blocks.at(-1).text = "Its schema must change.";
  assert.deepEqual(await w.kinds(), [], "in the same words it is the need, listed once");
  // The newest is answered and the older one stays: the reply's words show with that.
  w.waiting.length = 0;
  w.question(two, 30, "Which name?");
  const newest = w.question(two, 31, "Which size?");
  w.asks(two, 32, { reply: "And may I delete the old one?", userAt: 10 });
  assert.ok("sent" in await w.decisions.answer(newest, w.of(two), randomUUID(), async (delivered) => { delivered(); return {}; }));
  assert.deepEqual((await w.read()).decisions.map((one) => [one.says, (one as any).also]), [["Which name?", "And may I delete the old one?"]]);
});

test("a prompt that only the agent's program shows is another one after another step, though no reply came between", async (t) => {
  const w = world(t), one = w.session(), activity = { status: "blocked", asking: false };
  w.asks(one, 20, { reply: "Running the tests.", activity, waits: { prompt: { reason: "permission: npm test" } } });
  const [first] = (await w.read()).decisions;
  assert.equal(await w.forYou.dismiss(first!.id), undefined);
  assert.deepEqual(await w.kinds(), []);
  const page = w.pages.get(one);
  page.listed.lastEntryAt += minute;
  page.page.waits.prompt.reason = "permission: rm -r build";
  assert.deepEqual((await w.read()).decisions.map(({ kind, says }) => [kind, says]), [["prompt", "permission: rm -r build"]]);
});

test("a question settled in the turn hides a later question of a reply only while its own answer arrives", async (t) => {
  const w = world(t), one = w.session(), first = w.question(one, 20, "Which name?");
  w.asks(one, 21, { reply: "Which name?", userAt: 10 });
  assert.deepEqual(await w.forYou.answer(first, w.of(one), "r", async (delivered) => { delivered(); return "ok"; }), { sent: "ok" });
  assert.deepEqual(await w.kinds(), [], "the reply is not a new matter while the transcript does not show the answer yet");
  const two = w.session(), second = w.question(two, 20, "Which colour?");
  w.asks(two, 21, { reply: "Which colour?", userAt: 10 });
  assert.equal(await w.forYou.dismiss(second), undefined);
  assert.deepEqual(w.aside, ["a".repeat(64)], "the reply that asked the same is set aside with it");
  w.asks(two, 40, { reply: "May I delete it?", userAt: 10 });
  assert.ok((await w.read()).decisions.some(({ says }) => says === "May I delete it?"));
});

test("each request of a session is a decision of its own, and another request is another decision", async (t) => {
  const w = world(t), codex = w.session("codex"), claude = w.session();
  w.asks(codex, 10, { blocks: [approval("one"), approval("two", "Edit files")], activity: { status: "waiting", asking: true } });
  w.asks(claude, 11, { waits: { permissionRequest: { requestId: "three", tool: "Bash", input: "{}" } }, activity: { status: "blocked" } });
  const first = (await w.read()).decisions;
  assert.deepEqual(first.map(({ kind, says }) => [kind, says]), [["approval", "Codex asks to run command"], ["approval", "Codex asks to edit files"], ["approval", "Claude Code asks to use Bash"]]);
  assert.equal(await w.forYou.dismiss(first[2]!.id), undefined);
  assert.equal((await w.read()).count, 2);
  w.pages.get(claude).page.waits.permissionRequest = { requestId: "four", tool: "Bash", input: "{}" };
  assert.equal((await w.read()).count, 3, "what was dismissed is that request alone");
  // Several questions at once, one, and a prompt only the agent's own program can say.
  w.pages.get(claude).page.waits = { prompt: { reason: "Pick", group: { id: "g", questions: [{ id: "g1", text: "Red?", options: [{ label: "Yes" }] }, { id: "g2", text: "Blue?", options: [] }] } } };
  assert.equal((await w.read()).decisions.at(-1)!.says, "Claude Code has 2 questions");
  w.pages.get(claude).page.waits = { prompt: { reason: "Trust this folder" } };
  assert.deepEqual((({ kind, says }) => [kind, says])((await w.read()).decisions.at(-1)!), ["prompt", "Trust this folder"]);
  w.pages.delete(claude);
  assert.equal((await w.read()).decisions.at(-1)!.says, "What it asks could not be read just now", "it stays in the list");
});

test("Dismiss does for each source what its card did, and any later state shows again", async (t) => {
  const w = world(t), reply = w.session(), codex = w.session("codex"), needs = w.session();
  w.asks(reply, 1);
  const stop = w.stop([w.session()], 2);
  w.asks(codex, 3, { blocks: [{ ...approval("f"), approval: { requestId: "f", state: "pending", followUp: { id: "f", text: "Blue?", options: [] } } } as any], activity: { status: "idle", asking: true } });
  w.waiting.push({ kind: "project", session: needs, at: start + 4 * minute, ask: { id: "ask", rev: 2, why: "Its schema must change." } as any });
  w.waiting.push({ kind: "handover", session: "orchestrator:/srv/one", at: start + 5 * minute, id: "t", rev: 1 });
  const { decisions } = await w.read();
  assert.deepEqual(decisions.map(({ kind, id }) => [kind, id.split(":").slice(-1)[0]]), [["reply", "a".repeat(64)], ["stopped", stop], ["follow-up", "f"], ["project", "2"], ["handover", "1"]]);
  for (const { id } of decisions) assert.equal(await w.forYou.dismiss(id), undefined);
  assert.deepEqual([w.aside, w.followUps, w.asked, w.quieted], [["a".repeat(64)], ["f"], ["ask"], [stop]]);
  assert.deepEqual(await w.kinds(), ["reply", "stopped", "follow-up", "project"], "those four end in their own records, which stand still here");
  assert.deepEqual(await w.forYou.dismiss("claude:x:gone"), { refused: "gone" });
  (w.waiting.at(-1) as any).rev = 2;
  assert.deepEqual((await w.read()).decisions.map(({ kind }) => kind).filter((kind) => kind === "handover"), ["handover"]);
});

test("a decision takes one message from all pages, for its own session, and only while it stands", async (t) => {
  const w = world(t), one = w.session(), other = w.session();
  w.asks(one, 1); w.asks(other, 2);
  const [reply, next] = (await w.read()).decisions;
  let sends = 0, arrive = () => {};
  const send = async (delivered: () => void) => { sends++; await new Promise<void>((done) => { arrive = done; }); delivered(); return "ok"; };
  const first = w.forYou.answer(next!.id, w.of(other), "r1", send);
  while (!sends) await new Promise(setImmediate);
  assert.deepEqual(await w.forYou.answer(next!.id, w.of(other), "r2", send), { refused: "answering" }, "a second tab");
  assert.deepEqual((await w.read()).count, 1);
  arrive();
  assert.deepEqual(await first, { sent: "ok" });
  assert.deepEqual(await w.forYou.answer(next!.id, w.of(other), "r3", send), { refused: "answering" }, "it has the message, and has not shown yet that it goes on");
  assert.deepEqual(await w.forYou.answer(reply!.id, w.of(other), "r4", send), { refused: "gone" }, "another session's");
  assert.deepEqual(await w.forYou.answer(reply!.id, w.of(one), "r5", async () => "failed"), { sent: "failed" });
  assert.equal((await w.read()).count, 1, "a send that failed leaves it open");
  w.waiting.length = 0;
  assert.deepEqual(await w.forYou.answer(reply!.id, w.of(one), "r6", send), { refused: "gone" });
  assert.equal(sends, 1);
});

test("a hidden workspace's number comes from the same list, and nobody counts while the mailbox cannot be read", async (t) => {
  const w = world(t), there = w.session();
  w.asks(there, 1, { blocks: [approval("one"), approval("two")], activity: { status: "waiting", asking: true } }, w.away);
  w.stop([w.session()], 2, { title: "Hidden", into: w.away });
  const { forYou, workspaces } = await w.forYou.read();
  assert.deepEqual([forYou, workspaces.map(({ waiting }) => waiting)], [{ decisions: [], count: 0 }, [undefined, 3]]);
  assert.deepEqual(await w.forYou.dismiss(`${there}:one`), { refused: "gone" }, "what does not show cannot be pressed");
  w.state.incomplete = true;
  assert.deepEqual([await w.read(), await w.forYou.later("x:y")], [{ decisions: [] }, { refused: "unreadable" }]);
});

test("a file of choices that cannot be read counts as none", (t) => {
  const w = world(t);
  for (const text of ["{", "null", '{"later":{"a":"x"},"dismissed":[]}', '{"later":{},"dismissed":[1]}']) {
    writeFileSync(join(w.dir, "for-you.json"), text);
    const { later, dismissed } = new ForYouChoices(w.dir);
    assert.deepEqual([later.size, dismissed.size], [0, 0], text);
  }
  // Whether new ones show is on until the user turns it off, which a later choice keeps.
  const choices = new ForYouChoices(w.dir);
  assert.equal(choices.tells, true);
  choices.tell(false);
  choices.dismiss("x:y");
  assert.equal(new ForYouChoices(w.dir).tells, false);
});

test("the question at the end of a reply is its last sentence, and never empty", () => {
  for (const [text, says] of [["Done. Which one?", "Which one?"], ["1. **Use `a`?**\n\n", "Use a?"], ["See [the plan](https://example.com/a?b). Go?", "Go?"], ["Which of\nthese?", "these?"]])
    assert.equal(closingQuestion(text!), says);
  const { asks } = asksIn({ listed: { replyRevision: 1, lastReply: "", activity: { status: "idle", asking: true } }, page: { blocks: [] } } as any, "Codex");
  assert.deepEqual(asks.map(({ kind, text }) => [kind, text]), [["reply", "It asks you something"]]);
});

/** Presses an answer to the decision `id`, and keeps who got it. */
function presses(w: ReturnType<typeof world>) {
  const sent: string[] = [];
  return { sent, press: (id: string, asker: { agent: "claude"; id: string }, to?: { agent: "claude"; id: string }) =>
    w.forYou.answer(id, asker, randomUUID(), async (delivered) => { delivered(); sent.push((to ?? asker).id); return "ok"; }, to) };
}
const toLead = (id: string): Instead => ({ why: "folder-gone", to: { conversation: { agent: "claude", id }, title: "One orchestrator", status: "idle" } });

test("the answer to a question or a reply of a session that is cut off goes to the lead the user saw, and settles both", async (t) => {
  const w = world(t), one = w.session(), two = w.session(), lead = { agent: "claude" as const, id: randomUUID() }, next = { agent: "claude" as const, id: randomUUID() }, { sent, press } = presses(w);
  w.lead.id = lead.id;
  const question = w.question(one, 5, "Which layout?");
  w.asks(one, 6); w.asks(two, 7);
  const decisions = async () => (await w.read()).decisions, reply = (await decisions()).find(({ kind, session }) => kind === "reply" && session === two)!.id;
  for (const [id, session] of [[question, one], [reply, two]] as const) {
    const asker = w.of(session);
    assert.deepEqual(await press(id, asker, lead), { refused: "moved" }, "its session can answer it");
    w.cut.set(session, { why: "folder-gone" });
    assert.deepEqual((await decisions()).find((decision) => decision.id === id)!.instead, { why: "folder-gone" });
    assert.deepEqual([await press(id, asker), await press(id, asker, lead)], [{ refused: "moved" }, { refused: "moved" }], "nobody can");
    w.cut.set(session, toLead(next.id));
    assert.deepEqual(await press(id, asker, lead), { refused: "moved" }, "the role moved since the user looked");
    assert.deepEqual(await press(id, asker, next), { sent: "ok" });
  }
  assert.deepEqual([sent, w.aside], [[next.id, next.id], ["a".repeat(64), "a".repeat(64)]]);
  assert.deepEqual(await press(question, w.of(one), next), { refused: "settled" });
});

test("quiet sessions of a project are one matter, which no message answers and only a press asks about again", async (t) => {
  const w = world(t), [one, two] = [w.session(), w.session()], { sent, press } = presses(w);
  w.stop([one, two], 20);
  w.stop([one], 21); w.stop([one], 22, { asked: false }); w.stop([one, two], 23, { asked: false });
  const { decisions } = await w.read(), [card, , cut] = decisions;
  assert.deepEqual(decisions.map(({ says }) => says), ["2 sessions are quiet, and the orchestrator did not answer", "“A change” is quiet, and the orchestrator did not answer", "“A change” was cut off", "2 sessions were cut off"]);
  assert.deepEqual([card!.session, (card as any).sessions.map(({ key }: any) => key), card!.instead, (await w.read()).count], ["orchestrator:/srv/one", [one, two], undefined, 4]);
  for (const session of [one, two]) assert.deepEqual(await press(card!.id, w.of(session)), { refused: "gone" });
  assert.deepEqual([await w.forYou.askAgain(card!.id), await w.forYou.askAgain(cut!.id), await w.forYou.askAgain("gone"), sent, w.quieted], [undefined, { refused: "gone" }, { refused: "gone" }, [], [`${card!.id} again`]]);
  w.state.stuck = true;
  assert.deepEqual([await w.forYou.askAgain(card!.id), (await w.read()).decisions[0]!.id], [{ refused: "stuck" }, card!.id]);
  w.cut.set(one, { why: "folder-gone" });
  w.state.messagesWaiting = 1;
  assert.deepEqual((await w.read()).decisions.map(({ blocks }) => blocks), [undefined, undefined, undefined, undefined], "messages that wait for an orchestrator wait for none of them");
  w.waitsFor.set(w.session(), two);
  const [first] = (await w.read()).decisions;
  assert.deepEqual([first!.blocks, first!.instead], [true, undefined], "another session waits for one of them");
});

test("messages for a session that is gone are one matter, which says when the first may have arrived and cannot be dismissed", async (t) => {
  const { undelivered, forYou } = world(t), sender = { by: "session" as const, name: "Claude Code session 11111111" };
  undelivered.push({ session: "opencode:ses_1", at: 5, archived: false, unsure: true, queued: [{ requestId: "m1", sender, text: "Look." }] });
  const { decisions: [card, ...others], count } = (await forYou.read()).forYou;
  assert.deepEqual([card!.kind, card!.at, card!.says, others, count], ["undelivered", 5, "A message cannot reach an OpenCode session, which is no longer in OpenCode", [], 1]);
  assert.match((card as { reason: string }).reason, /The first message may have arrived before that\./);
  assert.deepEqual([await forYou.dismiss(card!.id), (await forYou.read()).forYou.count], [{ refused: "gone" }, 1]);
});

test("two needs of a session in the same words are two decisions, each with a reference of its own", async (t) => {
  const w = world(t), needs = w.session(), need = (id: string) => ({ kind: "project", session: needs, at: start, ask: { id, rev: 0, why: "Its route must change." } as any }) as GraphWaiting;
  w.waiting.push(need("one"), need("two"));
  const refs = (await w.read()).decisions.map(({ ref }) => ref);
  assert.equal(new Set(refs).size, 2);
  assert.deepEqual((await w.read()).decisions.map(({ ref }) => ref), refs);
});

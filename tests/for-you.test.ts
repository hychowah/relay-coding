import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ConversationWaits } from "../src/agent-conversations.ts";
import type { Block } from "../src/blocks.ts";
import { createDecisions } from "../src/decisions.ts";
import { createForYou, type Undelivered } from "../src/for-you.ts";
import type { ShownNotes } from "../src/assistant-notes.ts";
import type { Explained, Quoted } from "../src/assistant-report.ts";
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
  const state = { incomplete: false }, aside: string[] = [], followUps: string[] = [], asked: string[] = [], present: string[] = [], matters: Quoted[] = [];
  const stands = new Map<string, object>(), cut = new Map<string, Instead>(); // a session's state and title, and which cannot get a message
  const undelivered: Undelivered[] = [], lead: { id?: string } = {}, unsaved = { settle: false };
  const notes: ShownNotes = { projects: {}, accounts: {}, explained: {}, found: [] };
  const decisions = createDecisions({ settled: new SettledQuestions(dir), queued: () => false,
    mailbox: { question: (id) => questions.find((question) => question.id === id) } });
  const known = () => [...new Set([...waiting.map(({ session }) => session), ...waitsFor.keys(), ...present])].filter((key) => !key.startsWith("orchestrator:"));
  const list = (store = new ForYouChoices(dir)) => createForYou({ decisions, store, undelivered: () => undelivered,
    graph: async () => ({ ...(state.incomplete ? { incomplete: true } : {}), waiting: waiting.filter(({ kind, ...item }) => kind !== "question" || decisions.stands((item as any).id) !== "settled"), waitingHidden: new Map([["orchestrator:/srv/hidden", away]]),
      projects: [{ key: "orchestrator:/srv/one", name: "One", ...(lead.id ? { orchestrator: { key: "orchestrator:/srv/one", conversation: { agent: "claude", id: lead.id }, status: "idle", instead: cut.get("orchestrator:/srv/one") } } : {}), sessions: known().map((key) => ({ key, ...stands.get(key), instead: cut.get(key), conversation: { agent: key.split(":")[0], id: key.split(":")[1] }, waitsFor: waitsFor.get(key) })) }],
      quiet: [],
      workspaces: [{ key: "orchestrator:/srv/one" }, { key: "orchestrator:/srv/hidden", hidden: true }] }) as any,
    read: async ({ agent, id }) => pages.get(`${agent}:${id}`), mailbox: { read: () => ({ questions }) as any },
    notWaiting: (_, id) => { aside.push(id); }, answered: (_, id) => { aside.push(id); }, dismissFollowUp: async (_, id) => { followUps.push(id); }, dismissAsk: async ({ id }) => { asked.push(id); return undefined; },
    notes: async () => ({ ...notes, found: notes.found.filter(({ quote }) => !matters.some((one) => one.quote === quote)) }), settle: (some) => { if (unsaved.settle) throw new Error("The disk is full"); matters.push(...some); } });
  const forYou = list();
  const of = (key: string) => ({ agent: key.split(":")[0] as "claude", id: key.split(":")[1]! });
  return { present, stands, cut, undelivered, lead, unsaved, notes, matters, waiting, away, questions, waitsFor, state, aside, followUps, asked, decisions, forYou, list, of, pages, dir,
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
    stop(session: string, at: number, title = "A change", into = waiting) { into.push({ kind: "halted", session, at: start + at * minute, title, replyRevision: at }); },
    /** The assistant found `quote` in a text of the session, in a check `at`. `userAt`: when the user last wrote there, if its conversation can be read. */
    finds(session: string, quote: string, { at = 50, source = `message:${notes.found.length}`, userAt }: { at?: number; source?: string; userAt?: number } = {}) {
      present.push(session);
      if (userAt !== undefined && !pages.has(session)) pages.set(session, { listed: { replyRevision: 1, activity: { status: "idle" } }, page: { blocks: [{ kind: "user", text: "Do it", at: start + userAt * minute }] } });
      const id = `found:${notes.found.length}`;
      notes.found.push({ id, source, quote, kind: "message", session, conversation: of(session), at: start + minute, text: `Well. ${quote} So.`, about: [session], checked: start + at * minute, told: [], explained: { ask: `Found ${id}?`, why: "Because.", leads: [null, null], answers: ["Yes", "No"] } });
      return id;
    },
    read: async () => (await forYou.read()).forYou,
    kinds: async () => (await forYou.read()).forYou.decisions.map(({ kind }) => kind) };
}
const approval = (requestId: string, title = "Run command"): Block => ({ kind: "step", tone: "command", title, detail: "npm test", output: null, state: "pending", at: start, approval: { requestId, state: "pending" } }) as any;

test("what blocks other work comes first, then the oldest, then what the user put off, in that order", async (t) => {
  const w = world(t), [old, young, blocks, stopped] = [w.session(), w.session(), w.session(), w.session()];
  w.question(young, 60, "Young?"); w.question(old, 10, "Old?"); w.stop(stopped, 30, "A".repeat(500)); w.question(blocks, 90, "Blocks?");
  w.waitsFor.set(w.session(), blocks);
  const says = async () => (await w.read()).decisions.map(({ says }) => says.slice(0, 7));
  assert.deepEqual(await says(), ["Blocks?", "Old?", "Go on w", "Young?"]);
  const { decisions, count } = await w.read();
  assert.deepEqual([count, decisions[0]!.blocks, decisions[2]!.says.length < 110], [4, true, true], "a title can be a whole prompt");
  await w.forYou.later(decisions[0]!.id);
  await new Promise((done) => setTimeout(done, 5));
  await w.forYou.later(decisions[1]!.id);
  assert.deepEqual(await says(), ["Go on w", "Young?", "Blocks?", "Old?"]);
  assert.equal((await w.read()).count, 4, "what waits for later still waits");
  assert.deepEqual((await w.list().read()).forYou.decisions.map(({ says }) => says.slice(0, 7)), ["Go on w", "Young?", "Blocks?", "Old?"], "also after a restart");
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
  w.pages.get(claude).page.waits = { prompt: { reason: "Pick", group: { id: "g", questions: [{}, {}] } } };
  assert.equal((await w.read()).decisions.at(-1)!.says, "Claude Code has 2 questions");
  w.pages.get(claude).page.waits = { prompt: { reason: "Trust this folder" } };
  assert.deepEqual((({ kind, says }) => [kind, says])((await w.read()).decisions.at(-1)!), ["prompt", "Trust this folder"]);
  w.pages.delete(claude);
  assert.equal((await w.read()).decisions.at(-1)!.says, "What it asks could not be read just now", "it stays in the list");
});

test("Dismiss does for each source what its card did, and any later state shows again", async (t) => {
  const w = world(t), reply = w.session(), stopped = w.session(), codex = w.session("codex"), needs = w.session();
  w.asks(reply, 1); w.stop(stopped, 2);
  w.asks(codex, 3, { blocks: [{ ...approval("f"), approval: { requestId: "f", state: "pending", followUp: { id: "f", text: "Blue?", options: [] } } } as any], activity: { status: "idle", asking: true } });
  w.waiting.push({ kind: "project", session: needs, at: start + 4 * minute, ask: { id: "ask", rev: 2, why: "Its schema must change." } as any });
  w.waiting.push({ kind: "handover", session: "orchestrator:/srv/one", at: start + 5 * minute, id: "t", rev: 1 });
  const { decisions } = await w.read();
  assert.deepEqual(decisions.map(({ kind, id }) => [kind, id.split(":").slice(-1)[0]]), [["reply", "a".repeat(64)], ["stopped", "2"], ["follow-up", "f"], ["project", "2"], ["handover", "1"]]);
  for (const { id } of decisions) assert.equal(await w.forYou.dismiss(id), undefined);
  assert.deepEqual([w.aside, w.followUps, w.asked], [["a".repeat(64)], ["f"], ["ask"]]);
  assert.deepEqual(await w.kinds(), ["reply", "follow-up", "project"], "those three end in the session's own records, which stand still here");
  assert.deepEqual(await w.forYou.dismiss("claude:x:gone"), { refused: "gone" });
  (w.waiting[1] as any).replyRevision = 9;
  (w.waiting.at(-1) as any).rev = 2;
  assert.deepEqual((await w.read()).decisions.map(({ kind }) => kind).filter((kind) => kind === "stopped" || kind === "handover"), ["stopped", "handover"]);
});

test("a decision takes one message from all pages, for its own session, and only while it stands", async (t) => {
  const w = world(t), one = w.session(), stopped = w.session();
  w.asks(one, 1); w.stop(stopped, 2);
  const [reply, stop] = (await w.read()).decisions;
  let sends = 0, arrive = () => {};
  const send = async (delivered: () => void) => { sends++; await new Promise<void>((done) => { arrive = done; }); delivered(); return "ok"; };
  const first = w.forYou.answer(stop!.id, w.of(stopped), "r1", send);
  while (!sends) await new Promise(setImmediate);
  assert.deepEqual(await w.forYou.answer(stop!.id, w.of(stopped), "r2", send), { refused: "answering" }, "a second tab");
  assert.deepEqual((await w.read()).count, 1);
  arrive();
  assert.deepEqual(await first, { sent: "ok" });
  assert.deepEqual(await w.forYou.answer(stop!.id, w.of(stopped), "r3", send), { refused: "answering" }, "it has the message, and has not shown yet that it goes on");
  assert.deepEqual(await w.forYou.answer(reply!.id, w.of(stopped), "r4", send), { refused: "gone" }, "another session's");
  assert.deepEqual(await w.forYou.answer(reply!.id, w.of(one), "r5", async () => "failed"), { sent: "failed" });
  assert.equal((await w.read()).count, 1, "a send that failed leaves it open");
  w.waiting.length = 0;
  assert.deepEqual(await w.forYou.answer(reply!.id, w.of(one), "r6", send), { refused: "gone" });
  assert.equal(sends, 1);
});

test("a hidden workspace's number comes from the same list, and nobody counts while the mailbox cannot be read", async (t) => {
  const w = world(t), there = w.session();
  w.asks(there, 1, { blocks: [approval("one"), approval("two")], activity: { status: "waiting", asking: true } }, w.away);
  w.stop(w.session(), 2, "Hidden", w.away);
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

test("what the assistant found is one matter with a question, a reply or a need in the same words, and with nothing that only looks alike", async (t) => {
  const w = world(t), asks = w.session(), replies = w.session(), other = w.session();
  w.question(asks, 20, "May I use the small package? It has no dependencies.");
  w.asks(replies, 21, { reply: "Both parts are done. I left the old folder. Shall I delete the old folder too?", userAt: 10 });
  const known = await w.kinds();
  w.finds(asks, "May I use the small package?"); // its own words again
  w.finds(asks, "I asked: May I use the small package? It has no dependencies. Please tell me."); // the question inside a longer text
  w.finds(replies, "I left the old folder.", { source: `reply:${replies}:r21` }); // from the very reply that asks
  w.finds(replies, "Shall I delete the old folder too?", { source: "message:x" }); // the same, told to another session
  assert.deepEqual(await w.kinds(), known);
  assert.equal((await w.read()).count, 2);
  // Alike, and not the same.
  const others = [w.finds(other, "May I use the small package?"), w.finds(asks, "May I use the large package?"), w.finds(asks, "Which package?"), w.finds(replies, "Shall I delete the new folder too?")];
  const { decisions, count } = await w.read();
  assert.deepEqual(decisions.filter(({ kind }) => kind === "found").map(({ id }) => id).sort(), others.sort());
  assert.equal(count, 6);
  w.stands.set(other, { kept: true });
  assert.equal((await w.read()).count, 5, "what was found in a session leaves with it, also when it stays as one of its project's newest");
});

test("a finding does not come back with a question or reply the user just settled, and waits for the next check once they wrote", async (t) => {
  const w = world(t), asks = w.session(), replies = w.session(), wrote = w.session();
  const question = w.question(asks, 20, "May I use the small package?");
  w.finds(asks, "May I use the small package?");
  w.asks(replies, 21, { reply: "It is done. Shall I delete the old folder?", userAt: 10 });
  w.finds(replies, "Shall I delete the old folder?");
  assert.deepEqual(await w.kinds(), ["question", "reply"]);
  await w.forYou.dismiss(question);
  assert.deepEqual(await w.kinds(), ["reply"], "the question is settled, and so is what repeats it");
  const [reply] = (await w.read()).decisions;
  await w.forYou.dismiss(reply!.id);
  w.waiting.length = 0;
  assert.deepEqual(await w.kinds(), []);
  assert.ok(w.matters.some(({ source, quote }) => source === `reply:${replies}:r21` && quote === "Shall I delete the old folder?"), "nor does a later check find that reply again");
  // The user wrote there after the check that found it: nobody knows yet whether it still holds.
  const found = w.finds(wrote, "Is the parser done now?", { at: 50, userAt: 60 });
  assert.deepEqual(await w.kinds(), []);
  const unanswered = () => w.forYou.unanswered(w.notes.found).some(({ id }) => id === found);
  assert.equal(unanswered(), false, "so it holds its project on the graph no longer");
  w.present.length = 0;
  await w.read();
  assert.equal(unanswered(), false, "also once its project left the graph");
  w.present.push(wrote);
  w.notes.found.at(-1)!.checked = start + 70 * minute;
  assert.deepEqual((await w.read()).decisions.map(({ id }) => id), [found]);
});

test("an answer to what the assistant found goes to its own session, once, and settles it", async (t) => {
  const w = world(t), session = w.session(), sent: string[] = [], found = w.finds(session, "Is the parser done now?"), send = (how: string) => async (delivered: () => void) => { sent.push(how); if (how !== "fails") delivered(); return how; };
  assert.deepEqual(await w.forYou.answer(found, w.of(w.session()), "r0", send("wrong")), { refused: "moved" });
  assert.deepEqual(await w.forYou.answer(found, w.of(session), "r1", send("fails")), { sent: "fails" });
  assert.equal((await w.read()).count, 1, "it stays open after a send that failed");
  const both = await Promise.all([w.forYou.answer(found, w.of(session), "r2", send("one")), w.forYou.answer(found, w.of(session), "r3", send("two"))]);
  assert.deepEqual([both.filter((one) => "sent" in one).length, sent, (await w.read()).count], [1, ["fails", "one"], 0]);
  // Dismiss sends nothing, and Later puts it last. A session whose role another one took gets nothing.
  const dismissed = w.finds(session, "Is the reader done now?");
  await w.forYou.dismiss(dismissed);
  assert.deepEqual([(await w.read()).count, w.matters.at(-1)!.quote], [0, "Is the reader done now?"]);
  w.finds(session, "Is the writer done now?");
  w.notes.found.at(-1)!.conversation = w.of(w.session());
  assert.equal((await w.read()).count, 0);
});

test("a question of an orchestrator's session that the user settled hides what repeats it", async (t) => {
  const w = world(t), role = "orchestrator:/srv/one", id = randomUUID();
  w.lead.id = id;
  w.questions.push({ id: randomUUID(), session: `claude:${id}`, at: start + 20 * minute, text: "May I use the small package?", choices: [] });
  w.finds(role, "May I use the small package?");
  w.finds(role, "May I use the large package?");
  for (const one of w.notes.found) one.conversation = { agent: "claude", id };
  assert.deepEqual((await w.read()).decisions.map((one) => one.kind === "found" && one.quote), ["May I use the large package?"]);
});

test("an answered reply or question settles its words for later checks, as Dismiss does, also when the assistant's record cannot be saved", async (t) => {
  const w = world(t), session = w.session(), beside = w.session(), send = async (delivered: () => void) => { delivered(); return "sent"; };
  w.asks(session, 21, { reply: "It is done. Shall I delete the `old` folder?", userAt: 10 });
  const reply = (await w.read()).decisions[0]!;
  assert.deepEqual(await w.forYou.answer(reply.id, w.of(session), "r1", send), { sent: "sent" });
  assert.deepEqual(w.matters, [{ source: `reply:${session}:r21`, quote: "Shall I delete the old folder?" }]);
  // The reply that showed on the question's card goes with the question.
  const question = w.question(beside, 22, "May I use the small package?");
  w.asks(beside, 23, { reply: "Shall I also remove the test?", userAt: 10 });
  w.finds(beside, "May I use the small package? Please.", { source: "message:y" });
  await w.forYou.answer(question, w.of(beside), "r2", send);
  assert.deepEqual(w.matters.slice(1).map(({ quote }) => quote).sort(), ["May I use the small package? Please.", "Shall I also remove the test?"]);

  const other = world(t), asks = other.session();
  other.asks(asks, 21, { reply: "Shall I go on now?" });
  other.unsaved.settle = true;
  t.mock.method(console, "warn", () => {});
  assert.equal(await other.forYou.dismiss((await other.read()).decisions[0]!.id), undefined);
  assert.equal(other.aside.length, 1);
});

test("the same words found in two texts of a session are one decision, and Dismiss ends both", async (t) => {
  const w = world(t), session = w.session();
  w.finds(session, "Shall I delete the data?");
  w.finds(session, "Shall I delete the data? It is old.");
  w.finds(session, "Shall I restart the server?");
  const { decisions } = await w.read();
  assert.equal(decisions.length, 2);
  await w.forYou.dismiss(decisions.find((one) => one.kind === "found" && one.quote.includes("delete"))!.id);
  assert.deepEqual((await w.read()).decisions.map((one) => one.kind === "found" && one.quote), ["Shall I restart the server?"]);
});

test("the assistant is told of a question its text and choices, and of none of its files", async (t) => {
  const w = world(t), session = w.session(), id = w.question(session, 20, "Which layout?");
  Object.assign(w.waiting[0]!, { files: [{ id: "f1", title: "Layout A" }], choices: ["A", "B"] });
  assert.deepEqual((await w.forYou.known()).decisions, [{ id, session, at: w.waiting[0]!.at, kind: "question", text: "Which layout?", answers: ["A", "B"] }]);
});

test("an explanation stands only at its own decision, and never at a hidden workspace's", async (t) => {
  const w = world(t), session = w.session(), away = w.session(), explained: Explained = { ask: "Which format?", why: "Both work.", leads: [null, null], suggested: 0 };
  w.asks(session, 20, { waits: { permissionRequest: { requestId: "p1", tool: "Bash", input: "rm -r build" } }, activity: { status: "waiting" } });
  w.stop(away, 30, "Hidden", w.away);
  const id = `${session}:p1`;
  w.notes.explained[id] = explained;
  w.notes.accounts[session] = { what: "Clears the old build.", now: "It asks.", gets: "Old build", says: "goes." };
  let [decision] = (await w.read()).decisions;
  assert.deepEqual([decision!.explained, decision!.what, decision!.says], [explained, undefined, "Claude Code asks to use Bash"]);
  // The next request of the same session is another decision.
  w.pages.get(session)!.page.waits.permissionRequest = { requestId: "p2", tool: "Bash", input: "rm -r /" };
  [decision] = (await w.read()).decisions;
  assert.deepEqual([decision!.explained, decision!.what], [undefined, "Clears the old build."]);
  // What the assistant is told of it: the whole request, and the answers its card has.
  const known = await w.forYou.known();
  assert.deepEqual(known.decisions, [{ id: `${session}:p2`, session, at: known.decisions[0]!.at, kind: "approval", text: "Bash\nrm -r /", answers: ["Approve", "Deny"] }]);
});

/** Presses an answer to the decision `id`, and keeps who got it. */
function presses(w: ReturnType<typeof world>) {
  const sent: string[] = [];
  return { sent, press: (id: string, asker: { agent: "claude"; id: string }, to?: { agent: "claude"; id: string }) =>
    w.forYou.answer(id, asker, randomUUID(), async (delivered) => { delivered(); sent.push((to ?? asker).id); return "ok"; }, to) };
}
const toLead = (id: string, why: Instead["why"] = "folder-gone"): Instead => ({ why, to: { conversation: { agent: "claude", id }, title: "One orchestrator", status: "idle" } });

test("an answer to what a session wrote whose work is over, or that cannot get it, goes to its project's orchestrator, and to nobody without one", async (t) => {
  const w = world(t), session = w.session(), lead = { agent: "claude" as const, id: randomUUID() }, { sent, press } = presses(w);
  const id = w.finds(session, "I can fix the unreliable test separately."), instead = async () => (await w.read()).decisions[0]!.instead;
  w.stands.set(session, { state: "idle", title: "Links to files" });
  assert.equal(await instead(), undefined, "it can go on");
  assert.deepEqual(await press(id, w.of(session), lead), { refused: "moved" });

  // It is cut off between the reading and the press: the answer goes nowhere, and the next reading names another.
  w.lead.id = lead.id;
  w.cut.set(session, toLead(lead.id));
  assert.deepEqual(await press(id, w.of(session)), { refused: "moved" });
  assert.deepEqual(await instead(), toLead(lead.id));

  // Merged or closed is over too, although it can still get a message.
  w.cut.delete(session);
  for (const state of ["merged", "closed"]) { w.stands.set(session, { state }); assert.deepEqual(await instead(), toLead(lead.id, "over")); }
  w.stands.set(session, { state: "asking", stage: "merged" });
  assert.ok(await instead(), "also while it asks something else");

  // With no orchestrator, or one that is cut off itself, nobody gets it.
  w.cut.set("orchestrator:/srv/one", { why: "folder-gone" });
  assert.deepEqual(await instead(), { why: "over" });
  w.cut.clear();
  w.lead.id = undefined;
  assert.deepEqual([await instead(), await press(id, w.of(session)), await press(id, w.of(session), lead)], [{ why: "over" }, { refused: "moved" }, { refused: "moved" }]);
  w.lead.id = lead.id;
  assert.deepEqual(await press(id, w.of(session), lead), { sent: "ok" });
  assert.deepEqual([sent, (await w.read()).decisions], [[lead.id], []]);
});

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

test("a stopped session that is cut off cannot go on, and its words go to nobody else", async (t) => {
  const w = world(t), session = w.session(), id = `${session}:stopped:20`, { sent, press } = presses(w), lead = { agent: "claude" as const, id: randomUUID() };
  w.lead.id = lead.id;
  w.stop(session, 20);
  const card = async () => { const [one] = (await w.read()).decisions; assert.equal(one!.kind, "stopped"); return one!; };
  const told = async () => (await w.forYou.known()).decisions[0]!;
  const goesOn: Explained = { ask: "Finish the change?", why: "It stopped halfway.", leads: ["It finishes.", null], suggested: 0 }, over: Explained = { ask: "Put it away?", why: "Its folder was removed.", leads: ["It leaves the graph."] };
  w.notes.explained[id] = goesOn;
  const { instead, says, explained } = await card();
  assert.deepEqual([instead, says, explained], [undefined, "Go on with “A change”?", goesOn]);
  assert.deepEqual((await told()).answers, ["Continue", "Mark as finished"]);

  // The same matter, so what the user put off or dismissed stays so, but no words that were about going on.
  w.cut.set(session, toLead(lead.id));
  const one = await card();
  assert.deepEqual([one.id, one.says, one.explained], [id, "“A change” stopped with work left", undefined]);
  assert.deepEqual([await press(id, w.of(session)), await press(id, w.of(session), lead), sent], [{ refused: "moved" }, { refused: "moved" }, []]);
  const { text, answers } = await told();
  assert.deepEqual([text, answers], ["It stopped with work left. It cannot go on, because its folder was removed.", ["Mark as finished"]]);
  w.notes.explained[id] = over;
  assert.deepEqual((await card()).explained, over);
  w.cut.clear();
  assert.equal((await card()).explained, undefined, "nor the other way round");
  assert.equal(await w.forYou.dismiss(id), undefined);
  w.cut.set(session, { why: "folder-gone" });
  assert.deepEqual(await w.kinds(), []);
});

test("an orchestrator that is cut off can only be closed", async (t) => {
  const w = world(t), role = "orchestrator:/srv/one";
  w.lead.id = randomUUID();
  w.cut.set(role, { why: "folder-gone" });
  w.stop(role, 20);
  assert.deepEqual((await w.forYou.known()).decisions.map(({ answers }) => answers), [["Close"]]);
});

test("messages for a session that is gone are one matter, which says when the first may have arrived and cannot be dismissed", async (t) => {
  const { undelivered, forYou } = world(t), from = "claude:11111111-1111-4111-8111-111111111111";
  undelivered.push({ session: "opencode:ses_1", at: 5, archived: false, unsure: true, queued: [{ requestId: "m1", from, text: "Look." }] });
  const { decisions: [card, ...others], count } = (await forYou.read()).forYou;
  assert.deepEqual([card!.kind, card!.at, card!.says, others, count], ["undelivered", 5, "A message cannot reach an OpenCode session, which is no longer in OpenCode", [], 1]);
  assert.match((card as { reason: string }).reason, /The first message may have arrived before that\./);
  assert.deepEqual([await forYou.dismiss(card!.id), (await forYou.read()).forYou.count, (await forYou.known()).decisions], [{ refused: "gone" }, 1, []]);
});

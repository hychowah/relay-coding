// The record of one message to several sessions (src/view/group-message.js), against a stand-in for the browser's storage.
import assert from "node:assert/strict";
import { test } from "node:test";

const kept = new Map<string, string>();
Object.assign(globalThis, { localStorage: { getItem: (key: string) => kept.get(key) ?? null, setItem: (key: string, value: string) => { kept.set(key, value); }, removeItem: (key: string) => { kept.delete(key); },
  key: (index: number) => [...kept.keys()][index] ?? null, get length() { return kept.size; } } });
// Two copies of the module are two tabs over one storage.
const load = (tab: string): Promise<any> => import(`../src/view/group-message.js?${tab}`);
const one = "claude:1", two = "codex:2", three = "antigravity:3", ok = { ok: true, body: {} }, no = { ok: false, body: { error: "Closing." } };
const hows = (tab: any, message: any, sides = [one, two]) => sides.map((side) => tab.sentTo(message, side)?.how);

test("only a session without the message gets it again, with that session's own request, also after a reload and once another joined", async () => {
  kept.clear();
  const tab = await load("a"), sent: any[] = [], post = (failing: string[]) => async (side: string, payload: any) => { sent.push([side, payload.requestId]); return failing.includes(side) ? no : ok; };
  let message = tab.editGroupMessage(tab.openGroupMessage([one, two]), [one, two], "Use names.");
  const stop = tab.onGroupMessage((changed: any) => { message = changed; });
  const going = tab.sendGroupMessage(message, [one, two], post([two]));
  assert.deepEqual(hows(tab, message), ["sending", "sending"]);
  await going;
  stop();
  assert.deepEqual([hows(tab, message), tab.sentTo(message, two).error], [["sent", "failed"], "Closing."]);
  const again = await load("a2"), found = again.openGroupMessage([one, two, three]);
  assert.deepEqual([found.id, hows(again, found, [one, two, three])], [message.id, ["sent", "failed", undefined]]);
  await again.sendGroupMessage(found, [one, two, three], post([]));
  assert.deepEqual(sent.map(([side]) => side), [one, two, two, three]);
  assert.equal(sent[1][1], sent[2][1], "a retry repeats its request");
  assert.equal(new Set(sent.map(([, request]) => request)).size, 3);
  await again.sendGroupMessage(again.openGroupMessage([one, two, three]), [one, two, three], post([]));
  assert.equal(sent.length, 4);
  assert.equal(again.openGroupMessage([one, three]).text, "", "another feature's message is not this one");
  assert.deepEqual([again.nextGroupMessage(found, [one, two]).text, kept.size], ["", 0]);
});

test("another tab neither sends the same draft again nor wipes who has it", async () => {
  kept.clear();
  const a = await load("b"), b = await load("c"), sent: string[] = [], post = async (side: string) => { sent.push(side); return side === two ? no : ok; };
  const draft = a.editGroupMessage(a.openGroupMessage([one, two]), [one, two], "First."), seen = b.openGroupMessage([one, two]);
  await a.sendGroupMessage(draft, [one, two], post);
  await b.sendGroupMessage(seen, [one, two], post);
  assert.deepEqual(sent, [one, two]);
  const next = b.editGroupMessage(seen, [one, two], "Second.");
  assert.notEqual(next.id, draft.id);
  await a.sendGroupMessage({ ...draft, sent: true }, [one, two], post);
  assert.deepEqual(sent, [one, two, two], "the first tab still knows who has it");
});

test("a send this tab did not see end may have arrived, and one older than a day still knows who has it while it is shown", async (t) => {
  kept.clear();
  const tab = await load("d"), later = await load("e"), sent: string[] = [];
  let message = tab.editGroupMessage(tab.openGroupMessage([one, two]), [one, two], "Slow."), end = (_: any) => {};
  const stop = tab.onGroupMessage((changed: any) => { message = changed; });
  const going = tab.sendGroupMessage(message, [one, two], (side: string) => { sent.push(side); return side === one ? Promise.resolve(ok) : new Promise((done) => { end = done; }); });
  await new Promise(setImmediate);
  const other = later.openGroupMessage([one, two]);
  assert.match(later.sentTo(other, two).error, /could not be confirmed/);
  end(no);
  await going;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 25 * 60 * 60_000 });
  await tab.sendGroupMessage(message, [one, two], async (side: string) => { sent.push(side); return ok; });
  stop();
  assert.deepEqual([sent, hows(tab, message)], [[one, two, two], ["sent", "sent"]]);
});

test("a try after an outcome the server calls unconfirmed is a new request, but not for Antigravity, nor after no answer or a send this tab did not see end", async () => {
  kept.clear();
  const tab = await load("f"), sides = [one, two, three], requests: Record<string, string[]> = { [one]: [], [two]: [], [three]: [] };
  const again = async (outcome: any) => {
    const open = tab.openGroupMessage(sides);
    await tab.sendGroupMessage(open.text ? open : tab.editGroupMessage(open, sides, "Use names."), sides, async (side: string, { requestId }: any) => { requests[side]!.push(requestId); return outcome; });
  };
  const tries = () => sides.map((side) => new Set(requests[side]).size);
  await again({ ok: false, unanswered: true, body: {} });
  await again(no);
  await again({ ok: false, body: { error: "Check it.", unconfirmed: true } });
  assert.deepEqual(tries(), [1, 1, 1]);
  await again({ ok: false, body: { error: "Check it.", unconfirmed: true } });
  assert.deepEqual(tries(), [2, 2, 1]);
  await again(no);
  assert.deepEqual(tries(), [3, 3, 1]);
  void tab.sendGroupMessage(tab.openGroupMessage(sides), sides, (side: string, { requestId }: any) => { requests[side]!.push(requestId); return new Promise(() => {}); });
  const other = await load("g");
  await other.sendGroupMessage(other.openGroupMessage(sides), sides, async (side: string, { requestId }: any) => { requests[side]!.push(requestId); return ok; });
  assert.deepEqual(tries(), [3, 3, 1]);
});

test("a late failure in one tab never hides that the message arrived from another", async () => {
  kept.clear();
  const a = await load("h"), b = await load("i"), ends: ((outcome: any) => void)[] = [], sent: string[] = [];
  const post = (side: string) => { sent.push(side); return new Promise((done) => ends.push(done)); };
  const first = a.sendGroupMessage(a.editGroupMessage(a.openGroupMessage([one, two]), [one, two], "Use names."), [two], post);
  const second = b.sendGroupMessage(b.openGroupMessage([one, two]), [two], post);
  ends[0]!(ok);
  await first;
  ends[1]!(no);
  await second;
  for (const tab of [a, b]) assert.equal(tab.sentTo(tab.openGroupMessage([one, two]), two).how, "sent");
  await a.sendGroupMessage(a.openGroupMessage([one, two]), [two], post);
  assert.deepEqual(sent, [two, two]);
});

test("a message that went is never left in storage as unsent when the storage is full", async (t) => {
  kept.clear();
  const tab = await load("j"), draft = tab.editGroupMessage(tab.openGroupMessage([one, two]), [one, two], "Use names."), set = localStorage.setItem;
  localStorage.setItem = () => { throw new Error("Full"); };
  t.after(() => { localStorage.setItem = set; });
  await tab.sendGroupMessage(draft, [one, two], async () => ok);
  assert.equal((await load("k")).openGroupMessage([one, two]).text, "");
  assert.deepEqual(hows(tab, tab.openGroupMessage([one, two])), ["sent", "sent"]);
});

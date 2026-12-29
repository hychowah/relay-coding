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

test("only a session without the message gets it again, with the same request, also after a reload and once another joined", async () => {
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
  assert.deepEqual(sent, [one, two, two, three].map((side) => [side, message.id]));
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

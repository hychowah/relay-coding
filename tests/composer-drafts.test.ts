import assert from 'node:assert/strict';
import { test } from 'node:test';

// The screen's draft records (src/view/drafts.js) against a stand-in for the browser's localStorage. The browser suite
// (tests/browser/composer-drafts.test.ts) covers them through the composer and the sidebar.
const items = new Map<string, string>();
const storage = {
  get length() { return items.size; },
  key: (index: number) => [...items.keys()][index] ?? null,
  getItem: (key: string) => items.get(key) ?? null,
  setItem: (key: string, value: string) => { items.set(key, value); },
  removeItem: (key: string) => { items.delete(key); },
};
Object.assign(globalThis, { localStorage: storage });
const DAY = 24 * 60 * 60 * 1000;
items.set('coding.draft:/old', JSON.stringify({ text: 'Left two days ago.', at: Date.now() - 2 * DAY }));
items.set('coding.draft:/recent', JSON.stringify({ text: 'Left an hour ago.', at: Date.now() - 60 * 60 * 1000 }));
const drafts = await import(new URL('../src/view/drafts.js', import.meta.url).href);
const stored = (path: string) => JSON.parse(items.get('coding.draft:' + path) ?? 'null');
const unconfirmed = 'The send could not be confirmed. Check the conversation before trying again.';

test('drafts left a day ago go when the screen loads; newer ones stay', () => {
  assert.equal(items.has('coding.draft:/old'), false);
  assert.equal(stored('/recent').text, 'Left an hour ago.');
});

test('a draft whose send is out survives its conversation stopping, and a failure keeps it with its error', () => {
  const path = '/out', settled = () => assert.fail('no composer shows it');
  drafts.openDraft(path, 'idle', settled);
  drafts.editDraft(path, { text: 'Still going out.', files: [] });
  drafts.startSend(path, { text: 'Still going out.' });
  drafts.closeDraft(path, settled, { text: 'Still going out.', files: [] });
  drafts.noteStatus(path, 'stopped');
  assert.equal(stored(path).text, 'Still going out.');
  assert.equal(drafts.settleSend(path, { ok: false, body: { error: 'The worker stopped.' } }, { text: 'Still going out.', files: [] }), false);
  assert.deepEqual([stored(path).text, stored(path).error, stored(path).sending], ['Still going out.', 'The worker stopped.', undefined]);
  // Its error keeps it through the next stop too, until it is edited or sent again.
  drafts.noteStatus(path, 'idle');
  drafts.noteStatus(path, 'stopped');
  assert.equal(stored(path).text, 'Still going out.');
});

test('a refusal answered before the listing sees the stop keeps the draft until it is edited', () => {
  const path = '/refused-first', settled = () => assert.fail('no composer shows it');
  drafts.openDraft(path, 'running', settled);
  drafts.editDraft(path, { text: 'The worker is gone.', files: [] });
  drafts.startSend(path, { text: 'The worker is gone.' });
  drafts.closeDraft(path, settled, { text: 'The worker is gone.', files: [] });
  drafts.settleSend(path, { ok: false, body: { error: 'No worker.' } }, { text: 'The worker is gone.', files: [] });
  drafts.noteStatus(path, 'stopped');
  assert.deepEqual([stored(path).text, stored(path).error], ['The worker is gone.', 'No worker.']);
  // Edited, it is an ordinary draft again, and the next stop seen from running drops it.
  drafts.editDraft(path, { text: 'The worker is gone, edited.', files: [] });
  drafts.noteStatus(path, 'idle');
  drafts.noteStatus(path, 'stopped');
  assert.equal(stored(path), null);
});

test('only a stop seen from running drops a draft that is not shown', () => {
  const settled = () => {};
  drafts.openDraft('/running', 'idle', settled);
  drafts.editDraft('/running', { text: 'Typed while it ran.', files: [] });
  drafts.noteStatus('/running', 'stopped'); // shown: kept
  assert.equal(stored('/running').text, 'Typed while it ran.');
  drafts.closeDraft('/running', settled, { text: 'Typed while it ran.', files: [] });
  drafts.openDraft('/stopped', 'stopped', settled);
  drafts.editDraft('/stopped', { text: 'For Resume and send.', files: [] });
  drafts.closeDraft('/stopped', settled, { text: 'For Resume and send.', files: [] });
  drafts.noteStatus('/stopped', 'stopped');
  assert.equal(stored('/stopped').text, 'For Resume and send.');
});

test('a retry keeps its request ID until the text or the files change, also after the page closed', () => {
  const path = '/retry', settled = () => {}, first = [{ name: 'a.txt' }], second = [{ name: 'b.txt' }];
  drafts.openDraft(path, 'idle', settled);
  drafts.editDraft(path, { text: 'Review this.', files: first });
  const id = drafts.startSend(path, { text: 'Review this.' });
  drafts.settleSend(path, { ok: false, body: { error: 'Refused.' } }, { text: 'Review this.', files: first });
  assert.equal(drafts.startSend(path, { text: 'Review this.' }), id);
  drafts.settleSend(path, { ok: false, unanswered: true, body: {} }, { text: 'Review this.', files: first });
  assert.equal(stored(path).error, unconfirmed);
  drafts.editDraft(path, { text: 'Review this.', files: second });
  assert.equal(stored(path).attempt, null); // what a page opened after a tab close finds
  assert.equal(stored(path).error, undefined);
  assert.notEqual(drafts.startSend(path, { text: 'Review this.' }), id);
  drafts.closeDraft(path, settled, { text: 'Review this.', files: second });
});

test('files stay with an unshown draft in this tab, and a confirmed send clears what it sent', () => {
  const path = '/files', list = [{ name: 'shot.png' }];
  let taken: unknown[] = [];
  const settled = (...outcome: unknown[]) => { taken = outcome; };
  drafts.openDraft(path, 'idle', settled);
  drafts.editDraft(path, { text: 'With a picture.', files: list });
  drafts.closeDraft(path, settled, { text: 'With a picture.', files: list });
  const again = drafts.openDraft(path, 'idle', settled);
  assert.equal(again.files, list);
  drafts.startSend(path, { text: 'With a picture.' });
  assert.equal(drafts.settleSend(path, { ok: true, body: {} }, { text: 'With a picture.', files: list }), true);
  assert.deepEqual(taken.slice(1), ['', 'With a picture.', 'With a picture.', undefined, list]);
  assert.equal(stored(path), null);
  assert.deepEqual(drafts.openDraft(path, 'idle', settled).files, []);
});

test('a send whose message adds to the typed text keeps the typed text as the draft, and its outcome names both', () => {
  const path = '/mentions', typed = 'Tell @Orchestrator ', message = 'Tell @Orchestrator\n\n@Orchestrator = claude:x';
  let taken: unknown[] = [];
  const settled = (...outcome: unknown[]) => { taken = outcome; };
  drafts.openDraft(path, 'idle', settled);
  // The record is gone, as when another tab dropped it: a refused send keeps the typed text, not the message.
  const id = drafts.startSend(path, { text: message, draft: typed });
  drafts.settleSend(path, { ok: false, body: { error: 'Refused.' } }, { text: typed, message, files: [] });
  assert.equal(stored(path).text, typed);
  assert.equal(drafts.startSend(path, { text: message, draft: typed }), id);
  drafts.settleSend(path, { ok: true, body: {} }, { text: typed, message, files: [] });
  assert.deepEqual(taken.slice(1), ['', typed, message, undefined, []]);
  assert.equal(stored(path), null);
});

test('a send that another page did not see settle opens as unconfirmed', () => {
  items.set('coding.draft:/elsewhere', JSON.stringify({ text: 'Sent before a reload.', sending: true, at: Date.now() }));
  const draft = drafts.openDraft('/elsewhere', 'idle', () => {});
  assert.deepEqual([draft.text, draft.error, draft.sending], ['Sent before a reload.', unconfirmed, false]);
  assert.equal(stored('/elsewhere').sending, undefined);
});

test('a request ID needs no secure context, which a remote client over plain HTTP lacks', (t) => {
  const real = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: real.getRandomValues.bind(real) }, configurable: true });
  t.after(() => Object.defineProperty(globalThis, 'crypto', { value: real, configurable: true }));
  drafts.openDraft('/plain', 'idle', () => {});
  drafts.editDraft('/plain', { text: 'Over plain HTTP.', files: [] });
  assert.match(drafts.startSend('/plain', { text: 'Over plain HTTP.' }), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('another tab dropping a record loses neither a shown draft nor a refused send', () => {
  const settled = () => {}, list = [{ name: 'notes.txt' }];
  drafts.openDraft('/shared', 'idle', settled);
  drafts.editDraft('/shared', { text: 'Typed in this tab.', files: [] });
  items.delete('coding.draft:/shared'); // another tab saw the conversation stop
  drafts.closeDraft('/shared', settled, { text: 'Typed in this tab.', files: [] });
  assert.equal(stored('/shared').text, 'Typed in this tab.');
  drafts.openDraft('/refused', 'idle', settled);
  drafts.editDraft('/refused', { text: 'Refused later.', files: list });
  drafts.startSend('/refused', { text: 'Refused later.' });
  drafts.closeDraft('/refused', settled, { text: 'Refused later.', files: list });
  items.delete('coding.draft:/refused');
  drafts.settleSend('/refused', { ok: false, body: { error: 'Refused.' } }, { text: 'Refused later.', files: list });
  assert.deepEqual([stored('/refused').text, stored('/refused').error], ['Refused later.', 'Refused.']);
  assert.equal(drafts.openDraft('/refused', 'idle', settled).files, list);
});

test('a send left out by a page that closed stops shielding its draft after ten minutes', () => {
  items.set('coding.draft:/left', JSON.stringify({ text: 'Cut off.', status: 'idle', sending: Date.now() - 11 * 60 * 1000, at: Date.now() }));
  items.set('coding.draft:/recently', JSON.stringify({ text: 'Still out elsewhere.', status: 'idle', sending: Date.now(), at: Date.now() }));
  drafts.noteStatus('/left', 'stopped');
  drafts.noteStatus('/recently', 'stopped');
  assert.equal(stored('/left'), null);
  assert.equal(stored('/recently').text, 'Still out elsewhere.');
});

test('drafts this browser refuses to store go over a reload in the checkpoint', () => {
  const setItem = storage.setItem;
  storage.setItem = () => { throw new Error('refused'); };
  drafts.editDraft('/private', { text: 'Kept here only.', files: [] });
  storage.setItem = setItem;
  const kept = structuredClone(drafts.unstoredDrafts());
  assert.deepEqual(kept.map(([path]: any) => path), ['/private']);
  drafts.editDraft('/private', { text: '', files: [] });
  drafts.restoreDrafts(kept);
  assert.equal(drafts.openDraft('/private', 'idle', () => {}).text, 'Kept here only.');
});

test('a page that opened as stopped, as while Claude Code’s list fails, does not count as a stop seen', () => {
  const settled = () => {}, path = '/opened-stopped', draft = { text: 'Kept.', files: [] };
  drafts.openDraft(path, 'idle', settled);
  drafts.editDraft(path, draft);
  drafts.closeDraft(path, settled, draft);
  drafts.openDraft(path, 'stopped', settled);
  drafts.showStatus(path, 'stopped');
  drafts.closeDraft(path, settled, draft);
  assert.equal(stored(path).status, 'idle');
});

test('a stop seen while a form shows the draft keeps it after the form closes, and the next stop drops it', () => {
  const settled = () => {}, path = '/stopped-shown';
  drafts.openDraft(path, 'idle', settled);
  drafts.editDraft(path, { text: 'Half an answer.', files: [] });
  drafts.showStatus(path, 'stopped');
  drafts.closeDraft(path, settled, { text: 'Half an answer.', files: [] });
  drafts.noteStatus(path, 'stopped');
  assert.equal(stored(path).text, 'Half an answer.');
  drafts.showStatus(path, 'idle'); // nothing shows it now
  assert.equal(stored(path).status, 'stopped');
  drafts.noteStatus(path, 'idle');
  drafts.noteStatus(path, 'stopped');
  assert.equal(stored(path), null);
});

test("a text that another form sent leaves the draft, shown or not, unless it changed or its own send is out", () => {
  const path = "/dropped", list: any[] = [{ name: "a.txt" }], gone: string[] = [], settled = () => {}, is = (wanted: string) => (text: string) => text === wanted;
  drafts.openDraft(path, "idle", settled, (text: string) => gone.push(text));
  drafts.editDraft(path, { text: "Publish it.", draftQuestion: undefined, files: list });
  drafts.dropText(path, is("Something else."));
  assert.deepEqual([gone, drafts.openDraft(path, "idle", settled, (text: string) => gone.push(text)).text], [[], "Publish it."]);
  drafts.dropText(path, is("Publish it."));
  assert.deepEqual(gone, ["Publish it."]);
  drafts.closeDraft(path, settled, { text: "Publish it.", draftQuestion: undefined, files: list });
  drafts.dropText(path, is("Publish it."));
  const again = drafts.openDraft(path, "idle", settled);
  assert.deepEqual([gone.length, again.text, again.files], [1, "", list]);
  drafts.editDraft(path, { text: "Publish it.", draftQuestion: undefined, files: list });
  drafts.startSend(path, { text: "Publish it." });
  drafts.dropText(path, is("Publish it."));
  drafts.settleSend(path, { ok: false, body: { error: "Closing." } }, { text: "Publish it.", files: list });
  assert.equal(drafts.openDraft(path, "idle", settled).text, "Publish it.");
});

test('the line of another receiver keeps the request, other words do not, and who got a message shows until the next send', () => {
  const path = '/moved', line = 'This is for the session “A change”. That session cannot go on, so it goes to you:', whole = `${line}\n\nGo on.`;
  const id = drafts.startSend(path, { text: 'Go on.' });
  drafts.settleSend(path, { ok: false, body: { error: 'No answer.' } }, { text: 'Go on.', files: [] });
  assert.equal(drafts.startSend(path, { text: whole, draft: 'Go on.', own: 'Go on.' }), id);
  drafts.settleSend(path, { ok: false, body: { error: 'No answer.' }, went: { title: 'Lead' } }, { text: 'Go on.', message: whole, files: [] });
  assert.equal(drafts.wentTo(path), null);
  // A lost answer can change the line: the reply that the words answered was set aside.
  assert.equal(drafts.startSend(path, { text: 'About “Go on?”:\n\nGo on.', draft: 'Go on.', own: 'Go on.' }), id);
  assert.notEqual(drafts.startSend(path, { text: `${line}\n\nStop.`, draft: 'Stop.', own: 'Stop.' }), id);
  drafts.settleSend(path, { ok: true, body: {}, went: { title: 'Lead' } }, { text: 'Stop.', message: `${line}\n\nStop.`, files: [] });
  assert.equal(drafts.wentTo(path).title, 'Lead');
  drafts.startSend(path, { text: 'Next.' });
  assert.equal(drafts.wentTo(path), null);
});

// One message of the user's to several sessions, each getting it as a message of its own. One record holds its text and
// how it went for each, so a session known to have it (`sent` or `queued`) never gets it again: not by Send again, a
// reload, another tab, or when a session joins. One whose send nothing confirmed may get it twice, by the user's Send again. Receivers are named by their conversation (`<agent>:<id>`), because a role moves.
import { sendError, uuid } from './drafts.js';
import { keptRecords } from './kept.js';

const PREFIX = 'coding.group-message:', records = keptRecords(PREFIX);
export const { unstored: unstoredGroupMessages, restore: restoreGroupMessages } = records;
const out = new Set(); // this tab's sends under way, `<message>|<receiver>`
const listeners = new Set();

/**
 * {id, members, text, at, sent?, to}: `members` whom it is for, `sent` once the user pressed, and in `to` each receiver's
 * {how: 'sending' | 'sent' | 'queued' | 'failed', error?, requestId?}. `requestId` is what the next try repeats.
 */
const fresh = (members) => ({ id: uuid(), members, text: '', at: Date.now(), to: {} });

/** The newest message to `members` that is kept, also one from before some of them joined, or an empty one. */
export const openGroupMessage = (members) => records.all().filter((record) => record.members.every((side) => members.includes(side)))
  .sort((a, b) => b.at - a.at)[0] ?? fresh(members);

/** `changed(record)` hears of every change to a message, from this tab and others, until the stop. */
export function onGroupMessage(changed) {
  const elsewhere = ({ key }) => { const record = key?.startsWith(PREFIX) && records.read(key.slice(PREFIX.length)); if (record) changed(record); };
  listeners.add(changed);
  globalThis.addEventListener?.('storage', elsewhere);
  return () => { listeners.delete(changed); globalThis.removeEventListener?.('storage', elsewhere); };
}
function save(record) {
  if (record.text) records.write(record.id, record); else records.drop(record.id);
  for (const changed of listeners) changed(record);
  return record;
}

/** The message with this text. One that another tab sent meanwhile stays as it went, and the text begins the next. */
export const editGroupMessage = (record, members, text) =>
  save({ ...records.read(record.id)?.sent ? fresh(members) : record, members, text, at: Date.now() });

// The agents that know a second try only by the first one's request ID, also after an outcome the app could not confirm.
const KNOWS_BY_REQUEST = ['antigravity', 'opencode'];

/** How it went for `side`: undefined before a send. One that this tab did not see end may have arrived. */
export function sentTo({ id, to }, side) {
  const state = to[side];
  return state?.how === 'sending' && !out.has(`${id}|${side}`) ? { ...state, how: 'failed', error: sendError({ body: {} }) } : state;
}

/**
 * Sends to `sides` what the user saw, by `post(side, {text, requestId})`, which gives the API's outcome, with `agent` where another agent than the side's own got it. The first press
 * sends to all; once it is sent, only to those not known to have it. Answers when each has ended.
 */
export async function sendGroupMessage(record, sides, post) {
  const stored = records.read(record.id);
  if (stored?.sent && !record.sent) { for (const changed of listeners) changed(stored); return; } // another tab was first
  let latest = { ...record, sent: true, at: Date.now(), to: { ...record.to, ...stored?.to } };
  const wanted = sides.filter((side) => !['sent', 'queued'].includes(latest.to[side]?.how) && !out.has(`${record.id}|${side}`));
  // Another tab may have tried the same receiver meanwhile. What arrived stays so, and a failure counts only for its own try.
  const settle = (side, state, requestId) => {
    const now = records.read(record.id) ?? latest, there = now.to[side];
    if (state.how === 'failed' && (['sent', 'queued'].includes(there?.how) || there?.requestId !== requestId)) return;
    latest = save({ ...now, to: { ...now.to, [side]: state } });
  };
  for (const side of wanted) { out.add(`${record.id}|${side}`); latest.to[side] = { how: 'sending', requestId: latest.to[side]?.requestId ?? uuid() }; }
  save(latest);
  const tries = Object.fromEntries(wanted.map((side) => [side, latest.to[side].requestId]));
  await Promise.all(wanted.map(async (side) => {
    const outcome = await post(side, { text: record.text, requestId: tries[side] }), { ok, body } = outcome;
    out.delete(`${record.id}|${side}`);
    // The server answers an ID it calls unconfirmed the same for good, so the user's next try takes a new one. Without an
    // answer it may still know the send by this ID, which then stays.
    const spent = body.unconfirmed && !KNOWS_BY_REQUEST.includes(outcome.agent ?? side.split(':')[0]);
    settle(side, ok ? { how: body.status === 'queued' ? 'queued' : 'sent' }
      : { how: 'failed', error: body.staleClaim ? `${body.error} Open the session in Workspace to resume it.` : sendError(outcome), ...(spent ? {} : { requestId: tries[side] }) }, tries[side]);
  }));
}

/** Leaves this message as it went, for an empty one. */
export function nextGroupMessage({ id }, members) {
  records.drop(id);
  return fresh(members);
}

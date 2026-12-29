// One message of the user's to several sessions, each getting it as a message of its own. One record holds its text and
// how it went for each, so a session that has it never gets it again: not by Send again, a reload, another tab, or when
// a session joins. Receivers are named by their conversation (`<agent>:<id>`), because a role moves.
import { sendError, uuid } from './drafts.js';
import { keptRecords } from './kept.js';

const PREFIX = 'coding.group-message:', records = keptRecords(PREFIX);
export const { unstored: unstoredGroupMessages, restore: restoreGroupMessages } = records;
const out = new Set(); // this tab's sends under way, `<message>|<receiver>`
const listeners = new Set();

/**
 * {id, members, text, at, sent?, to}: `members` whom it is for, `sent` once the user pressed, and in `to` each receiver's
 * {how: 'sending' | 'sent' | 'queued' | 'failed', error?}.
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

/** How it went for `side`: undefined before a send. One that this tab did not see end may have arrived. */
export function sentTo({ id, to }, side) {
  const state = to[side];
  return state?.how === 'sending' && !out.has(`${id}|${side}`) ? { how: 'failed', error: sendError({ body: {} }) } : state;
}

/**
 * Sends to `sides` what the user saw, by `post(side, {text, requestId})`, which gives the API's outcome. The first press
 * sends to all; once it is sent, only to those that do not have it. Answers when each has ended.
 */
export async function sendGroupMessage(record, sides, post) {
  const stored = records.read(record.id);
  if (stored?.sent && !record.sent) { for (const changed of listeners) changed(stored); return; } // another tab was first
  let latest = { ...record, sent: true, at: Date.now(), to: { ...record.to, ...stored?.to } };
  const wanted = sides.filter((side) => !['sent', 'queued'].includes(latest.to[side]?.how) && !out.has(`${record.id}|${side}`));
  const settle = (side, state) => {
    const now = records.read(record.id) ?? latest;
    latest = save({ ...now, to: { ...now.to, [side]: state } });
  };
  for (const side of wanted) { out.add(`${record.id}|${side}`); latest.to[side] = { how: 'sending' }; }
  save(latest);
  await Promise.all(wanted.map(async (side) => {
    // One request ID for all: an agent that knows a second try knows it within one conversation.
    const outcome = await post(side, { text: record.text, requestId: record.id }), { ok, body } = outcome;
    out.delete(`${record.id}|${side}`);
    settle(side, ok ? { how: body.status === 'queued' ? 'queued' : 'sent' }
      : { how: 'failed', error: body.staleClaim ? `${body.error} Open the session in Workspace to resume it.` : sendError(outcome) });
  }));
}

/** Leaves this message as it went, for an empty one. */
export function nextGroupMessage({ id }, members) {
  records.drop(id);
  return fresh(members);
}

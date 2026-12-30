// Unsent composer drafts, one per conversation, the unsent answers of forms of their own, each under its question's key
// (answers.js), and the sends made from them. The one owner of a draft's record: the
// text and question it answers, the retry attempt, the error of a failed send, whether a send is out, and the
// conversation's status. The record is kept in this browser so it survives opening another session, closing the tab and
// reloads; attached files stay in this tab's memory only and never hold a reload (the shown composer holds its own).
//
// A draft goes when it is sent or emptied, after a day untouched, or when a listing shows its Claude Code conversation
// going from running to stopped, unless a composer or an answer form (answers.js) shows it, a send
// from it is out or it holds a failed send's error. Both call the actions below and draw what they return; "composer"
// there means either. Beside the drafts it keeps who got a conversation's last message in its place (`wentTo`).
import { keptRecords } from './kept.js';

// A stored send older than this is no longer out anywhere: the tab that made it closed or reloaded before it settled.
const SEND_OUT = 10 * 60 * 1000;
const unconfirmed = 'The send could not be confirmed. Check the conversation before trying again.';
/** Why a send failed, for the user. One that got no answer, for example cut off by a reload, may have been delivered. */
export const sendError = ({ body, unanswered }) => unanswered ? unconfirmed : body.error || unconfirmed;
// Who got the last message from a conversation's composer in its place, as {conversation, title}: that chat does not show it.
// Only a notice, so what this browser refuses to store is not taken over a reload.
const elsewhere = keptRecords('coding.went:');
export const wentTo = (path) => elsewhere.read(path);
const files = new Map(), records = keptRecords('coding.draft:', (path) => files.delete(path)), { read, drop } = records;
// The composer that shows a conversation now (its status, the callback a settled send reaches and `dropped`), and this tab's
// sends that are still out. A composer opened while one is out waits for it, so this tab never sends a message twice.
// `out` gives each what it answers (startSend's `about`).
const shown = new Map(), out = new Map();

// crypto.randomUUID needs a secure context, which a remote client over plain HTTP is not.
export const uuid = () => '10000000-1000-4000-8000-100000000000'.replace(/[018]/g,
  (c) => (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));

// Writes the record, or drops it when nothing in it is worth keeping.
function store(path, record) {
  if (!record.text && !files.get(path)?.length && !record.attempt && !record.sending) { drop(path); return; }
  record.at ??= Date.now();
  record.status ??= shown.get(path)?.status;
  records.write(path, record);
}

/** The records this browser refused to store, for the reload checkpoint (main.js), and taking them back from it. */
export const { unstored: unstoredDrafts, restore: restoreDrafts } = records;

/**
 * A composer starts showing the conversation at `path`. `status` is its page's status, which only a new record takes:
 * the page cannot tell when Claude Code's list failed, so later changes come from `noteStatus`. `settled(outcome,
 * error, text, delivered, about, files)` is called when a send from this conversation settles while this composer shows it.
 * `dropped(text)` is called when that text left the draft (dropText) while this composer shows it.
 * Answers the draft as {exists, text, draftQuestion, files, error, sending}. A send this tab did not see settle (from before a reload or
 * in another tab) may have been delivered, so it becomes that error.
 */
export function openDraft(path, status, settled, dropped) {
  shown.set(path, { status, settled, dropped });
  const record = read(path);
  if (record?.sending && !out.has(path)) {
    delete record.sending;
    record.error = unconfirmed;
    store(path, record);
  }
  const list = files.get(path) ?? [];
  return { exists: !!record || !!list.length, text: record?.text ?? '', draftQuestion: record?.draftQuestion, files: list,
    error: record?.error ?? '', sending: out.has(path) };
}

/** The text kept for `path`, also while nothing shows it. */
export const draftText = (path) => read(path)?.text ?? '';

/**
 * The page's status while a composer shows the conversation. A change to stopped is the record's too, so a listing that
 * sees the stop only after the composer closed does not drop the draft. A page that opened as stopped says nothing: that
 * is also how one looks while Claude Code's list fails. Any other status waits for `noteStatus`.
 */
export function showStatus(path, status) {
  const entry = shown.get(path);
  if (!entry || entry.status === status) return;
  entry.status = status;
  const record = status === 'stopped' && read(path);
  if (record && record.status !== status) store(path, { ...record, status });
}

/**
 * The composer that called `openDraft` with `settled` stops showing the conversation, with its text, question and
 * files. Records live in storage every tab of this browser shares, so another tab may have dropped this draft while it
 * was shown here; it is kept again.
 */
export function closeDraft(path, settled, draft) {
  if (shown.get(path)?.settled !== settled) return;
  editDraft(path, draft);
  shown.delete(path);
}

/**
 * The text, the question it answers or the files changed. A change of text or files ends a failed send's error and the
 * retry attempt it does not match, so a retry of changed content gets a new request ID.
 */
export function editDraft(path, { text, draftQuestion, files: list }) {
  const record = read(path) ?? {}, before = files.get(path) ?? [];
  const filesChanged = list !== before && !!(list.length || before.length);
  if (list.length) files.set(path, list); else files.delete(path);
  if (text === record.text && draftQuestion === record.draftQuestion && !filesChanged) return;
  const next = { ...record, text, draftQuestion };
  if (text !== record.text || filesChanged) {
    next.at = Date.now();
    delete next.error;
    if (filesChanged || (next.attempt?.draft ?? next.attempt?.text) !== text) next.attempt = null;
  }
  store(path, next);
}

/**
 * The typed text goes from the draft when `went(text)` says that it is what another form of this conversation sent, also
 * from the composer that shows it. Files stay, and so does a text whose own send from here is out.
 */
export function dropText(path, went) {
  const record = read(path);
  if (!record?.text || out.has(path) || !went(record.text)) return;
  const { text, draftQuestion } = record;
  editDraft(path, { text: '', draftQuestion, files: files.get(path) ?? [] });
  shown.get(path)?.dropped?.(text);
}

/**
 * A send of `text` starts; `draft`, when it differs, is the typed text it was made from (text with mentions added,
 * mentions.js), `own` is `text` without the line a form puts above it, and `about` names what it answers for `settled`.
 * Answers its request ID: the last attempt's, while the user's own words, the files and the question are the same. The
 * line changes with the receiver and with what the session asks, and says nothing new: the agent takes one request once,
 * and the server sends it to one receiver only (src/one-receiver.ts).
 */
export function startSend(path, { text, draft = text, own = text, answerTo, about = answerTo }) {
  const record = read(path) ?? { text: draft };
  const last = record.attempt, again = !!last && last.answerTo === answerTo && (last.own ?? last.text) === own;
  record.attempt = { text, draft, own, answerTo, requestId: again ? last.requestId : uuid() };
  record.sending = Date.now();
  delete record.error;
  elsewhere.drop(path);
  out.set(path, about);
  store(path, record);
  return record.attempt.requestId;
}

/**
 * A send settled. `outcome` is the API's answer, with `read` when the files could not be read; `sent` holds the draft's
 * text and files it sent and, when it differs, the `message` it carried (startSend's `text`). A confirmed send clears what
 * it sent; a failed one keeps the draft with its error. `outcome.went` is who got it in the conversation's place. Answers whether a shown composer took the outcome.
 */
export function settleSend(path, outcome, sent) {
  const about = out.get(path);
  out.delete(path);
  const { ok, body, read: unread, went } = outcome;
  if (ok && went) elsewhere.write(path, { ...went, at: Date.now() });
  const error = ok || unread || body.staleClaim ? '' : sendError(outcome);
  // Another tab may have dropped the record meanwhile; a refused send keeps its draft all the same.
  const record = read(path) ?? (error ? { text: sent.text } : null);
  if (record) {
    if (error && !files.has(path) && sent.files.length) files.set(path, sent.files);
    delete record.sending;
    if (ok) {
      if (record.text === sent.text) record.text = '';
      if (files.get(path) === sent.files) files.delete(path);
      if (record.attempt?.text === (sent.message ?? sent.text)) record.attempt = null;
      delete record.error;
    } else if (error) record.error = error;
    store(path, record);
  }
  const entry = shown.get(path);
  if (!entry) return false;
  entry.settled(outcome, unread ? body.error : error, sent.text, sent.message ?? sent.text, about, sent.files);
  return true;
}

/**
 * A status from a sidebar listing that Claude Code's list answered. A Claude Code conversation seen going from running
 * to stopped drops its draft, unless a composer shows it, a send from it is out or a failed send left its error.
 */
export function noteStatus(path, status) {
  const record = read(path);
  if (!record || !status || record.status === status) return;
  // A failed send's draft stays too, until it is edited, sent again or a day old: a send refused because the worker
  // is gone is answered before the listing sees the stop.
  const kept = shown.has(path) || out.has(path) || Date.now() - (record.sending || 0) < SEND_OUT || !!record.error;
  if (!kept && status === 'stopped' && record.status && record.status !== 'stopped') { drop(path); return; }
  store(path, { ...record, status });
}

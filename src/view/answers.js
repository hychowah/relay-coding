// An answer written in a form of its own: a card's, or the forms for a grouped or follow-up question. Every such form is
// a draft in drafts.js under `key`, which owns the text, the request a retry repeats and how its send ended. So all of
// it lasts while the form is gone, and two forms under one key are one answer.
import { useLayoutEffect, useRef, useState } from './ui.js';
import { useReloadState } from './refresh.js';
import { closeDraft, editDraft, openDraft, sendError, settleSend, showStatus, startSend } from './drafts.js';

const NO_FILES = [], staleClaim = ({ error }) => `${error} Open the session in Workspace to resume it.`;
/** Sends `text`, typed under `key`, whether or not a form shows it then. The rest is useAnswer's. Answers why it failed, or ''. */
async function sendTyped(key, text, { post, message, done, question, about }) {
  const whole = message(text), requestId = startSend(key, { text: whole, draft: text, own: text, answerTo: question, about }), outcome = await post({ text: whole, requestId });
  settleSend(key, outcome, { text, message: whole, files: NO_FILES });
  await done();
  return outcome.ok ? '' : outcome.body.staleClaim ? staleClaim(outcome.body) : sendError(outcome);
}
/**
 * `post({text, requestId})` sends the answer and gives the API's outcome, `message` makes what is sent from what was
 * typed, and `done` runs after each send, also when the form is gone by then. `question` is the id of the session's own
 * question the text answers, and `status` the session's, where `key` is a conversation's own draft. Other sends share that
 * draft, so `about` names what this form answers, and `sent` counts only a send that answered it. `sent` lasts as long
 * as the form and over a reload, no longer: a form opened again on what is still asked can answer it. `text` is what a
 * send carries only while `files` is empty and, for a conversation's draft, it names no session. `hold(words, run, key)`, where
 * given, makes the send wait in which the user can undo it (held-press.js); the form may be gone when it runs.
 */
export function useAnswer(key, { post, message = (text) => text, done = () => {}, question, about = question, status, hold }) {
  const settle = useRef(null), settled = useRef((...outcome) => settle.current(...outcome)).current;
  const drop = useRef(null), dropped = useRef((text) => drop.current(text)).current;
  const [opened] = useState(() => openDraft(key, status, settled, dropped));
  const [draft, setDraft] = useState({ text: opened.text, draftQuestion: opened.draftQuestion, files: opened.files });
  const [error, setError] = useState(opened.error), [sending, setSending] = useState(opened.sending);
  const [settledSend, setSent] = useReloadState(`${key}:sent`, () => null), sent = settledSend?.about === about ? settledSend?.how : undefined;
  // What closing keeps. Set at once, because the form may close before it is drawn again.
  const latest = useRef(draft);
  const write = (text, files) => {
    latest.current = { text, draftQuestion: question, files };
    setDraft(latest.current);
  };
  settle.current = ({ ok, body }, failure, text, delivered, answered) => {
    setSending(false);
    if (ok) { if (latest.current.text === text) write('', NO_FILES); setSent({ about: answered, how: body.status === 'queued' ? 'queued' : 'sent' }); }
    setError(ok ? '' : body.staleClaim ? staleClaim(body) : failure);
  };
  drop.current = (text) => { if (latest.current.text === text) write('', latest.current.files); };
  useLayoutEffect(() => showStatus(key, status), [status]);
  useLayoutEffect(() => () => closeDraft(key, settled, latest.current), []);
  const edit = (text) => {
    if (sending) return;
    write(text, latest.current.files);
    setError('');
    editDraft(key, latest.current);
  };
  /** Sends what was typed, or `own` in its place, which the user knows as `words`. */
  const send = async (own = latest.current.text, words = own) => {
    if (sending || sent || !own.trim()) return;
    const how = { post, message, done, question, about };
    setError('');
    if (hold) { hold(words, () => sendTyped(key, own, how), key); return; }
    setSending(true);
    // Kept as this send's draft, so closing the form keeps the error and the request a retry repeats.
    write(own, latest.current.files);
    await sendTyped(key, own, how);
  };
  // `fail` shows why something else the form offers failed, in place of an earlier error.
  return { ...draft, edit, send, sending, sent, error, fail: setError, reopen: () => setSent(null), whole: draft.text.trim() ? message(draft.text) : '' };
}

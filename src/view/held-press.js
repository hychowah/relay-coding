// The seconds between the user's press on an answer and its sending, in which Undo takes it back. The page holds them, and
// only in its memory: a page that is closed, hidden or reloaded sends nothing, without any rule for that on the server.
// What is sent then goes the way it always did, with the checks of that moment. A press is held once for each decision,
// and what became of it is told where the user is: under the panel, over the graph, or over Workspace.
import { html, useLayoutEffect, useState } from './ui.js';
import { holdReload } from './refresh.js';

const WAIT = 5_000, LATE = 2_000; // ms; a timer that comes much later means that the computer slept
const held = new Map(), back = new Map(), watching = new Set();
let returned, shown = { held: [], back };
const tell = () => { shown = { held: [...held.values()], back: new Map(back), returned }; for (const draw of watching) draw(shown); };

const drop = (press) => {
  clearTimeout(press.timer);
  held.delete(press.id);
  press.release();
};
/**
 * Runs the user's press `WAIT` from now, unless they undo it or this page is hidden, closed or reloaded first. Then it never
 * runs, and the decision `id` is open again with the reason. `words` are the answer's and `to` names who gets it. `run`
 * answers why it failed, or ''; nothing here runs it twice. `session` is the one it is about, and `draft` the draft it sends (drafts.js).
 */
export function holdPress({ id, words, to, session, draft, run }) {
  if (held.has(id)) return;
  const press = { id, words, to, session, draft, release: holdReload() }, due = Date.now() + WAIT;
  press.timer = setTimeout(async () => {
    if (document.hidden || Date.now() > due + LATE) { callOff(); return; }
    held.set(id, { ...press, sending: true });
    tell();
    let reason;
    try { reason = await run(); } catch { reason = 'The app could not send it. Check the session before you answer again.'; }
    drop(press);
    if (reason) { back.set(id, { words, to, draft, reason }); returned = { id }; }
    tell();
  }, WAIT);
  back.delete(id);
  held.set(id, press);
  tell();
}
export function undo(id) {
  const press = held.get(id);
  if (!press || press.sending) return;
  drop(press);
  returned = { id };
  tell();
}
/** Ends every press that is not being sent yet. */
function callOff() {
  for (const press of [...held.values()]) if (!press.sending) {
    drop(press);
    back.set(press.id, { words: press.words, to: press.to, draft: press.draft, reason: 'This was not sent, because you left the page before the 5 seconds were over.' });
    returned = { id: press.id };
  }
  tell();
}
document.addEventListener('visibilitychange', () => { if (document.hidden && held.size) callOff(); });
addEventListener('pagehide', () => { if (held.size) callOff(); });

/** The presses `held` now, and by a decision's id what came `back` unsent or failed, with its reason. `returned`: the last one that Undo or a failure gave back. */
export function useHeld() {
  const [now, draw] = useState(shown);
  useLayoutEffect(() => { watching.add(draw); draw(shown); return () => { watching.delete(draw); }; }, []);
  return now;
}
export const forget = (id) => { if (back.delete(id)) tell(); };
/** The message box sends this draft now, so what came back of it is over. */
export const forgetDraft = (path) => { for (const [id, { draft }] of [...back]) if (draft === path) forget(id); };

/** What a press is held under: the decision's id, or the need of another project, whose decision has a new id after each step. */
export const matterOf = ({ id, ask }) => ask?.id ?? id;

/** For you as it is with these presses made and without the sessions `gone`, as the next reading will most likely be. */
export function leftOf({ decisions, count }, held, gone = new Set()) {
  const ids = new Set(held.map(({ id }) => id)), leaves = (one) => ids.has(matterOf(one)) || one.about.every((key) => gone.has(key));
  return { decisions: decisions.filter((one) => !leaves(one)), ...(count === undefined ? {} : { count: count - decisions.filter((one) => leaves(one) && !one.answering).length }) };
}

/** A line for each press that is held, with Undo, and for each that failed and whose decision is not among `listed`, where it says so itself, nor of the draft `boxed`, whose message box shows here and says so. */
export function HeldNotes({ listed = [], boxed, floating }) {
  const { held, back } = useHeld(), lost = [...back].filter(([id, { draft }]) => (!draft || draft !== boxed) && !listed.some((one) => matterOf(one) === id));
  if (!held.length && !lost.length) return '';
  return html`<div class="held-notes ${floating ? 'floating' : ''}">
    ${held.map(({ id, words, to, sending }) => html`<div class="held-note" role="status" key=${id}><p><strong>“${words}”</strong><span>${sending ? 'Sending to' : 'Going to'} ${to}</span></p>
      ${!sending && html`<button type="button" class="ghost undo" onClick=${() => undo(id)}>Undo</button>`}</div>`)}
    ${lost.map(([id, { words, to, reason }]) => html`<div class="held-note failed" role="alert" key=${id}><p><strong>“${words}”</strong> <span>to ${to}</span><br />${reason}</p>
      <button type="button" class="ghost" onClick=${() => forget(id)}>Close</button></div>`)}</div>`;
}

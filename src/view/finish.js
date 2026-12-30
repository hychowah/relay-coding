// Mark as finished in the graph: the link on a session's panel with what it asks first, and the bar that takes it back.
// The server's finish is the sidebar's (`finishSession`, main.js).
import { html, useLayoutEffect, useRef, useState } from './ui.js';
import { useHeld } from './held-press.js';

/** Whether a session with this status can be finished: it is at rest. The server decides by the same (session-list.ts). */
export const canFinish = (status) => status === 'idle' || status === 'stopped';

/**
 * Finish on a session's panel, for one at rest, as `link` and the `question` it asks first. `id`: the panel's. `own`: what of it waits for the user. Its open questions are set aside with
 * it, so the user is asked first. A need of another project, or a message on its way, would keep it in the graph.
 */
export function useFinish({ id, found, own, status, app }) {
  const [asked, setAsked] = useState(null), sure = asked === id, setSure = (on) => setAsked(on ? id : null), alert = useRef(null), { held } = useHeld();
  useLayoutEffect(() => () => setAsked(null), [id]); // another panel, or this one again, asks anew
  useLayoutEffect(() => { if (sure) alert.current?.querySelector('button').focus({ preventScroll: true }); }, [sure]);
  if (!found || found.orchestrates || !canFinish(found.session.status) || !canFinish(status ?? found.session.status)) return {};
  const { session, name } = found;
  const asks = own.filter(({ kind }) => kind !== 'stopped'), need = asks.find(({ kind, answering }) => kind === 'project' && !answering);
  const first = held.some((press) => press.session === session.key) ? 'What you just pressed for it goes in a few seconds. Undo it, or finish once it has gone.' : need ? `It still needs ${need.ask.project?.name ?? need.ask.named} to change too. Answer or dismiss that first.`
    : asks.some(({ answering }) => answering) ? 'Your message to it is on its way. Finish once it has arrived.' : '';
  const finish = () => app.finishInGraph({ session, name, questions: asks.flatMap(({ kind, id }) => kind === 'question' ? [id] : []) });
  if (!sure) return { link: html`<button type="button" class="link" onClick=${() => asks.length || first ? setSure(true) : finish()}>Mark as finished</button>` };
  return { question: html`<div class="finish-sure" role="alert" ref=${alert}><span>${first || 'It still asks you something. Finish without an answer?'}</span>
    ${!first && html`<button type="button" onClick=${finish}>Finish</button>`}
    <button type="button" class="ghost" onClick=${() => setSure(false)}>${first ? 'Close' : 'Cancel'}</button></div>` };
}

/** A bar for each of `notes` (main.js): what was finished, with Undo, or `reason`, why that or its Undo failed. */
export const FinishedNotes = ({ notes, app }) => notes.length > 0 && html`<div class="finished-notes">${notes.map((note) => html`
  <div class="finished-note" role=${note.reason ? 'alert' : 'status'}><span>${note.reason ? `${note.name}: ${note.reason}` : `${note.name} is finished`}</span>
    ${note.reason ? html`<button type="button" class="ghost" onClick=${() => app.closeFinished(note)}>Close</button>`
      : html`<button type="button" class="ghost undo" disabled=${!note.saved} onClick=${() => app.undoFinished(note)}>Undo</button>`}</div>`)}</div>`;

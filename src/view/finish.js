// Mark as finished in the graph: the link on a session's panel with what it asks first, and the bar that takes it back.
// The server's finish is the sidebar's (`finishSession`, main.js).
import { html, useLayoutEffect, useRef, useState } from './ui.js';

/** Whether a session with this status can be finished: it is at rest. The server decides by the same (session-list.ts). */
export const canFinish = (status) => status === 'idle' || status === 'stopped';

/**
 * Finish on a session's panel, for one at rest. `own`: what of it waits for the user. Its open questions are set aside with
 * it, so the user is asked first. A need of another project, or a message on its way, would keep it in the graph.
 */
export function FinishLink({ found: { session, name }, own, status, app }) {
  const [sure, setSure] = useState(false), alert = useRef(null);
  useLayoutEffect(() => { if (sure) alert.current?.querySelector('button').focus({ preventScroll: true }); }, [sure]);
  if (!canFinish(session.status) || !canFinish(status ?? session.status)) return '';
  const asks = own.filter(({ kind }) => kind !== 'halted'), need = asks.find(({ kind, answering }) => kind === 'project' && !answering);
  const first = need ? `It still needs ${need.ask.project?.name ?? need.ask.named} to change too. Answer or dismiss that first.`
    : asks.some(({ answering }) => answering) ? 'Your message to it is on its way. Finish once it has arrived.' : '';
  const finish = () => app.finishInGraph({ session, name, questions: asks.flatMap(({ kind, id }) => kind === 'question' ? [id] : []) });
  if (!sure) return html`<button type="button" class="link" onClick=${() => asks.length ? setSure(true) : finish()}>Mark as finished</button>`;
  return html`<span class="finish-sure" role="alert" ref=${alert}><span>${first || 'It still asks you something. Finish without an answer?'}</span>
    ${!first && html`<button type="button" onClick=${finish}>Finish</button>`}
    <button type="button" class="ghost" onClick=${() => setSure(false)}>${first ? 'Close' : 'Cancel'}</button></span>`;
}

/** A bar for each of `notes` (main.js): what was finished, with Undo, or `reason`, why that or its Undo failed. */
export const FinishedNotes = ({ notes, app }) => notes.length > 0 && html`<div class="finished-notes">${notes.map((note) => html`
  <div class="finished-note" role=${note.reason ? 'alert' : 'status'}><span>${note.reason ? `${note.name}: ${note.reason}` : `${note.name} is finished`}</span>
    ${note.reason ? html`<button type="button" class="ghost" onClick=${() => app.closeFinished(note)}>Close</button>`
      : html`<button type="button" class="ghost undo" disabled=${!note.saved} onClick=${() => app.undoFinished(note)}>Undo</button>`}</div>`)}</div>`;

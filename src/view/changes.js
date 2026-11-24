// The Changes tab: the session's worktree's uncommitted files against HEAD, with one file's diff open at a time.
// It fetches when it opens and again when the session's snapshot changes (an event or the user's action),
// one fetch at a time. File names and diff lines are drawn as text.
import { Counts, DiffView, Fold, api, html, oneAtATime, pathOf, useEffect, useRef, useState } from './ui.js';
import { useReloadState } from './refresh.js';

const STATUS = { modified: 'M', added: 'A', deleted: 'D', untracked: 'U' };

export function Changes({ session, snapshot, list, setList }) {
  const [open, setOpen] = useReloadState(`${pathOf({ sessionId: session.id, conversation: session.conversation })}:file`, () => '');
  const [diff, setDiff] = useState(null), [error, setError] = useState('');
  const openRef = useRef(''), load = useRef(null);
  openRef.current = open;
  const path = (what, file) => `/api/workspaces/${encodeURIComponent(session.targetId)}/worktrees/${what}?` +
    new URLSearchParams({ worktree: session.worktree, ...(file ? { file } : {}) });
  load.current ??= oneAtATime(async () => {
    const { ok, body } = await api(path('changes'));
    if (!ok) return setError(body.error || 'The changes could not be read.'); // the last list stays
    setError('');
    setList(body.changes);
    const file = openRef.current;
    if (!file) return;
    if (!body.changes.some((change) => change.file === file)) { setOpen(''); return setDiff(null); }
    const answer = await api(path('file', file));
    if (file !== openRef.current) return;
    if (answer.ok) setDiff(answer.body.diff);
    else setError(answer.body.error || 'The file could not be read.');
  });
  useEffect(() => { load.current(); }, [snapshot]);
  const toggle = (file) => {
    const next = file === open ? '' : file;
    openRef.current = next;
    setOpen(next);
    setDiff(null);
    if (next) load.current();
  };
  return html`<div class="changes"><div class="column">
    ${error ? html`<p class="error" role="status">${error}</p>` : ''}
    ${!list ? html`<p class="quiet">Loading the changes…</p>` : !list.length ? html`<p class="quiet">No uncommitted changes in this worktree.</p>` : ''}
    ${(list ?? []).map((change) => html`<div key=${change.file} class="step card ${change.file === open ? 'open' : ''}">
      <button type="button" class="step-line" aria-expanded=${change.file === open} onClick=${() => toggle(change.file)}>
        <span class="status ${change.status}" title=${change.status}>${STATUS[change.status]}</span>
        <code class="detail">${change.file}</code>
        <span class="step-end">${change.status === 'untracked' ? 'new' : html`<${Counts} added=${change.added} removed=${change.removed} />`}
          <span class="chevron" aria-hidden="true"></span></span>
      </button>
      <${Fold} open=${change.file === open}>${change.file === open && html`<div class="step-body">${!diff ? html`<p class="quiet file">Loading…</p>`
        : diff.hunks.length ? html`<${DiffView} diff=${diff} />`
        // The server keeps only the counts of a very large diff.
        : diff.added || diff.removed ? html`<p class="quiet file"><${Counts} added=${diff.added} removed=${diff.removed} /> Too large to show.</p>`
        : html`<p class="quiet file">No text changes to show.</p>`}</div>`}</${Fold}>
    </div>`)}
  </div></div>`;
}

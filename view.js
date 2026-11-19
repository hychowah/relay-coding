// The review screen. All draft text is untrusted and is rendered as text only.
(() => {
  const root = document.getElementById('root');
  const params = new URLSearchParams(location.search);
  let shown;

  const context = () => shown ? { viewId: 'draft', state: { draftId: shown.draftId } } : { viewId: 'home' };
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const say = (message) => { const status = document.getElementById('status'); if (status) status.textContent = message; };

  function home() {
    shown = undefined;
    root.replaceChildren(el('p', { className: 'muted', textContent: 'Ask in the conversation to prepare a coding request. It opens here for you to review and start.' }));
  }

  function render(draft, message = '') {
    const box = root.querySelector('textarea');
    const edited = box && shown?.draftId === draft.draftId && draft.status === 'draft' ? box.value : draft.request;
    shown = draft;
    const parts = [el('h1', { textContent: draft.title }),
      el('p', { className: 'meta', textContent: `${draft.target.name} · ${draft.agentName} · permission mode ${draft.permissionMode}` })];
    if (draft.status === 'draft') {
      const request = el('textarea', { id: 'request', value: edited, rows: 12 });
      const start = el('button', { type: 'button', className: 'primary', textContent: 'Start' });
      const discard = el('button', { type: 'button', textContent: 'Discard' });
      const controls = [request, start, discard];
      start.onclick = () => act('start', { text: request.value }, controls);
      discard.onclick = () => act('discard', {}, controls);
      parts.push(el('p', { className: 'muted', textContent: 'Read the request and edit it if needed. Start sends exactly this text to a new session. Nothing starts until you press Start.' }),
        el('label', { htmlFor: 'request', textContent: 'Request' }), request, el('div', { className: 'actions' }, start, discard));
    } else if (draft.status === 'starting') {
      parts.push(el('p', { textContent: 'Starting the session. Reopen this request to see the result.' }));
    } else if (draft.status === 'discarded') {
      parts.push(el('p', { textContent: 'This request was discarded. Nothing was started.' }));
    } else if (draft.status === 'failed') {
      parts.push(el('p', { className: 'error', textContent: draft.reason }));
    }
    if (draft.sessionUrl) {
      const link = el('a', { href: draft.sessionUrl, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in hapi ↗' });
      parts.push(el('p', { className: 'meta' }, draft.startedAt ? `Started ${new Date(draft.startedAt).toLocaleString()} · ` : '', link),
        el('iframe', { src: draft.sessionUrl, title: 'Coding session in hapi' }));
    }
    if (draft.status !== 'draft') parts.push(el('details', {}, el('summary', { textContent: 'Request' }), el('pre', { textContent: draft.request })));
    const status = el('p', { id: 'status', textContent: message });
    status.setAttribute('role', 'status');
    parts.push(status);
    root.replaceChildren(...parts);
  }

  async function act(action, body, controls) {
    for (const control of controls) control.disabled = true;
    say(action === 'start' ? 'Starting…' : 'Discarding…');
    try {
      const response = await fetch(`/api/drafts/${encodeURIComponent(shown.draftId)}/${action}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await response.json();
      if (result.draft) return render(result.draft, result.error || '');
      say(result.error || 'Something went wrong.');
    } catch {
      say('The coding app did not answer.');
    }
    for (const control of controls) control.disabled = false;
  }

  if (window.parent !== window && typeof RelayApp !== 'undefined') {
    RelayApp.connect({
      token: params.get('token'), parentOrigin: params.get('parentOrigin'), getContext: context,
      async present(intent, { signal }) {
        if (intent.viewId === 'home') { home(); return context(); }
        const id = intent.state?.draftId;
        if (intent.viewId !== 'draft' || typeof id !== 'string') throw new Error('Unknown view. Present the intent returned by sessions.draft.');
        const response = await fetch(`/api/drafts/${encodeURIComponent(id)}`, { signal });
        const draft = await response.json();
        if (!response.ok) throw new Error(draft.error || 'This request cannot be opened.');
        signal.throwIfAborted();
        render(draft);
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
        signal.throwIfAborted();
        return context();
      },
    });
  }
})();

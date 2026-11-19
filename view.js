// The review screen and the session list. All draft and session text is untrusted and is rendered as text only.
// Context: a draft reports its id, a session opened from the list reports only its hapi id, the list reports home.
(() => {
  const root = document.getElementById('root');
  const params = new URLSearchParams(location.search);
  const known = new Map(); // the last list, by session id, for titles
  let shown, opened, bridge, listing = 0;

  const context = () => shown ? { viewId: 'draft', state: { draftId: shown.draftId } }
    : opened ? { viewId: 'session', state: { sessionId: opened } } : { viewId: 'home' };
  const el = (tag, props = {}, ...children) => {
    const node = Object.assign(document.createElement(tag), props);
    node.append(...children);
    return node;
  };
  const say = (message) => { const status = document.getElementById('status'); if (status) status.textContent = message; };
  const settle = () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));

  // Each new screen bumps this, so a list that arrives late does not replace it.
  const leave = () => { shown = opened = undefined; return ++listing; };
  // The user's own view changes are published; present() must not publish.
  const byUser = (show) => () => { show(); bridge?.updateContext(context()); };

  function home() {
    const load = leave();
    const note = el('p', { className: 'meta', textContent: 'Loading sessions…' });
    note.setAttribute('role', 'status');
    const list = el('div');
    const refresh = el('button', { type: 'button', textContent: 'Refresh' });
    refresh.onclick = home;
    root.replaceChildren(el('p', { className: 'muted', textContent: 'Ask in the conversation to prepare a coding request. It opens here for you to review and start.' }),
      el('div', { className: 'heading' }, el('h2', { textContent: 'Sessions' }), refresh), note, list);
    (async () => {
      let message;
      try {
        const response = await fetch('/api/sessions');
        const body = await response.json();
        if (load !== listing) return;
        if (!response.ok) message = body.error || 'The sessions could not be listed.';
        else {
          known.clear();
          // One section per project, most recently used first; the server sends them in that order.
          list.replaceChildren(...body.groups.map((group) => el('section', {},
            el('h3', { textContent: group.project || 'Other folder' }),
            el('ul', { className: 'sessions' }, ...group.sessions.map((session) => {
              if (session.sessionId) known.set(session.sessionId, session);
              // A worktree's folder differs from its project's name, so it is shown.
              const folder = session.folder !== group.project ? session.folder : '';
              // For a running conversation outside hapi, hapi reports only when it started.
              const used = session.lastUsedAt ? (session.outside && session.active ? 'started ' : 'used ')
                + new Date(session.lastUsedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : '';
              const open = el('button', { type: 'button', className: 'session' },
                el('span', { className: 'name', textContent: session.title || session.folder || 'Untitled session' }),
                el('span', { className: 'meta', textContent: [folder, session.agent, state(session), used].filter(Boolean).join(' · ') }));
              if (session.unavailable) {
                open.disabled = true;
                open.append(el('span', { className: 'meta', textContent: session.unavailable + '.' }));
              } else open.onclick = session.outside ? () => openOutside(session, open) : byUser(() => openSession(session));
              return el('li', {}, open);
            })))));
          message = [body.groups.length ? '' : 'No sessions.', body.warning || ''].filter(Boolean).join(' ');
        }
      } catch {
        message = 'The coding app did not answer.';
      }
      if (load === listing) note.textContent = message;
    })();
  }

  // hapi knows whether its own sessions are active. Outside hapi it knows only which conversations it can
  // attach to: a Claude Code conversation running in a terminal is not one of them, so it is not called inactive.
  const state = (session) => !session.outside && !session.unavailable ? (session.active ? 'active' : 'inactive')
    : 'outside hapi' + (session.active ? ', can attach' : '');

  // hapi gives a conversation started outside it a hapi session when it is opened.
  async function openOutside(session, button) {
    const load = listing;
    button.disabled = true;
    const note = root.querySelector('[role=status]');
    note.textContent = 'Opening…';
    let message;
    try {
      const response = await fetch('/api/sessions/open', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(session.outside) });
      const body = await response.json();
      if (load !== listing) return;
      if (response.ok) {
        const opened = { ...session, sessionId: body.sessionId, url: body.url };
        known.set(opened.sessionId, opened);
        return byUser(() => openSession(opened))();
      }
      message = body.error || 'This conversation could not be opened.';
    } catch {
      message = 'The coding app did not answer.';
    }
    if (load !== listing) return;
    button.disabled = false;
    note.textContent = message;
  }

  function openSession(session) {
    leave();
    opened = session.sessionId;
    const back = el('button', { type: 'button', className: 'back', textContent: '← Sessions' });
    back.onclick = byUser(home);
    const link = el('a', { href: session.url, target: '_blank', rel: 'noopener noreferrer', textContent: 'Open in hapi ↗' });
    const about = [session.folder, session.agent].filter(Boolean).join(' · ');
    root.replaceChildren(back, el('h1', { textContent: session.title || session.folder || 'hapi session' }),
      el('p', { className: 'meta' }, about ? about + ' · ' : '', link),
      el('iframe', { src: session.url, title: 'Coding session in hapi' }));
  }

  function render(draft, message = '') {
    const box = root.querySelector('textarea');
    const edited = box && shown?.draftId === draft.draftId && draft.status === 'draft' ? box.value : draft.request;
    leave();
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

  home();
  if (window.parent !== window && typeof RelayApp !== 'undefined') {
    bridge = RelayApp.connect({
      token: params.get('token'), parentOrigin: params.get('parentOrigin'), getContext: context,
      async present(intent, { signal }) {
        if (intent.viewId === 'home') { home(); return context(); }
        if (intent.viewId === 'session') {
          // Restoring a tab: the address comes from this app, not hapi, so it opens even when hapi is down.
          const id = intent.state?.sessionId;
          if (typeof id !== 'string') throw new Error('A session view needs state.sessionId.');
          const response = await fetch(`/api/session-url?sessionId=${encodeURIComponent(id)}`, { signal });
          const body = await response.json();
          if (!response.ok) throw new Error(body.error || 'This session cannot be opened.');
          signal.throwIfAborted();
          openSession({ ...known.get(id), sessionId: id, url: body.url });
          await settle();
          signal.throwIfAborted();
          return context();
        }
        const id = intent.state?.draftId;
        if (intent.viewId !== 'draft' || typeof id !== 'string') throw new Error('Unknown view. Present the intent returned by sessions.draft.');
        const response = await fetch(`/api/drafts/${encodeURIComponent(id)}`, { signal });
        const draft = await response.json();
        if (!response.ok) throw new Error(draft.error || 'This request cannot be opened.');
        signal.throwIfAborted();
        render(draft);
        await settle();
        signal.throwIfAborted();
        return context();
      },
    });
  }
})();

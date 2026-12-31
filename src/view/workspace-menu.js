// The workspace menu at the top of the left bar: the picker that shows the open workspace, and under it every workspace
// with what its agents are doing. Typing while it is open searches it: the picker becomes the search field in place.
import { BarIcon, Fold, WorkingMark, html, useArmed, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { workspaceActivity } from './workspace-activity.js';
import { searchWorkspaces } from './workspace-search.js';

// A touch screen has no keyboard to type on until a field asks for one, so there a button opens the search field.
const touch = matchMedia('(pointer: coarse)').matches;

export function WorkspaceMenu({ app, state }) {
  const [menu, setMenu] = useState(false);
  // `text` is what was typed, `asked` that the search button opened the field, `at` the highlighted row (-1 for none)
  // and `height` the menu's height before the search, which it keeps so that nothing below it moves.
  const [{ text, asked, at, height }, setSearch] = useState(noSearch);
  const change = (part) => setSearch((current) => ({ ...current, ...part }));
  const close = () => setMenu(false);
  useEffect(() => { if (!state.barOpen) close(); }, [state.barOpen]);
  // A press anywhere outside the picker and its menu closes the menu; that press still does its own job.
  const picker = useRef(null), list = useRef(null), field = useRef(null), toggle = useRef(null);
  useEffect(() => {
    if (!menu) return setSearch(noSearch);
    if (!touch) field.current.focus({ preventScroll: true });
    const outside = (event) => {
      if (!picker.current?.contains(event.target) && !list.current?.contains(event.target)) close();
    };
    document.addEventListener('pointerdown', outside, true);
    return () => document.removeEventListener('pointerdown', outside, true);
  }, [menu]);
  useLayoutEffect(() => { if (list.current) list.current.scrollTop = 0; }, [text]);

  const { workspaces, space, bar } = state;
  const workspace = workspaces.find((entry) => entry.id === space);
  const { byId: activity, elsewhere } = workspaceActivity(space, workspaces.map((entry) => entry.id));
  const choose = (id) => { close(); app.chooseSpace(id); };
  const searching = menu && !!text.trim(), typing = menu && (searching || asked);
  const matches = searching ? searchWorkspaces(text, workspaces, space) : workspaces.map((entry) => ({ workspace: entry, name: [], folder: [] }));
  // The menu's rows in order, for the keys: the workspaces, then the actions. A search offers an action only when it
  // finds nothing.
  const rows = matches.map(({ workspace: entry }) => ({ name: entry.name, shown: entry.id === space, open: () => choose(entry.id) }));
  const recent = rows.length, folder = searching ? 0 : recent + 1;
  if (!searching) rows.push({ open: () => choose('all') });
  if (!searching || !matches.length) rows.push({ name: 'the folder chooser', open: () => { close(); app.chooseFolder(); } });
  const pick = Math.min(at, rows.length - 1);

  const endSearch = () => {
    setSearch(noSearch);
    if (touch) field.current.blur(); else field.current.focus();
  };
  const onKeyDown = (event) => {
    if (event.isComposing || event.keyCode === 229) return; // the input method's own keys
    if (event.key === 'Escape') {
      event.preventDefault();
      if (typing) return endSearch();
      close();
      toggle.current.focus();
    } else if (event.key === 'Enter') {
      event.preventDefault();
      rows[pick]?.open();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const next = Math.max(0, Math.min(rows.length - 1, pick + (event.key === 'ArrowDown' ? 1 : -1)));
      change({ at: next });
      list.current.querySelectorAll('li[data-row]')[next]?.scrollIntoView({ block: 'nearest' });
    }
  };
  const onInput = (event) => {
    const typed = event.target.value;
    change({ text: typed, at: typed.trim() ? 0 : -1, height: height ?? list.current.offsetHeight });
  };
  // The mouse moves the highlight that the keys move, once there is one.
  const row = (index, kind = '') => ({ 'data-row': index, class: `${kind} ${index === pick ? 'pick' : ''}`.trim(),
    onPointerMove: () => { if (pick >= 0 && index !== pick) change({ at: index }); } });
  const hint = !searching ? '' : rows[pick].shown ? 'Already open'
    : touch ? (matches.length ? 'Tap a workspace to open it' : '') : html`<kbd>Enter</kbd> opens ${rows[pick].name}`;

  return html`<div class="workspace" ref=${picker}>
    <div class="workspace-card" data-open=${menu}>
      ${typing ? html`<div key="field" class="workspace-picker" onClick=${() => field.current.focus()}>
        <span class="workspace-name"><span class="picker-label"><${BarIcon} name="search" /><span class="picker-text">Search</span>
          <${Activity} compact tally=${elsewhere} label=${space === 'all' ? 'In all workspaces' : 'In other workspaces'} /></span>
          <strong aria-hidden="true">\u00a0</strong>
          <small class="search-hint" role="status">${hint || '\u00a0'}</small></span></div>`
      : html`<button key="picker" type="button" class="workspace-picker" ref=${toggle} aria-expanded=${menu}
        aria-label=${menu ? `Open workspace… ${workspace?.name ?? 'All projects'}` : undefined} onClick=${() => setMenu(!menu)}>
        <span class="workspace-name"><span class="picker-label"><${BarIcon} name=${menu && !touch ? 'search' : 'folder'} />
          <span class="picker-text">${menu ? (touch ? 'Open' : 'Type to search…') : 'Open workspace…'}</span>
          <${Activity} compact tally=${elsewhere} label=${space === 'all' ? 'In all workspaces' : 'In other workspaces'} /></span>
          <strong>${workspace?.name ?? 'All projects'}</strong>
          <small title=${bar?.folder ?? ''}>${space === 'all' ? 'Recent sessions' : bar?.device ? `${bar.device.name} · ${bar.folder}` : bar?.folder ?? ''}</small></span>
        <span class="chevron" aria-hidden="true"></span></button>`}
      ${menu && html`<input key="search" ref=${field} type="text" class="workspace-search ${typing ? 'shown' : ''}" value=${text} aria-label="Search workspaces"
        placeholder=${typing ? 'Name, folder or device' : ''} maxlength="200" autocomplete="off" autocapitalize="off" autocorrect=${false}
        spellcheck=${false} enterkeyhint="go" onInput=${onInput} onKeyDown=${onKeyDown} />`}
      ${typing ? html`<button key="clear" type="button" class="search-end" aria-label="Clear the search" title="Clear the search" onClick=${endSearch}>✕</button>`
        : menu && touch && html`<button key="find" type="button" class="search-start" aria-label="Search workspaces"
          onClick=${() => { change({ asked: true, height: list.current.offsetHeight }); field.current.focus(); }}><${BarIcon} name="search" /></button>`}
    </div>
    <button type="button" class="icon hide-bar" aria-expanded="true" aria-controls="session-sidebar" title="Hide the sidebar" onClick=${app.toggleBar}>«</button>
  </div>
  <${Fold} open=${menu}><ul class="menu" ref=${list} style=${{ height: height ? `${height}px` : '' }}
    onMouseDown=${(event) => { if (!touch) event.preventDefault(); /* the search field keeps the keyboard */ }}>
    ${matches.map(({ workspace: entry, name, folder: inFolder }, index) => {
      const busy = !inFolder.length && counts(activity.get(entry.id));
      return html`<li key=${entry.id} ...${row(index, entry.id === space ? 'chosen' : '')}><button type="button" class="space" aria-label=${entry.name}
        aria-current=${entry.id === space ? 'true' : undefined}
        aria-describedby=${busy ? `activity-${entry.id}` : undefined} onClick=${() => choose(entry.id)}>
        <span class="space-name" title=${entry.name}>${marked(entry.name, name)}</span>${busy
          ? html`<${Activity} id=${`activity-${entry.id}`} tally=${activity.get(entry.id)} label=${entry.name} />`
          : html`<small class="space-folder" title=${entry.folderLabel}>${marked(entry.folderLabel, inFolder)}</small>`}</button>
        <${Remove} onRemove=${() => app.removeWorkspace(entry.id)} /></li>`; })}
    ${searching && !matches.length ? html`<li key="none" class="none">No workspace matches “${text.trim()}”.</li>` : ''}
    ${searching ? '' : html`<li key="recent" ...${row(recent, `menu-action ${space === 'all' ? 'chosen' : ''}`)}><button type="button" aria-current=${space === 'all' ? 'true' : undefined}
      onClick=${() => choose('all')}>Recent sessions in all projects</button></li>`}
    ${searching && matches.length ? '' : html`<li key="folder" ...${row(folder, 'menu-action')}><button type="button" onClick=${rows[folder].open}>Choose a folder…</button></li>`}
  </ul></${Fold}>`;
}
const noSearch = { text: '', asked: false, at: -1, height: null };

// `text` with its [start, end] `ranges` marked.
export function marked(text, ranges) {
  const parts = [];
  let done = 0;
  for (const [start, end] of [...ranges].sort((a, b) => a[0] - b[0])) {
    if (end <= done) continue;
    parts.push(text.slice(done, Math.max(start, done)), html`<mark>${text.slice(Math.max(start, done), end)}</mark>`);
    done = end;
  }
  return [...parts, text.slice(done)];
}

// Session counts and the finished flag for a workspace, or for the ones not shown. Nothing when there is none.
// The picker's narrow line shows only the numbers; its label and title say what they count.
const counts = (tally) => !!(tally?.working || tally?.waiting || tally?.finished);
function Activity({ id, tally, label, compact = false }) {
  if (!counts(tally)) return '';
  const finished = compact ? `${tally.finished} with an agent finished` : 'an agent finished';
  const text = `${label}: ${[tally.working && `${tally.working} working`, tally.waiting && `${tally.waiting} waiting for you`,
    tally.finished && finished].filter(Boolean).join(', ')}`;
  // The picker's badges are compact; a menu row says it in words on its second line.
  if (!compact) return html`<span class="workspace-status" id=${id} role="img" aria-label=${text} title=${text}>
    ${tally.working ? html`<span class="working"><${WorkingMark} />${tally.working} working</span>` : ''}
    ${tally.waiting ? html`<span class="waiting"><span class="dot"></span>${tally.waiting} waiting</span>` : ''}
    ${tally.finished ? html`<span class="finished">✓ Finished</span>` : ''}</span>`;
  return html`<span class="workspace-activity" id=${id} role="img" aria-label=${text} title=${text}>
    ${tally.working ? html`<span class="badge running"><${WorkingMark} />${tally.working}</span>` : ''}
    ${tally.waiting ? html`<span class="badge waiting">${tally.waiting}</span>` : ''}
    ${tally.finished ? html`<span class="badge finished">✓${tally.finished}</span>` : ''}</span>`;
}

// Takes a workspace off the menu: the first click turns the button into a red Confirm in place, the second removes it.
// It grows to the left, so the pointer stays on it. Leaving it, or pressing elsewhere, cancels.
function Remove({ onRemove }) {
  const { armed, setArmed, disarms } = useArmed();
  return html`<button type="button" ...${disarms} class="remove ${armed ? 'armed' : ''}" title="Remove from this menu"
    onClick=${() => armed ? onRemove() : setArmed(true)}>${armed ? 'Confirm' : '✕'}</button>`;
}

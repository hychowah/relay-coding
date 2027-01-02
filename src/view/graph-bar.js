// The bar under the graph: every workspace that is not on the map, as many as fit whole and all of them behind "N more",
// and the search over every workspace. What is in it and in which order is the server's (`quiet`, src/session-graph.ts),
// what matches a search is workspace-search.js's. It says what the user chose and never what that does. Every project of
// the bar has one `[data-place]` chip here, also one that does not fit, which graph-motion.js and graph-carry.js go by; an
// entry of the list has `[data-pull]`, which only the hand takes.
import { html, lastActive, useEffect, useLayoutEffect, usePressOutside, useRef, useState } from './ui.js';
import { touch, useListbox } from './menus.js';
import { marked } from './workspace-menu.js';
import { searchWorkspaces } from './workspace-search.js';

const IN_COLUMN = 5; // entries in a column of the list, for as long as four columns hold them

export const waitingFor = (count) => `${count} message${count === 1 ? '' : 's'} waiting`;
const active = ({ restedAt }) => restedAt === undefined ? 'No session' : lastActive(restedAt);
/** What a project of the bar is and when it was last active, in a few words. Nobody knows what it is while the mailbox cannot be read. */
export const restingWords = (project) => [active(project), project.messagesWaiting ? waitingFor(project.messagesWaiting)
  : { led: !project.orchestrator && 'Orchestrator not found here', free: 'No orchestrator', folder: 'Folder' }[project.kind]].filter(Boolean).join(' · ');

const Glass = () => html`<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>`;
const Ring = ({ kind }) => html`<span data-ring class=${kind ?? ''}></span>`;

/** Every workspace as the search takes it, those of the bar first. One that the workspace menu also has under other names
 * comes once for each, so that every name the user sees is found. */
function findable({ projects, quiet, workspaces }, spaces) {
  const onMap = new Set(projects.map(({ key }) => key)), resting = new Map(quiet.map((project, index) => [project.key, { project, index }]));
  const last = (key) => resting.get(key)?.index ?? Infinity;
  return [...workspaces].sort((a, b) => Math.sign(last(a.key) - last(b.key)) || 0).flatMap(({ key, name, project, targets = [], hidden, waiting }) => {
    const listed = spaces.filter(({ id }) => targets.includes(id)), own = { key, hidden, waiting, onMap: onMap.has(key), project: resting.get(key)?.project };
    return [{ name, folderLabel: (listed.find((space) => space.name === name) ?? listed[0])?.folderLabel ?? project }, ...listed.filter((space) => space.name !== name)].map(({ name, folderLabel }) => ({ ...own, name, folderLabel }));
  });
}

/** What the search finds for `text`, best first, each workspace once. */
function hitsFor(text, graph, spaces) {
  const seen = new Set();
  return searchWorkspaces(text, findable(graph, spaces)).filter(({ workspace: { key } }) => !seen.has(key) && seen.add(key));
}

/**
 * `graph`: the last reading. `spaces`: the workspace menu's entries. `onGo(key)` hears which workspace the user chose, wherever
 * it is. `picked`: the key of what a panel shows; `faded`: the panel is about something else. `passed`: a line to You passes the
 * bar. `carried`: what is in the hand (graph-carry.js), which has a place here while it comes from the map.
 */
export function Bar({ graph, spaces, phone, height, onGo, picked, faded, passed, carried }) {
  const { quiet } = graph, root = useRef(null), line = useRef(null), field = useRef(null), list = useRef(null), sheet = useRef(null), from = useRef(null), left = useRef(false);
  const [open, setOpen] = useState(false), [typed, setTyped] = useState(''), [fits, setFits] = useState(0), [most, setMost] = useState(Infinity), [scrolls, setScrolls] = useState(false);
  const text = open ? typed.trim() : '', hits = text ? hitsFor(text, graph, spaces) : [];
  const entries = text ? hits : quiet.map((project) => ({ workspace: { key: project.key, name: project.name, project }, name: [], folder: [] }));

  const close = () => { if (phone && sheet.current.matches(':popover-open')) sheet.current.hidePopover(); setOpen(false); setTyped(''); menu.setAt(); };
  /** `typing`: the keyboard goes to the field, for which a phone wants the focus within the press itself. Else the list gets it. */
  const show = (typing) => {
    if (!open) from.current = document.activeElement;
    if (phone && !sheet.current.matches(':popover-open')) sheet.current.showPopover();
    setOpen(true);
    if (typing) field.current.focus({ preventScroll: true });
  };
  useLayoutEffect(() => { if (open && document.activeElement !== field.current) list.current.focus({ preventScroll: true }); }, [open]);
  const back = () => { close(); if (from.current?.isConnected && from.current !== document.body) from.current.focus({ preventScroll: true }); else document.activeElement?.blur(); };
  const choose = (key) => { close(); onGo(key); };
  const menu = useListbox({ box: root, count: entries.length, keyOf: (index) => entries[index].workspace.key, choose: (index) => choose(entries[index].workspace.key) });
  usePressOutside(open, root, close);
  useEffect(() => { if (carried) close(); }, [!!carried]);

  // "/" opens the search from anywhere on the graph where it is no letter of what the user types.
  const slash = useRef(null);
  slash.current = (event) => {
    if (event.key !== '/' || event.ctrlKey || event.metaKey || event.altKey || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
    if (event.target.isContentEditable || event.target.closest?.('input, textarea, select, [popover]') || document.querySelector('dialog[open]') || root.current.closest('[inert]')) return;
    event.preventDefault();
    show(true);
  };
  useEffect(() => {
    const key = (event) => slash.current(event);
    document.addEventListener('keydown', key);
    return () => document.removeEventListener('keydown', key);
  }, []);

  const keys = (event) => {
    if (event.isComposing || event.keyCode === 229) return; // the input method's own keys
    if (!open) {
      if (event.target !== field.current || !['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
      event.preventDefault();
      show(true);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (typed) { setTyped(''); menu.setAt(); } else back();
    } else if (event.key === 'Tab') { if (!phone) close(); }
    else if (!event.target.closest('button')) menu.keys(event);
  };

  // What comes from the map stands where it will be by its last activity, but always in sight.
  const comes = carried && !carried.up && !carried.why && carried, restedAt = comes && graph.projects.find(({ key }) => key === comes.key)?.restedAt;
  const place = comes ? Math.min(most, quiet.filter((project) => (project.restedAt ?? 0) > (restedAt ?? 0)).length) : -1;
  useLayoutEffect(() => { setMost(Infinity); }, [comes?.key]);
  useLayoutEffect(() => {
    const measure = () => {
      const all = [...line.current.children], width = line.current.clientWidth, whole = all.filter((chip) => chip.offsetLeft + chip.offsetWidth <= width).length;
      // At once, because graph.js gives the keyboard back in this same commit. One that had it and no longer fits leaves it to "N more".
      for (const [index, chip] of all.entries()) {
        if (index >= whole && chip === document.activeElement) left.current = true;
        chip.inert = index >= whole;
      }
      const more = root.current.querySelector('.more');
      if (left.current && more) { left.current = false; more.focus({ preventScroll: true }); }
      setFits(whole);
      if (place >= whole) setMost(Math.max(0, whole - 1));
      if (list.current) setScrolls(list.current.scrollHeight > list.current.clientHeight);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(line.current);
    return () => observer.disconnect();
  });

  const chips = [...quiet];
  if (comes) chips.splice(place, 0, { comes });
  const more = chips.length - fits;
  const wanted = Math.max(1, Math.min(4, Math.ceil(quiet.length / IN_COLUMN))), columns = text || phone ? 1 : wanted;
  const at = `bar-${menu.at}`, note = !text ? '' : !hits.length ? html`<strong>No workspace matches “${text}”.</strong> This looks through all ${graph.workspaces.length} workspaces, also those on the graph and the hidden ones. To add a folder, open Workspace.`
    : hits.every(({ near }) => near) ? 'No exact match. Closest names:' : '';
  const Input = html`<label class="bar-field"><${Glass} /><input ref=${field} type="text" role="combobox" aria-label="Find a workspace" aria-expanded=${open} aria-autocomplete="list" aria-controls="bar-list" aria-activedescendant=${open && entries.length ? at : undefined}
      value=${typed} placeholder="Find a workspace" maxlength="200" autocomplete="off" autocapitalize="off" autocorrect=${false} spellcheck=${false} enterkeyhint="go"
      onClick=${() => { if (!open) show(true); }} onInput=${(event) => { setTyped(event.target.value); menu.setAt(); if (!open) show(true); }} />${!phone && html`<kbd aria-hidden="true">${open ? 'Esc' : '/'}</kbd>`}</label>`;
  const List = open && html`<div class=${note ? 'bar-note' : undefined} role="status">${note}</div>
    <div id="bar-list" ref=${list} role="listbox" aria-label=${text ? 'Workspaces found' : 'Workspaces not on the graph'} tabindex="-1" aria-activedescendant=${entries.length ? at : undefined} class="bar-list ${scrolls ? 'scrolls' : ''}"><div style=${{ columns: `${columns}` }}>
      ${entries.map(({ workspace, name, folder }, index) => html`<${Entry} key=${workspace.key} workspace=${workspace} name=${name} folder=${folder} id=${`bar-${index}`} at=${index === menu.at} option=${menu.option(index)} />`)}</div></div>`;
  return html`<div class="graph-rest ${open ? 'open' : ''} ${carried && !carried.up ? carried.why ? 'refuses' : 'takes' : ''} ${carried && !carried.up && carried.over ? 'over' : ''} ${passed ? 'passed' : ''} ${faded ? 'faded' : ''}" ref=${root} style=${{ height: `${height}px` }}
      role="group" aria-label="Workspaces" onKeyDown=${keys}>
    ${phone ? html`<button type="button" class="bar-find" aria-label="Find a workspace" onClick=${() => show(true)}><${Glass} /></button>` : Input}
    <div class="chips" ref=${line}>
      ${chips.map((project, index) => project.comes ? html`<span key="comes" class="comes"><i></i><strong>${project.comes.name}</strong><small>Rests here</small></span>`
        : html`<button type="button" key=${project.key} data-place=${project.key} inert=${index >= fits} aria-current=${picked === project.key ? 'true' : undefined} onClick=${() => choose(project.key)}>
          <${Ring} kind=${project.kind} /><span class="words"><strong title=${project.name}>${project.name}</strong><small>${project.messagesWaiting ? waitingFor(project.messagesWaiting) : active(project)}</small></span></button>`)}</div>
    ${(more > 0 || (open && !phone)) && html`<button type="button" class="more" aria-expanded=${open} onClick=${() => open ? back() : show(!phone && !touch)}>${open && !phone ? 'Close' : `${more} more`}
      <svg aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d=${open && !phone ? 'M2.5 4.5L6 8l3.5-3.5' : 'M2.5 7.5L6 4l3.5 3.5'} /></svg></button>`}
    ${phone ? html`<div class="bar-sheet" popover="manual" ref=${sheet} onClick=${(event) => { if (event.target === sheet.current) back(); }}><div>
        <div class="bar-head">${Input}<button type="button" class="ghost" onClick=${back}>Close</button></div>${List}</div></div>`
      : open && html`<div class="bar-tray" style=${text ? undefined : { width: `${columns * 300}px` }}>${List}</div>`}
  </div>`;
}

/** One workspace of the list: what it is, or for one that is not in the bar where it is and what a press does. */
function Entry({ workspace: { key, name: title, folderLabel, project, onMap, hidden, waiting }, name, folder, id, at, option }) {
  const says = hidden ? html`<b>Hidden</b>${waiting > 0 && html` · <strong>${waiting} waiting for you</strong>`}` : onMap ? 'On the graph' : project && restingWords(project);
  return html`<div role="option" id=${id} aria-selected=${at} class="${at ? 'at' : ''} ${hidden ? 'hidden-workspace' : ''}" data-pull=${project ? key : undefined} ...${option}>
    <${Ring} kind=${hidden ? 'hidden' : onMap ? 'on' : project?.kind} /><span class="words"><strong title=${title}>${marked(title, name)}</strong><small>${folder.length ? html`${marked(folderLabel, folder)} · ` : ''}${says}</small></span>
    ${(hidden || onMap) && html`<span class="does">${hidden ? 'Show again' : 'Go to it'}</span>`}</div>`;
}

// The app's own menus for a form over the graph, in place of the browser's: one of a few options, and one of many
// workspaces with a search. Both open in the top layer, so no scrolling part of the form cuts them off.
// Keys: arrows move and wrap, Enter chooses, Escape closes only the menu, and Tab closes it and goes on.
import { html, useLayoutEffect, usePressOutside, useRef, useState } from './ui.js';
import { marked } from './workspace-menu.js';
import { searchWorkspaces } from './workspace-search.js';

// A touch screen's keyboard would cover the list, so there the search field waits for a tap.
export const touch = matchMedia('(pointer: coarse)').matches;
const EDGE = 8, GAP = 6; // px kept to the window's edge and to the button
export const Chevron = () => html`<svg class="menu-chevron" aria-hidden="true" width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 4.5L6 8l3.5-3.5" /></svg>`;

/** The highlighted row of an open list in `box` with `count` rows. It stays on what `keyOf(index)` names when rows come or go, and is
 * the first when that is gone or after `setAt()`: `keys` takes the arrows, which wrap, and Enter, which calls
 * `choose(index)`, and `option(index)` is what a row needs for the pointer. `at` is -1 without rows. */
export function useListbox({ box, count, choose, keyOf = (index) => index }) {
  const [key, setKey] = useState(), found = Array.from({ length: count }, (_, index) => keyOf(index)).indexOf(key);
  const at = Math.min(Math.max(found, 0), count - 1), setAt = (index) => setKey(index === undefined ? undefined : keyOf(index));
  const to = (index) => {
    setAt(index);
    box.current.querySelectorAll('[role=option]')[index]?.scrollIntoView({ block: 'nearest' });
  };
  return { at, setAt,
    keys(event) {
      const step = { ArrowDown: 1, ArrowUp: -1 }[event.key];
      if (event.key === 'Enter' || (event.key === ' ' && event.target.tagName !== 'INPUT')) { event.preventDefault(); if (count) choose(at); }
      else if (step && count) { event.preventDefault(); to((at + step + count) % count); }
    },
    option: (index) => ({ onPointerMove: () => { if (index !== at) setAt(index); }, onClick: () => choose(index) }) };
}

/** What both menus do: opening, the rows and giving the keyboard back. `first`: the chosen row, `choose(index)`. */
function useMenu({ first, count, choose }) {
  const [open, setOpen] = useState(false), box = useRef(null), button = useRef(null);
  const close = () => { setOpen(false); button.current.focus({ preventScroll: true }); };
  const rows = useListbox({ box, count, choose: (index) => { close(); choose(index); } }), { at, setAt } = rows;
  usePressOutside(open, box, () => setOpen(false));
  const keys = (event) => {
    if (event.isComposing || event.keyCode === 229) return; // the input method's own keys
    const { key } = event;
    if (!open) {
      if (key === 'ArrowDown' || key === 'ArrowUp') { event.preventDefault(); setAt(first); setOpen(true); }
      return;
    }
    if (key === 'Tab') { button.current.focus({ preventScroll: true }); setOpen(false); return; } // and on from the button
    if (key === 'Escape') { event.preventDefault(); close(); } else rows.keys(event);
  };
  return { open, at, setAt, close, box, keys,
    button: { ref: button, type: 'button', 'aria-haspopup': 'listbox', 'aria-expanded': open, onClick: () => { setAt(first); setOpen(!open); } },
    pick: (index) => ({ 'aria-selected': index === first, ...rows.option(index) }) };
}

/** The open menu, under its button or over it, wherever it has room. */
export function Popup({ box, up = false, className, children }) {
  const popup = useRef(null);
  useLayoutEffect(() => {
    const element = popup.current, place = () => {
      const from = box.current.querySelector('button').getBoundingClientRect(), { clientWidth: width, clientHeight: height } = document.documentElement;
      const under = height - from.bottom - GAP - EDGE, over = from.top - GAP - EDGE;
      element.style.minWidth = `${from.width}px`;
      element.style.maxHeight = '';
      const upwards = up ? over >= Math.min(element.offsetHeight, under) : under < Math.min(element.offsetHeight, over);
      element.style.maxHeight = `${upwards ? over : under}px`;
      element.style.left = `${Math.max(EDGE, Math.min(from.left, width - element.offsetWidth - EDGE))}px`;
      element.style.top = upwards ? 'auto' : `${from.bottom + GAP}px`;
      element.style.bottom = upwards ? `${height - from.top + GAP}px` : 'auto';
    };
    element.showPopover();
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, []);
  return html`<div class="menu-popup ${className}" popover="manual" ref=${popup}>${children}</div>`;
}

/** One of `options`, each {id, label}. It opens over its button. */
export function OptionMenu({ id, label, value, options, choose, disabled }) {
  const chosen = Math.max(0, options.findIndex((option) => option.id === value)), list = useRef(null);
  const menu = useMenu({ first: chosen, count: options.length, choose: (index) => choose(options[index].id) });
  useLayoutEffect(() => {
    if (!menu.open) return;
    list.current.focus({ preventScroll: true });
    list.current.children[chosen]?.scrollIntoView({ block: 'nearest' });
  }, [menu.open]);
  return html`<div class="option-menu" ref=${menu.box} onKeyDown=${menu.keys}>
    <button ...${menu.button} class="menu-button" disabled=${disabled} aria-label=${`${label}: ${options[chosen]?.label ?? ''}`}><span class="menu-label">${label}</span>
      <span class="menu-value"><span title=${options[chosen]?.label}>${options[chosen]?.label}</span><${Chevron} /></span></button>
    ${menu.open && html`<${Popup} box=${menu.box} up><div role="listbox" class="menu-list" tabindex="-1" ref=${list} aria-label=${label} aria-activedescendant=${`${id}-${menu.at}`}>
      ${options.map((option, index) => html`<div role="option" key=${option.id} id=${`${id}-${index}`} class=${index === menu.at ? 'at' : ''} ...${menu.pick(index)}>
        <span class="menu-name">${option.label}</span><span class="menu-mark" aria-hidden="true">${index === chosen ? '✓' : ''}</span></div>`)}</div></${Popup}>`}
  </div>`;
}

/** One of `workspaces`, each {id, name, folderLabel, sessions}, found by typing (workspace-search.js). */
export function ProjectMenu({ workspaces, value, choose }) {
  const [typed, setTyped] = useState(''), text = typed.trim(), popup = useRef(null);
  const found = text ? searchWorkspaces(text, workspaces) : workspaces.map((workspace) => ({ workspace, name: [], folder: [] }));
  const chosen = workspaces.find(({ id }) => id === value), first = found.findIndex(({ workspace }) => workspace.id === value);
  const menu = useMenu({ first, count: found.length, choose: (index) => choose(found[index].workspace.id) });
  useLayoutEffect(() => {
    if (!menu.open) return setTyped('');
    popup.current.querySelector(touch ? '[role=listbox]' : 'input').focus({ preventScroll: true });
    popup.current.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' });
  }, [menu.open]);
  const sized = (sessions) => sessions ? `${sessions} ${sessions === 1 ? 'session' : 'sessions'}` : '';
  const repeated = (name) => workspaces.filter((workspace) => workspace.name === name).length > 1;
  const note = !text ? '' : !found.length ? `No project matches “${text}”.` : found.every(({ near }) => near) ? 'No exact match. Closest names:' : '';
  const active = found.length ? `project-${Math.max(0, menu.at)}` : undefined;
  return html`<div class="project-menu" ref=${menu.box} onKeyDown=${menu.keys}>
    <button ...${menu.button} class="menu-button" aria-label=${`Project: ${chosen?.name ?? 'none'}`}><strong>${chosen?.name ?? 'Choose a project'}</strong><small>${sized(chosen?.sessions)}</small><${Chevron} /></button>
    ${menu.open && html`<${Popup} box=${menu.box} className="project-popup"><div class="project-search" tabindex="-1" ref=${popup}>
      <label><svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="7" cy="7" r="4.5" /><path d="M10.5 10.5L14 14" /></svg>
        <input type="text" role="combobox" aria-label="Search projects" aria-expanded="true" aria-autocomplete="list" aria-controls="project-list" aria-activedescendant=${active} value=${typed}
          placeholder=${`Search ${workspaces.length} projects`} maxlength="200" autocomplete="off" autocapitalize="off" autocorrect=${false} spellcheck=${false} enterkeyhint="done"
          onInput=${(event) => { setTyped(event.target.value); menu.setAt(0); }} /></label>
      <p class="quiet" role="status">${note}</p>
      <div id="project-list" role="listbox" class="menu-list" tabindex="-1" aria-label="Projects" aria-activedescendant=${active}>
        ${found.map(({ workspace, name, folder }, index) => html`<div role="option" key=${workspace.id} id=${`project-${index}`} class=${index === Math.max(0, menu.at) ? 'at' : ''} ...${menu.pick(index)}>
          <span class="menu-name">${marked(workspace.name, name)}${(folder.length > 0 || repeated(workspace.name)) && html`<small>${marked(workspace.folderLabel, folder)}</small>`}</span>
          <small>${sized(workspace.sessions)}</small><span class="menu-mark" aria-hidden="true">${workspace.id === value ? '✓' : ''}</span></div>`)}</div></div></${Popup}>`}
  </div>`;
}

// Mentions of other sessions in a conversation's composer. Typing @ at the start of a word lists sessions to name: the
// open session's workspace first, every workspace a click or Tab away. A chosen session puts its @name in the text and
// its reference (agent:id, workspace, branch) under the message, with one line telling the agent to reach it through
// the coding mailbox's send_to_session. The screen shows that block before Send and the message carries exactly it;
// this app itself never delivers anything to the mentioned session.
//
// The references are kept in this browser beside the draft (drafts.js keeps the text), and only those whose @name is
// still in the text count: deleting the name from the text removes the mention.
import { AgentMark, StatusBadge, ago, api, html, useEffect, useLayoutEffect, useRef, useState } from './ui.js';

const prefix = 'coding.mentions:', DAY = 24 * 60 * 60 * 1000;
// Matches from other workspaces shown under this workspace's while a query is typed, and how long a read list serves.
const OTHERS = 3, FRESH = 15_000;
// @ opens the list only at the start of the text or after white space, so an e-mail address does not.
const TRIGGER = /(?:^|\s)@([^\s@]{0,60})$/;
const MAILBOX_LINE = "Message a mentioned session with the coding mailbox's send_to_session (provider:sessionId as given).";

// Where this browser refuses storage, mentions last as long as this tab.
const memory = new Map();
function readKept(path) {
  let record = memory.get(path);
  if (!memory.has(path)) {
    try { record = JSON.parse(localStorage.getItem(prefix + path)); }
    catch { record = null; }
  }
  return record && Date.now() - record.at < DAY && Array.isArray(record.list) ? record.list : [];
}
function writeKept(path, list) {
  try {
    if (list.length) localStorage.setItem(prefix + path, JSON.stringify({ at: Date.now(), list }));
    else localStorage.removeItem(prefix + path);
    memory.delete(path);
  } catch {
    if (list.length) memory.set(path, { at: Date.now(), list }); else memory.delete(path);
  }
}

/**
 * Where `text` names a kept mention: at each @, the longest kept name that starts there and ends at the end of the text
 * or before a character that is not a letter or digit. So `@Foo` is not found inside `@Foo bar` or `@Food`.
 */
function namesIn(list, text) {
  const found = [];
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
    const mention = list.filter(({ token }) => text.startsWith(token, at) && !/[\p{L}\p{N}]/u.test(text[at + token.length] ?? ''))
      .reduce((longest, item) => !longest || item.token.length > longest.token.length ? item : longest, null);
    if (!mention) continue;
    found.push({ mention, at, end: at + mention.token.length });
    at = found.at(-1).end - 1;
  }
  return found;
}
/** The kept mentions that `text` names, in the order they first appear there. */
const inText = (list, text) => [...new Set(namesIn(list, text).map(({ mention }) => mention))];

/** Whether the draft `text` of the conversation at `path` names sessions, whose references only its composer adds. */
export const namesSessions = (path, text) => inText(readKept(path), text).length > 0;

/** One mention's line in the message: what the agent needs to reach that session, and nothing of its folder. */
const referenceLine = ({ token, agent, id, workspace, branch }) =>
  [`${token} = ${agent}:${id}`, workspace, branch].filter(Boolean).join(' · ');

/** The message a send carries: the typed text and, when it names sessions, their references and the mailbox line. */
export const compose = (text, mentions) => mentions.length
  ? `${text.trimEnd()}\n\n${mentions.map(referenceLine).join('\n')}\n${MAILBOX_LINE}` : text;

/** The message a send of the draft `text` of the conversation at `path` would carry, as its composer makes it. */
export const messageOf = (path, text) => compose(text, inText(readKept(path), text));

// OpenCode sessions have no coding mailbox of their own yet: one gets messages, but cannot write to another session.
const noMailbox = ({ conversation }) => conversation?.agent === 'opencode';
const sameConversation = (a, b) => a.agent === b.agent && a.id === b.id;
const keyOf = (row) => `${row.conversation.agent}:${row.conversation.id}`;

/**
 * The composer's mentions for the conversation at `path`. `text` and `setText` are the draft's, `textarea` the message
 * box. Answers the picker and the reference block to draw, the textarea's handlers (`onKeyDown` answers whether it took
 * the key) and the message a send carries.
 */
export function useMentions({ path, session, app, text, setText, textarea, disabled }) {
  const [kept, setKept] = useState(() => readKept(path));
  const [open, setOpen] = useState(null); // {anchor, query}: where the @ is and what follows it.
  const [scope, setScope] = useState('workspace');
  const [lists, setLists] = useState({ workspace: null, all: null });
  const [active, setActive] = useState(0);
  const dismissed = useRef(-1), loadedAt = useRef(0), loading = useRef(false), mounted = useRef(true), caret = useRef(null);
  const targetId = session.targetId, self = session.conversation;
  // A conversation on another device runs with every MCP server of the user's off (codex-remote.ts), so its agent has
  // no coding mailbox: @ lists nothing there and a send adds no references.
  const unavailable = !!session.device || noMailbox(session);
  const mentions = unavailable ? [] : inText(kept, text);

  useEffect(() => () => { mounted.current = false; }, []);
  // After a mention goes in or out, the caret follows it in the same frame as the new text, so typing goes on there.
  useLayoutEffect(() => {
    const box = textarea.current;
    if (caret.current === null || !box) return;
    box.focus();
    box.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });
  // A mention whose @name left the text goes; the rest stay with the draft.
  useEffect(() => {
    writeKept(path, mentions);
    if (mentions.length !== kept.length) setKept(mentions);
  }, [text, kept]);

  // The open session's workspace and every workspace's recent sessions, read when the list opens.
  useEffect(() => {
    if (!open || loading.current || Date.now() - loadedAt.current < FRESH) return;
    loading.current = true;
    const own = targetId ? api(`/api/workspaces/${encodeURIComponent(targetId)}?sessions=only`) : Promise.resolve(null);
    Promise.all([own, api('/api/sessions')]).then(([here, all]) => {
      loading.current = false;
      if (!mounted.current) return;
      if (here?.ok !== false && all.ok) loadedAt.current = Date.now();
      setLists({ workspace: here ? (here.ok ? here.body.sessions : 'failed') : [], all: all.ok ? all.body.groups : 'failed' });
    });
  }, [!!open]);

  // Where the caret is decides whether the list shows and what it filters by.
  const track = () => {
    const box = textarea.current;
    if (!box || disabled || unavailable) return setOpen(null);
    const found = box.selectionStart === box.selectionEnd && TRIGGER.exec(box.value.slice(0, box.selectionStart));
    const anchor = found ? box.selectionStart - found[1].length - 1 : -1;
    // Esc sets one @ aside until the caret leaves it.
    if (!found) dismissed.current = -1;
    if (!found || anchor === dismissed.current) return setOpen(null);
    dismissed.current = -1;
    if (open?.anchor !== anchor) { setScope(targetId ? 'workspace' : 'all'); setActive(0); }
    else if (open.query !== found[1]) setActive(0);
    setOpen({ anchor, query: found[1] });
  };

  // The rows to show, in sections: this workspace's (with up to OTHERS matches elsewhere while a query is typed), or
  // every workspace's grouped, this one first. The open session itself is never listed.
  const query = open?.query.toLowerCase() ?? '';
  const matches = (row, place) => !query || row.title.toLowerCase().includes(query) || !!place?.toLowerCase().includes(query);
  // Nor is the page assistant's, which no session is to write to.
  const notSelf = (row) => !row.assistant && !sameConversation(row.conversation, self);
  const workspaceName = (targetId && app.workspaceName(targetId)) || '';
  const here = Array.isArray(lists.workspace) ? lists.workspace.filter(notSelf) : [];
  const hereKeys = new Set(here.map(keyOf));
  // Every workspace's rows, grouped by the workspace their folder belongs to (`targetId`), in the listing's order. A
  // reference names a workspace by its name in the menu, and only a real branch; a row in no workspace has neither.
  const groups = new Map();
  for (const row of Array.isArray(lists.all) ? lists.all.flatMap((group) => group.sessions) : []) {
    if (!notSelf(row) || hereKeys.has(keyOf(row))) continue;
    const workspace = (row.targetId && app.workspaceName(row.targetId)) || '';
    const key = workspace ? `workspace:${row.targetId}` : 'none';
    if (!groups.has(key)) groups.set(key, { name: workspace || 'Other folders', entries: [] });
    groups.get(key).entries.push({ row, workspace, branch: row.branch, label: row.branch });
  }
  const elsewhere = [...groups.values()];
  const hereEntries = here.map((row) => ({ row, workspace: workspaceName, branch: row.branch, label: row.worktree }));
  const sections = scope === 'workspace' ? [
    { entries: hereEntries.filter(({ row, label }) => matches(row, label)) },
    ...query ? [{ title: 'Other workspaces', place: true,
      entries: elsewhere.flatMap((group) => group.entries.filter(({ row }) => matches(row, group.name))).slice(0, OTHERS) }] : [],
  ] : [
    ...targetId ? [{ title: workspaceName || 'This workspace', entries: hereEntries.filter(({ row }) => matches(row, workspaceName)) }] : [],
    ...elsewhere.map((group) => ({ title: group.name, entries: group.entries.filter(({ row }) => matches(row, group.name)) })),
  ];
  const shown = sections.filter((section) => section.entries.length);
  const options = shown.flatMap((section) => section.entries);
  const reachable = ({ row }) => !row.onDevice && !noMailbox(row);
  const pending = scope === 'workspace' ? lists.workspace === null : lists.all === null;
  const failed = scope === 'workspace' ? lists.workspace === 'failed' : lists.all === 'failed';
  const current = Math.min(active, Math.max(options.length - 1, 0));

  const choose = (entry) => {
    if (!open || !reachable(entry)) return;
    const { row } = entry, conversation = { agent: row.conversation.agent, id: row.conversation.id };
    let token = `@${(row.title || `${row.agentName} ${conversation.id.slice(0, 8)}`).slice(0, 80)}`;
    // Two sessions of the same title get names of their own.
    if (kept.some((mention) => mention.token === token && !sameConversation(mention, conversation))) token += ` (${conversation.id.slice(0, 8)})`;
    const box = textarea.current, end = box?.selectionStart ?? open.anchor + 1 + open.query.length;
    const next = `${text.slice(0, open.anchor)}${token} ${text.slice(end)}`;
    const mention = { token, ...conversation, ...(entry.workspace ? { workspace: entry.workspace } : {}), ...(entry.branch ? { branch: entry.branch } : {}) };
    setKept((list) => [...list.filter((item) => item.token !== token), mention]);
    setText(next);
    setOpen(null);
    caret.current = open.anchor + token.length + 1;
  };
  const switchScope = () => { if (targetId) { setScope((value) => value === 'workspace' ? 'all' : 'workspace'); setActive(0); } };
  const close = () => { if (open) dismissed.current = open.anchor; setOpen(null); };

  const onKeyDown = (event) => {
    if (!open || event.isComposing) return false;
    const step = event.key === 'ArrowDown' ? 1 : event.key === 'ArrowUp' ? -1 : 0;
    if (step) {
      event.preventDefault();
      if (options.length) setActive((current + step + options.length) % options.length);
      return true;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      // While the list loads, Enter waits rather than sending a message without the mention; with nothing to choose
      // it sends as usual.
      if (!options.length && !pending) return false;
      event.preventDefault();
      if (options.length) choose(options[current]);
      return true;
    }
    if (event.key === 'Tab' && !event.shiftKey && targetId) { event.preventDefault(); switchScope(); return true; }
    if (event.key === 'Escape') { event.preventDefault(); close(); return true; }
    return false;
  };

  const optionId = (index) => `mention-${index}`;
  const keepFocus = (event) => event.preventDefault();
  const total = Array.isArray(lists.all) ? new Set([...here.map(keyOf), ...elsewhere.flatMap((group) => group.entries.map(({ row }) => keyOf(row)))]).size : null;
  let index = -1;
  const picker = open && html`<div class="mention-picker" role="dialog" aria-label="Mention a session" onMouseDown=${keepFocus}>
    ${targetId && html`<div class="mention-scope" role="group" aria-label="Sessions from">
      <button type="button" aria-pressed=${scope === 'workspace'} onClick=${() => scope !== 'workspace' && switchScope()}>
        This workspace${workspaceName && html`<span class="ws">· ${workspaceName}</span>`}</button>
      <button type="button" aria-pressed=${scope === 'all'} onClick=${() => scope !== 'all' && switchScope()}>
        All workspaces${total !== null && html` <span class="count">${total}</span>`}</button>
    </div>`}
    ${options.length ? html`<ul class="mention-options" id="mention-options" role="listbox" aria-label="Sessions">
      ${shown.map((section) => html`
        ${section.title && html`<li class="mention-group" role="presentation">${section.title}</li>`}
        ${section.entries.map((entry) => {
          const position = ++index, { row } = entry, ok = reachable(entry);
          return html`<li key=${keyOf(row)} id=${optionId(position)} role="option" aria-selected=${position === current} aria-disabled=${!ok}
            class=${`mention-option${position === current ? ' active' : ''}${ok ? '' : ' unreachable'}`}
            onMouseMove=${() => position !== current && setActive(position)} onClick=${() => choose(entry)}>
            <${AgentMark} agent=${row.conversation.agent} /><span class="title">${row.title}</span>
            <span class="when">${row.lastUsedAt ? ago(row.lastUsedAt) : ''}</span>
            <span class="sub">${ok ? html`${section.place && html`<span>${entry.workspace || row.folder}</span>`}<${StatusBadge} session=${row} />${entry.label && html`<code>${entry.label}</code>`}`
              : html`<span class="why">${noMailbox(row) ? 'It cannot answer through the mailbox yet' : 'On another device: the mailbox cannot reach it'}</span>`}</span>
          </li>`;
        })}`)}
    </ul>` : html`<p class="mention-empty" role="status">${pending ? 'Loading sessions…' : failed ? 'The sessions could not be listed.'
      : query ? `No session matches “${open.query}”.` : scope === 'workspace' ? 'No other sessions in this workspace.' : 'No other sessions.'}</p>`}
    ${!pending && !options.length && scope === 'workspace' && targetId && html`<button type="button" class="mention-more" onClick=${switchScope}>
      Show sessions in all workspaces <kbd>Tab</kbd></button>`}
    <div class="mention-keys" aria-hidden="true"><span><kbd>↑</kbd><kbd>↓</kbd> choose</span><span><kbd>Enter</kbd> mention</span>
      ${targetId && html`<span><kbd>Tab</kbd> ${scope === 'workspace' ? 'all workspaces' : 'this workspace'}</span>`}<span><kbd>Esc</kbd> close</span></div>
  </div>`;

  // × takes each place the text names this mention out, with the space after it.
  const remove = (mention) => {
    let next = '', from = 0;
    for (const { mention: named, at, end } of namesIn(kept, text)) {
      if (named !== mention) continue;
      next += text.slice(from, at);
      from = end + (text[end] === ' ' ? 1 : 0);
    }
    setText(next + text.slice(from));
  };
  const block = mentions.length > 0 && html`<div class="mentions" role="group" aria-label="Added to your message">
    <header><b>Added to your message</b> · ${mentions.length === 1 ? '1 session' : `${mentions.length} sessions`}</header>
    <ul>${mentions.map((mention) => html`<li key=${mention.token}><${AgentMark} agent=${mention.agent} />
      <span class="ref"><span class="name">${mention.token}</span><span class="meta">${referenceLine(mention).slice(mention.token.length)}</span></span>
      <button type="button" class="remove" disabled=${disabled} aria-label=${`Remove mention of ${mention.token.slice(1)}`} onClick=${() => remove(mention)}>×</button>
    </li>`)}</ul>
    <p class="note">${MAILBOX_LINE}</p>
  </div>`;

  return {
    available: !unavailable, picker, block, onKeyDown, track,
    onBlur: () => setOpen(null),
    message: compose(text, mentions),
    textareaProps: open && options.length ? { 'aria-controls': 'mention-options', 'aria-activedescendant': optionId(current) } : {},
  };
}

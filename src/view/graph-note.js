// What stands above the row at rest while no panel is open: a small card for a decision that came up while the user
// looks at the graph, else a bar with how many are for them and the first one. On a phone You says that (graph.js), so
// only the card shows. The card's answers go the way they go in For you (for-you.js).
import { BarIcon, api, html, useLayoutEffect, useRef, useState } from './ui.js';
import { Brief, headOf } from './for-you.js';
import { matterOf, useHeld } from './held-press.js';
import { hiddenWords } from './shown-workspaces.js';

/**
 * The decision to show by itself, `close`, which ends that for this one, and `clear` for all. `read` is the server's reading as it came, with what
 * the user just pressed. New is what no reading of this graph had before, but for its first one and for what a workspace
 * brings that was hidden. With the mailbox or a session unread, old matters have other ids, so that says nothing of what
 * is new. In For you the user sees what comes, so nothing is kept for later there.
 */
export function useNews(read, panel) {
  const seen = useRef({ ids: new Set() }), [news, setNews] = useState([]), { held } = useHeld();
  useLayoutEffect(() => {
    if (!read || read.incomplete || document.hidden) return;
    const { ids, hidden } = seen.current, known = read.forYou.decisions.filter(({ id }) => !id.includes(':unread:'));
    const back = new Set(read.projects.filter(({ key }) => hidden?.has(key)).flatMap(({ key, orchestrator, sessions }) => [key, ...orchestrator ? [orchestrator.key] : [], ...sessions.map((session) => session.key)]));
    const fresh = known.filter(({ id, session, answering }) => !ids.has(id) && !answering && !back.has(session)).map(({ id }) => id);
    for (const { id } of known) ids.add(id);
    seen.current.hidden = new Set(read.workspaces.filter((one) => one.hidden).map(({ key }) => key));
    if (hidden && fresh.length && read.tells && panel?.kind !== 'you') setNews((news) => [...news, ...fresh]);
  }, [read]);
  const listens = panel?.kind !== 'you' && read?.tells !== false;
  useLayoutEffect(() => { if (!listens) setNews([]); }, [listens]);
  const item = listens && news.map((id) => read?.forYou.decisions.find((one) => one.id === id && !one.answering)).find(Boolean);
  // While the user can still undo an answer to it, no other takes its place.
  return { item: item && !held.some(({ id }) => id === matterOf(item)) ? item : undefined, clear: () => setNews([]), close: () => setNews((news) => news.filter((id) => id !== item.id)) };
}

/** Opens the assistant's chat. */
export const Ask = ({ session, app }) => html`<button type="button" class="ask" aria-label=${app.phone ? 'Ask the assistant' : undefined} onClick=${() => app.pick({ kind: 'session', tab: 'chat' }, session)}>${app.phone ? html`<${BarIcon} name="ask" />` : 'Ask'}</button>`;

/** How many are for the user, or that nobody can say, and the first of them. */
export function waitingWords({ forYou: { count, decisions }, workspaces }) {
  const first = decisions.find(({ answering }) => !answering);
  return { title: count === undefined ? 'What needs you is not known' : count ? `${count} for you` : 'Nothing needs you',
    first: first ? headOf(first).replace(/\s+/g, ' ') : count === undefined ? 'The mailbox could not be read' : decisions.length ? 'Your answer is on its way' : hiddenWords(workspaces).waiting ? 'Not counting the hidden workspaces' : 'You are all caught up' };
}

/** `news` is what useNews gave. `sessions` has each session with its name, by key. */
export function GraphNote({ graph, news: { item, clear, close }, sessions, app, stamp }) {
  const { count, decisions } = graph.forYou, found = item && sessions.get(item.session), project = item && !found && graph.projects.find(({ key }) => key === item.session);
  const see = (open) => { clear(); app.pick({ kind: 'you', ...(open ? { open } : {}) }); };
  if (found || project) return html`<${Brief} key=${item.id} item=${item} session=${found?.session} receiver=${item.to && sessions.get(item.to.key)} name=${found?.name ?? project.name} from=${found?.project ?? project.name} orchestrates=${found?.orchestrates} app=${app} stamp=${stamp}
    all=${decisions.length > 1 && `See all ${decisions.length}`} see=${() => see()} open=${() => see(matterOf(item))} close=${close} />`;
  if (app.phone || (!decisions.length && !graph.assistant)) return '';
  const { title, first } = waitingWords(graph);
  return html`<div class="note-bar"><button type="button" class="ghost ${count ? 'asks' : ''}" onClick=${() => see()}><strong>${title}</strong><span>${first}</span></button>
    ${graph.assistant && html`<${Ask} session=${graph.assistant} app=${app} />`}</div>`;
}

/** The setting, under the assistant's: it covers also what this app knows while the assistant is off. */
export function TellsOnGraph({ tells, app }) {
  const [pressed, setPressed] = useState(null), [error, setError] = useState('');
  const set = async (on) => {
    setPressed(on);
    const { ok, body } = await api('/api/for-you/tell', { on });
    setError(ok ? '' : body.error || 'The setting could not be saved.');
    await app.reloadBar();
    setPressed(null);
  };
  return html`<div class="tells"><label class="check"><input type="checkbox" checked=${pressed ?? tells} disabled=${pressed !== null} onChange=${(event) => set(event.target.checked)} /><span>Show new decisions on the graph<small>Otherwise only the number changes.</small></span></label>
    ${error && html`<p class="error" role="status">${error}</p>`}</div>`;
}

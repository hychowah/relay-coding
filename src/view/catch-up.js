// The catch-up in the panel over the graph (session-overlay.js): one line for each session, in the assistant's words with
// the state the server worked out (src/catch-up.ts), and the plain facts a session's Summary starts with. While the
// assistant has no words, the recap of away.js stands in its place. The assistant's words are drawn as text.
import { api, html, time } from './ui.js';

const STATES = { needs: 'Needs you', stuck: 'Stuck', stopped: 'Stopped', nearly: 'Nearly done', moving: 'Moving', waiting: 'Waiting', done: 'Done' };
const short = (text, most) => text.length > most ? `${text.slice(0, most - 1)}…` : text;

/** What the panel says it covers: since when the user was away, as far as this app knows. */
export const sinceWords = ({ away }) => away ? `Since you last looked, ${time(away.from)}` : 'Where everything stands';

/** A line without an account has the session's title and what it last said of itself. */
function Line({ session, line: { state, fresh, account }, app }) {
  const says = account?.says ?? short(session.report?.now || session.lastReply || '', 110);
  return html`<li><button type="button" class="${state} ${fresh && state !== 'done' ? '' : 'old'}" onClick=${() => app.pick({ kind: 'session', tab: 'summary' }, session.conversation)}>
    <span><strong>${account?.gets ?? short(session.title || 'Untitled session', 80)}</strong>${says && `${account ? '' : ':'} ${says}`}</span><small>${STATES[state]}</small></button></li>`;
}

/** Every project of the graph with its sessions. `heading`: the summary is one, where no other names this. */
export function CatchUp({ graph, app, heading }) {
  const { summary, projects, lines } = graph.catchUp;
  return html`${heading ? html`<h2>${summary ?? 'Where your work stands'}</h2>` : summary && html`<p class="catch-summary">${summary}</p>`}
    ${graph.projects.map(({ key, name, orchestrator, sessions }) => {
      const all = [...orchestrator ? [orchestrator] : [], ...sessions].filter((session) => lines[session.key]);
      return all.length > 0 && html`<section key=${key}><h3>${name}${projects[key] && html` <small>${projects[key]}</small>`}</h3>
        <ul>${all.map((session) => html`<${Line} key=${session.key} session=${session} line=${lines[session.key]} app=${app} />`)}</ul></section>`;
    })}`;
}

/** The way there from For you. Once read there, it opens by itself nowhere. */
export const CatchUpLink = ({ graph: { away }, app }) => html`<button type="button" class="away-recap" onClick=${() => { if (away) api('/api/graph/away', { id: away.id }); app.pick({ kind: 'you', away: true }); }}>
  <strong>Catch up</strong><small>${away ? `Since ${time(away.from)}` : 'What each session is for and where it stands'}</small></button>`;

/** What a session is for, where it is, what comes next and whether it needs the user. What nobody knows is left out. `own`: its decisions, which stand below. */
export function Facts({ session: { report, state }, account, own, incomplete }) {
  const what = account?.what ?? report?.purpose, now = account ? account.now : report?.now, next = account ? account.next : report?.next[0];
  const open = own.filter(({ answering }) => !answering);
  const needs = open.some(({ kind }) => kind !== 'found') ? 'Yes, see below' : state === 'asking' ? 'Yes' : open.length ? 'The assistant thinks so, see below' : incomplete ? 'Not known: the mailbox could not be read just now' : 'No';
  return html`${what && html`<p class="purpose">${what}</p>`}
    <dl class="facts">${now && html`<div><dt>Now</dt><dd>${now}</dd></div>`}${next && html`<div><dt>Next</dt><dd>${next}</dd></div>`}<div><dt>Needs you</dt><dd>${needs}</dd></div></dl>`;
}

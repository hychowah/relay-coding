// The panel over the graph: what waits for the user with the projects that have no orchestrator, one session as its summary
// or its chat, a project without an orchestrator, or the messages between two sessions. It draws the graph's answer and
// the open session's snapshot, and changes neither.
import { api, duration, html, since, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { WaitingList } from './waiting.js';
import { OrchestratorSection } from './orchestrator.js';
import { hiddenWords } from './shown-workspaces.js';

export const KIND_LABELS = { request: 'Request', brief: 'Brief', 'hand-back': 'Hand-back', findings: 'Findings', question: 'Question',
  answer: 'Answer', wait: 'Wait', merged: 'Merged', note: 'Note' };
const DELIVERY = { failed: 'Not delivered', unconfirmed: 'Delivery not confirmed. It may have arrived.', waiting: 'Waiting for the project’s next orchestrator', sending: 'Sending' };
export const deliveryNote = ({ delivery, reason }) => delivery === 'accepted' ? '' : `${DELIVERY[delivery]}${reason ? `: ${reason}` : ''}`;
const STAGES = [['building', 'Building'], ['handed-back', 'Handed back'], ['in-review', 'In review'], ['merged', 'Merged']];

/**
 * `panel` is what the user picked (main.js) and `open` the open session's conversation, `names` each place's name by key, `sessions` each session with its name by
 * key, and `found` the picked one. `style` places it beside what was picked. Escape closes it unless something inside
 * used the key, as the message box of a working session does to stop it.
 */
export function Overlay({ panel, open, graph, names, sessions, found, stamp, snapshot, chat, app, style }) {
  const box = useRef(null);
  useEffect(() => {
    const close = (event) => { if (event.key === 'Escape' && !event.defaultPrevented) app.pick(null); };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [app]);
  const id = panel.kind === 'pair' ? `${panel.a}|${panel.b}` : panel.kind === 'session' ? open.id : panel.key ?? panel.kind;
  useLayoutEffect(() => { box.current.focus({ preventScroll: true }); }, [id]);
  const chatting = panel.kind === 'session' && panel.tab === 'chat';
  const own = found ? graph.waiting.filter((item) => item.session === found.session.key) : [];
  const takeovers = new Map(graph.projects.filter(({ takeover }) => takeover).map((project) => [project.key, project]));
  const see = (key) => sessions.has(key) ? app.pick({ kind: 'session', tab: 'summary' }, sessions.get(key).session.conversation)
    : app.pick({ kind: 'project', key, name: takeovers.get(key)?.name });
  let title, sub, body;
  if (panel.kind === 'you') {
    title = 'Waiting for you';
    sub = graph.incomplete ? 'The mailbox could not be read just now, so this may not be all' : graph.waiting.length ? 'Answers go straight to each session' : hiddenWords(graph.workspaces).waiting ? 'Nothing is waiting in the workspaces that show' : 'Nothing is waiting';
    body = html`<div class="overlay-body"><${WaitingList} items=${graph.waiting} sessions=${sessions} takeovers=${takeovers} app=${app} stamp=${stamp} see=${see} />
      <${OtherProjects} graph=${graph} app=${app} /></div>`;
  } else if (panel.kind === 'project') {
    const project = graph.projects.find(({ key }) => key === panel.key), waits = project?.messagesWaiting;
    title = project?.name ?? panel.name;
    sub = !project ? 'Not on the graph now' : project.takeover || project.orchestrator ? 'Orchestrator' : 'No orchestrator';
    body = html`<div class="overlay-body">${waits && html`<p>${waits === 1 ? 'One message waits' : `${waits} messages wait`} for its next orchestrator.</p>`}
      <${WaitingList} items=${[]} sessions=${sessions} app=${app}><${OrchestratorSection} key=${panel.key} project=${panel.key} app=${app} stamp=${stamp} /></${WaitingList}></div>`;
  } else if (panel.kind === 'pair') {
    title = `${names.get(panel.a) ?? 'A session'} and ${names.get(panel.b) ?? 'a session'}`;
    sub = 'Messages between them, newest last';
    body = html`<${Messages} key=${id} a=${panel.a} b=${panel.b} names=${names} stamp=${stamp} />`;
  } else {
    title = found?.session.title || snapshot?.session.title || 'Untitled session';
    sub = [found?.project, found?.orchestrates && 'Orchestrator', found?.session.agentName].filter(Boolean).join(' · ');
    body = chatting ? html`<div class="overlay-chat chat-panel">${chat(html`<div class="chat-cards">
        <${WaitingList} items=${own.filter((item) => item.kind !== 'request')} sessions=${sessions} app=${app} stamp=${stamp} /></div>`)}</div>`
      : html`<${Summary} graph=${graph} found=${found} names=${names} snapshot=${snapshot} own=${own} sessions=${sessions} stamp=${stamp} app=${app} />`;
  }
  return html`<div class="overlay-veil ${chatting ? 'dim' : ''}" aria-hidden="true" onClick=${() => app.pick(null)}></div>
    <div class="overlay-place ${chatting ? 'whole' : ''}" style=${chatting ? undefined : style}>
      <section class="overlay" ref=${box} role="dialog" aria-label=${title} tabindex="-1">
        <header class="overlay-head">
          <div class="overlay-title"><h2 title=${title}>${title}</h2><p><span>${sub}</span>
            ${panel.kind === 'session' && html`<button type="button" class="link" onClick=${() => app.chooseView('workspace')}>Open in Workspace</button>`}</p></div>
          ${panel.kind === 'session' && html`<div class="view-switch" role="group" aria-label="Session view">
            ${['summary', 'chat'].map((tab) => html`<button type="button" aria-pressed=${panel.tab === tab} onClick=${() => app.pick({ ...panel, tab })}>${tab === 'chat' ? 'Chat' : 'Summary'}</button>`)}</div>`}
          <button type="button" class="icon overlay-close" aria-label="Close" onClick=${() => app.pick(null)}>✕</button>
        </header>
        ${body}
      </section>
    </div>`;
}

function Summary({ graph, found, names, snapshot, own, sessions, stamp, app }) {
  if (!found) return html`<div class="overlay-body"><p class="quiet">This session has left the graph. Chat still shows it.</p></div>`;
  const { session, orchestrates } = found, { report, stage } = session;
  // Findings send a change back to work, so the bar stands at Building again under its own name.
  const step = stage === 'fixing-findings' ? 0 : STAGES.findIndex(([id]) => id === stage);
  // The section stays with the session that hands over, also once it gave up the role, and shows with the new one.
  const project = orchestrates ? session.key : graph.projects.find(({ takeover }) => takeover && [takeover.from, takeover.session].includes(session.key))?.key;
  const lines = graph.lines.filter(({ a, b }) => a === session.key || b === session.key).sort((x, y) => y.newest.at - x.newest.at).slice(0, 4);
  // The card above shows the agent's latest words whole when they ask. A reply that is only an error or a notice is not
  // among them, so it stays here.
  const newest = snapshot?.blocks?.findLast((block) => block.kind === 'agent' || (block.kind === 'note' && ['error', 'event'].includes(block.type)));
  const replyAbove = !!session.asked && newest?.kind !== 'note' && graph.waiting.some((item) => item.kind === 'request' && item.session === session.key);
  return html`<div class="overlay-body">
    ${report?.purpose ? html`<p class="purpose">${report.purpose}</p>` : ''}
    <${WaitingList} items=${own} sessions=${sessions} app=${app} stamp=${stamp}>
    ${(stage || report || !replyAbove) && html`<section><h3>Progress</h3>
      ${stage && html`<ol class="stages">${STAGES.map(([id, label], index) => html`<li key=${id} class=${index < step ? 'past' : index === step ? `here ${session.state}` : ''}
        aria-current=${index === step ? 'step' : undefined}>${index === 0 && stage === 'fixing-findings' ? 'Fixing findings' : label}</li>`)}</ol>`}
      ${report ? html`<ul class="steps">${report.done.map((text) => html`<li class="done">${text}</li>`)}
          ${report.now && html`<li class="now">${report.now}</li>`}${report.next.map((text) => html`<li>${text}</li>`)}</ul>
        <p class="quiet">Written ${since(report.at)}</p>`
        : !replyAbove && html`<p>${session.lastReply || 'It has written no summary and no reply yet.'}</p>`}
    </section>`}
    ${project && html`<${OrchestratorSection} key=${project} project=${project} within=${`${session.conversation.agent}:${session.conversation.id}`} context=${orchestrates ? snapshot?.session.contextUsed : undefined} app=${app} stamp=${stamp} />`}
    </${WaitingList}>
    ${report?.decided.length ? html`<section><h3>You decided</h3>${report.decided.map((text) => html`<p>${text}</p>`)}</section>` : ''}
    ${lines.length > 0 && html`<section><h3>Latest with other sessions</h3>${lines.map(({ a, b, newest }) => html`<button type="button" class="latest" key=${`${a}|${b}`}
      onClick=${() => app.pick({ kind: 'pair', a, b })}><span>${KIND_LABELS[newest.kind]} ${newest.from === session.key ? `to ${names.get(newest.to)}` : `from ${names.get(newest.from)}`}</span>
      <span class="quiet">${time(newest.at)}</span>${deliveryNote(newest) && html`<small class=${newest.delivery === 'failed' ? 'error' : ''}>${deliveryNote(newest)}</small>`}</button>`)}</section>`}
  </div>`;
}

// The projects without an orchestrator that are not on the graph, but for the hidden ones: from here they get one.
function OtherProjects({ graph, app }) {
  const [projects, setProjects] = useState([]);
  useEffect(() => {
    let here = true;
    api('/api/orchestrators').then(({ ok, body }) => { if (here && ok) setProjects(body.projects); });
    return () => { here = false; };
  }, []);
  const quiet = projects.filter(({ key }) => !graph.projects.some((project) => project.key === key)
    && !graph.workspaces.some(({ project, hidden }) => hidden && key === `orchestrator:${project}`));
  return quiet.length > 0 && html`<section><h3>Quiet projects</h3><p class="quiet">Nothing runs there. Choose one to start its orchestrator.</p>
    <div class="quiet-projects">${quiet.map(({ key, name }) => html`<button type="button" key=${key} onClick=${() => app.pick({ kind: 'project', key, name })}>${name}</button>`)}</div></section>`;
}

function Messages({ a, b, names, stamp }) {
  const [messages, setMessages] = useState(null), [error, setError] = useState('');
  useEffect(() => {
    let shown = true;
    api(`/api/graph/messages?${new URLSearchParams({ a, b })}`).then(({ ok, body }) => {
      if (!shown) return;
      if (ok) setMessages(body.messages);
      setError(ok ? '' : body.error || 'The messages could not be read.');
    });
    return () => { shown = false; };
  }, [stamp]);
  const box = useRef(null), count = messages?.length ?? 0;
  useLayoutEffect(() => { box.current.scrollTop = box.current.scrollHeight; }, [count]);
  return html`<div class="overlay-body" ref=${box}>
    ${error && html`<p class="error" role="status">${error}</p>`}
    ${!messages && !error && html`<p class="quiet" role="status">Loading the messages…</p>`}
    ${messages?.map((message) => html`<article class="mail" key=${message.id}><header><strong>${KIND_LABELS[message.kind]}</strong><span>from ${names.get(message.from) ?? 'a session'}</span><time>${time(message.at)}</time></header>
      <p>${message.text}</p>${message.replyDue && html`<p class="quiet">Waiting for a reply for ${duration(Date.now() - message.at)}</p>`}
      ${deliveryNote(message) && html`<p class=${message.delivery === 'failed' ? 'error' : 'quiet'}>${deliveryNote(message)}</p>`}</article>`)}
  </div>`;
}

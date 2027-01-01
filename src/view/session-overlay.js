// The panel over the graph: what needs the user with the quiet projects, one session as its summary
// or its chat, a project without an orchestrator, a feature that sessions share, or the messages between two sessions. It draws the graph's answer and
// the open session's snapshot, and changes neither.
import { html, lastActive, modelAndEffort, pathOf, since, time, useEscape, useLayoutEffect, useRef, useState } from './ui.js';
import { Deck } from './for-you.js';
import { HeldNotes } from './held-press.js';
import { OrchestratorSection } from './orchestrator.js';
import { hiddenWords } from './shown-workspaces.js';
import { TellsOnGraph } from './graph-note.js';
import { Assistant } from './assistant.js';
import { AskBox, Talk } from './talk.js';
import { pendingFollowUps } from './conversation.js';
import { AwayChanges, AwayLeft, RecapLink, awayTitle } from './away.js';
import { CatchUp, CatchUpLink, Facts, sinceWords } from './catch-up.js';
import { KIND_LABELS, MessageList, deliveryNote } from './messages.js';
import { StageBar } from './change-progress.js';
import { useFinish } from './finish.js';
import { SharedFeature, featureOf, featuresWith, halfName, listOf } from './shared-feature.js';


/** The kinds of decision that a conversation has its own controls for. */
const IN_CHAT = ['approval', 'form', 'follow-up', 'reply', 'prompt', 'held'];

/**
 * `panel` is what the user picked (main.js) and `open` the open session's conversation, `names` each place's name by key, `sessions` each session with its name by
 * key, and `found` the picked one. `catching`: You shows the catch-up. `opens` hears which decision is open in You, `talk` is the conversation with the assistant (`useTalk`), `answered` the id of the question whose answer the graph shows there and `shows` changes that. `startIn(key)`: the workspace a session of that project can start in, if one can. `moveProject(key, place)` puts a project on the graph or in the row. `write(panel)` draws the open
 * session's message box for a panel (composer.js). `style` sets its width; Chat has its own. Escape closes it unless something inside
 * used the key, as the message box of a working session does to stop it.
 */
export function Overlay({ panel, catching, opens, talk, answered, shows, open, graph, names, sessions, found, startIn, moveProject, stamp, snapshot, chat, write, app, style }) {
  const { phone } = app;
  const box = useRef(null), asking = panel.kind === 'you' && !!panel.ask;
  useEscape(() => app.pick(null));
  const { decisions } = graph.forYou;
  const id = panel.kind === 'pair' ? `${panel.a}|${panel.b}` : panel.kind === 'session' ? open.id : panel.key ?? panel.kind;
  useLayoutEffect(() => { box.current.focus({ preventScroll: true }); }, [id, !!panel.away, asking]);
  const chatting = panel.kind === 'session' && panel.tab === 'chat';
  const own = found ? decisions.filter((item) => item.session === found.session.key) : [];
  const finish = useFinish({ id, found: panel.kind === 'session' ? found : undefined, own, status: snapshot?.session.status, app });
  const lead = panel.kind === 'project' ? panel.key : panel.kind === 'session' && found?.orchestrates ? found.session.key : undefined, place = lead && startIn(lead);
  const takeovers = new Map(graph.projects.filter(({ takeover }) => takeover).map((project) => [project.key, project]));
  const see = (key) => sessions.has(key) ? app.pick({ kind: 'session', tab: 'summary' }, sessions.get(key).session.conversation)
    : app.pick({ kind: 'project', key, name: takeovers.get(key)?.name });
  // What this panel's own cards show, which say themselves why an answer came back.
  const paged = catching && phone, wide = catching && !phone; // a page of its own on a phone, beside the decisions on a computer
  const carded = paged || asking ? [] : panel.kind === 'you' ? decisions : panel.kind !== 'session' ? [] : chatting ? own.filter(({ kind }) => !IN_CHAT.includes(kind)) : own;
  let title, sub, body, foot;
  if (paged) {
    const { count = decisions.length } = graph.forYou;
    title = 'Catch up';
    sub = graph.incomplete ? 'The mailbox could not be read just now, so this may not be all' : sinceWords(graph);
    body = html`<div class="overlay-body catch-page" key="catch-page"><${CatchUp} graph=${graph} app=${app} /></div>`;
    foot = html`<div class="catch-go"><button type="button" class="primary" onClick=${() => app.pick({ kind: 'you' })}>${count ? `Go through ${count} decision${count === 1 ? '' : 's'}` : graph.incomplete ? 'Open For you' : 'Nothing needs you. Open For you'}</button></div>`;
  } else if (asking) {
    title = 'Ask the assistant';
    sub = 'It only reads, and sends nothing by itself';
    body = html`<${Talk} key="talk" talk=${talk} shown=${answered} show=${shows} sessions=${sessions} count=${graph.forYou.count} app=${app} />`;
    foot = graph.asks && html`<${AskBox} key="ask" focus about=${panel.about} busy=${talk.busy} load=${talk.load} sessions=${sessions} app=${app} />`;
  } else if (panel.kind === 'you') {
    const recap = !catching && panel.away && graph.away;
    title = recap ? awayTitle : 'For you';
    sub = recap ? `${time(recap.from)} to ${time(recap.to)}` : graph.incomplete ? 'The mailbox could not be read just now, so this may not be all' : decisions.length ? 'You can undo an answer for 5 seconds' : hiddenWords(graph.workspaces).waiting ? 'Nothing needs you in the workspaces that show' : 'Nothing needs you';
    body = html`<div class="overlay-body">${recap ? html`<${AwayLeft} graph=${graph} app=${app} />` : wide ? '' : graph.catchUp?.current ? html`<${CatchUpLink} graph=${graph} app=${app} />` : graph.away && html`<${RecapLink} away=${graph.away} app=${app} />`}
      <${Deck} key="waiting" items=${decisions} sessions=${sessions} takeovers=${takeovers} app=${app} stamp=${stamp} see=${see} first=${panel.open} opens=${opens} />
      <${Assistant} key="assistant" app=${app} stamp=${stamp} />
      <${TellsOnGraph} tells=${graph.tells} app=${app} />
      ${recap && html`<${AwayChanges} away=${recap} app=${app} />`}
      <${QuietProjects} quiet=${graph.quiet} app=${app} /></div>`;
    foot = graph.asks && html`<${AskBox} key="ask" sessions=${sessions} app=${app} />`;
  } else if (panel.kind === 'project') {
    const project = graph.projects.find(({ key }) => key === panel.key), waits = (project ?? graph.quiet.find(({ key }) => key === panel.key))?.messagesWaiting;
    title = project?.name ?? panel.name;
    sub = !project ? 'Not on the graph now' : project.takeover || project.orchestrator ? 'Orchestrator' : 'No orchestrator';
    body = html`<div class="overlay-body">${waits && html`<p>${waits === 1 ? 'One message waits' : `${waits} messages wait`} for its next orchestrator.</p>`}
      <${Deck} items=${[]} sessions=${sessions} app=${app}><${OrchestratorSection} key=${panel.key} project=${panel.key} app=${app} stamp=${stamp} /></${Deck}></div>`;
  } else if (panel.kind === 'feature') {
    const feature = featureOf(graph.features, panel.key), projects = [...new Set(feature?.halves.flatMap(({ project }) => project ?? []))];
    title = feature?.name ?? panel.name;
    sub = feature ? `Shared by ${projects.length > 1 ? listOf(projects) : `${feature.halves.length} sessions`}` : graph.incomplete ? 'The mailbox could not be read just now' : 'Its sessions no longer say that they share it';
    body = feature ? html`<${SharedFeature} feature=${feature} graph=${graph} sessions=${sessions} stamp=${stamp} app=${app} />` : html`<div class="overlay-body"></div>`;
  } else if (panel.kind === 'pair') {
    title = `${names.get(panel.a) ?? 'A session'} and ${names.get(panel.b) ?? 'a session'}`;
    sub = 'Messages between them, newest last';
    body = html`<${Pair} key=${id} a=${panel.a} b=${panel.b} names=${names} stamp=${stamp} />`;
  } else {
    title = found?.session.title || snapshot?.session.title || 'Untitled session';
    // An orchestrator is most often named after its project, which then stands in the title.
    const written = phone && !chatting && !found?.restedAt && found?.session.report;
    sub = [!(found?.orchestrates && says(title, found.project)) && found?.project, found?.orchestrates && 'Orchestrator', !written && found?.session.agentName, found?.restedAt && `last active ${lastActive(found.restedAt)}`,
      written && `summary written ${since(written.at)}`].filter(Boolean).join(' · ');
    // A phone's Summary ends with the conversation's message box. A question of the session's own words is answered there. One
    // whose card has a field of its own, which names the question, is answered in the card, and the box waits folded.
    const boxed = phone && !chatting && !!found && !snapshot?.session.cannotSend, asks = own.some(({ kind }) => kind === 'project') || !!snapshot?.session.prompt?.question || !!snapshot?.session.asked;
    if (boxed) foot = write({ aside: own.some(({ kind, answering }) => kind === 'question' && !answering) || !!snapshot?.session.prompt?.group || pendingFollowUps(snapshot?.blocks ?? []).length > 0,
      placeholder: asks ? 'Or answer in your own words' : 'Message this session' });
    body = chatting ? html`<div class="overlay-chat chat-panel">${chat(html`<div class="chat-cards">
        <${Deck} items=${carded} sessions=${sessions} app=${app} stamp=${stamp} /></div>`)}</div>`
      : html`<${Summary} graph=${graph} found=${found} names=${names} snapshot=${snapshot} own=${own} sessions=${sessions} stamp=${stamp} below=${boxed} app=${app} />`;
  }
  const runs = panel.kind === 'session' && snapshot && modelAndEffort(snapshot.session);
  // Under the title on a phone. On a computer under the whole head, and after its buttons, as it reads.
  const about = html`<p class="overlay-about"><span>${sub}</span>
    ${runs && html`<span class=${runs.known ? 'runs-with' : 'runs-with unknown'}>${runs.line}</span>`}
    ${panel.kind === 'session' && html`<button type="button" class="link" onClick=${() => app.chooseView('workspace')}>Open in Workspace</button>`}
    ${graph.asks && panel.kind === 'session' && found && !found.session.kept && sessions.has(found.session.key) && html`<button type="button" class="link" onClick=${() => app.pick({ kind: 'you', ask: true, about: found.session.key })}>Ask the assistant</button>`}
    ${place && html`<button type="button" class="link" onClick=${() => app.newInGraph(place)}>New session</button>`}
    ${finish.link}</p>${lead && html`<${MoveProject} graph=${graph} of=${lead} move=${moveProject} />`}`;
  return html`<div class="overlay-veil ${chatting || wide ? 'dim' : ''}" aria-hidden="true" onClick=${() => app.pick(null)}></div>
    <div class="overlay-place ${chatting ? 'whole' : wide ? 'wide' : ''}" style=${chatting || wide ? undefined : style}>
      <section class="overlay" ref=${box} role="dialog" aria-label=${title} tabindex="-1">
        ${wide && html`<div class="catch-up" key="catch-up" role="region" aria-label="Catch up"><header><span>${sinceWords(graph)}</span><button type="button" class="link" onClick=${() => app.pick({ kind: 'you' })}>Show the graph</button></header>
          <${CatchUp} graph=${graph} app=${app} heading /></div>`}
        <header class="overlay-head">
          <div class="overlay-title"><h2 title=${title}>${title}</h2>${phone && about}</div>
          ${panel.kind === 'session' && html`<div class="view-switch" role="group" aria-label="Session view">
            ${['summary', 'chat'].map((tab) => html`<button type="button" aria-pressed=${panel.tab === tab} onClick=${() => app.pick({ ...panel, tab })}>${tab === 'chat' ? 'Chat' : 'Summary'}</button>`)}</div>`}
          <button type="button" class="icon overlay-close" aria-label="Close" onClick=${() => app.pick(null)}>✕</button>
          ${!phone && about}
        </header>
        ${finish.question}
        ${body}
        <${HeldNotes} listed=${carded} boxed=${chatting && found ? pathOf(found.session) : undefined} />
        ${foot}
      </section>
    </div>`;
}

/** The same as dragging the project (graph-carry.js), for the keyboard and a phone. */
function MoveProject({ graph, of, move }) {
  const project = graph.projects.find(({ key }) => key === of);
  if (project?.stays) return html`<p class="move-project quiet">On the graph: ${project.stays}</p>`;
  if (!project && !graph.quiet.some(({ key }) => key === of)) return '';
  return html`<p class="move-project"><button type="button" onClick=${() => move(of, project ? 'down' : 'up')}>${project ? '↓ Move down to the row' : '↑ Move up to the graph'}</button></p>`;
}

/** Whether `title` has the words of `name` in it, however they are joined. */
function says(title, name) {
  const words = (text) => ` ${text.toLowerCase().split(/[^\p{L}\p{N}]+/u).join(' ').trim()} `;
  return words(title).includes(words(name));
}

function Summary({ graph, found, names, snapshot, own, sessions, stamp, below, app }) {
  if (!found) return html`<div class="overlay-body"><p class="quiet">This session has left the graph. Chat still shows it.</p></div>`;
  const { session, orchestrates } = found, { report, stage } = session, account = graph.catchUp?.current && graph.catchUp.lines[session.key]?.account;
  // The section stays with the session that hands over, also once it gave up the role, and shows with the new one.
  const project = orchestrates ? session.key : graph.projects.find(({ takeover }) => takeover && [takeover.from, takeover.session].includes(session.key))?.key;
  const lines = graph.lines.filter(({ a, b }) => a === session.key || b === session.key).sort((x, y) => y.newest.at - x.newest.at).slice(0, 4);
  // The card above shows the agent's latest words whole when they ask. A reply that is only an error or a notice is not
  // among them, so it stays here.
  const newest = snapshot?.blocks?.findLast((block) => block.kind === 'agent' || (block.kind === 'note' && ['error', 'event'].includes(block.type)));
  const replyAbove = !!session.asked && newest?.kind !== 'note' && own.some(({ kind }) => kind === 'reply');
  return html`<div class="overlay-body summary">
    <${Facts} session=${session} account=${account} own=${own} incomplete=${graph.incomplete} />
    <${Deck} items=${own} sessions=${sessions} app=${app} stamp=${stamp} below=${below} told>
    ${featuresWith(graph.features, session.key).map((feature) => html`<button type="button" class="half shared" key=${feature.key} onClick=${() => app.pick({ kind: 'feature', key: feature.key, name: feature.name, from: session.key })}>
      <strong>Part of a shared feature: ${feature.name}</strong><span>Works with ${listOf(feature.halves.filter(({ key }) => key !== session.key).map((half) => half.project ? `${halfName(half, sessions)} in ${half.project}` : halfName(half, sessions)))}.</span></button>`)}
    ${(stage || report || !replyAbove) && html`<section><h3>Progress</h3>
      ${account && report?.purpose && html`<p>${report.purpose}</p>`}
      ${stage && html`<${StageBar} stage=${stage} state=${session.state} />`}
      ${report ? html`<ul class="steps">${report.done.map((text) => html`<li class="done">${text}</li>`)}
          ${report.now && html`<li class="now">${report.now}</li>`}${report.next.map((text) => html`<li>${text}</li>`)}</ul>
        ${(!app.phone || found.restedAt) && html`<p class="quiet">Written ${since(report.at)}</p>`}`
        : !replyAbove && html`<p>${session.lastReply || 'It has written no summary and no reply yet.'}</p>`}
    </section>`}
    ${project && html`<${OrchestratorSection} key=${project} project=${project} within=${`${session.conversation.agent}:${session.conversation.id}`} context=${orchestrates ? snapshot?.session.contextUsed : undefined} app=${app} stamp=${stamp} />`}
    </${Deck}>
    ${report?.decided.length ? html`<section class="decided"><h3>You decided</h3>${report.decided.map((text) => html`<p>${text}</p>`)}</section>` : ''}
    ${lines.length > 0 && html`<section><h3>Latest with other sessions</h3>${lines.map(({ a, b, newest }) => html`<button type="button" class="latest" key=${`${a}|${b}`}
      onClick=${() => app.pick({ kind: 'pair', a, b })}><span>${KIND_LABELS[newest.kind]} ${newest.from === session.key ? `to ${names.get(newest.to)}` : `from ${names.get(newest.from)}`}</span>
      <span class="quiet">${time(newest.at)}</span>${deliveryNote(newest) && html`<small class=${newest.delivery === 'failed' ? 'error' : ''}>${deliveryNote(newest)}</small>`}</button>`)}</section>`}
  </div>`;
}

// Every project that is not on the graph, also those in the row under it: from here one opens its orchestrator, or gets one.
function QuietProjects({ quiet, app }) {
  return quiet.length > 0 && html`<section><h3>Quiet projects</h3><p class="quiet">None of these has a session on the graph. Choose one to open its orchestrator, or to start one.</p>
    <div class="quiet-projects">${quiet.map(({ key, name, led, orchestrator }) => html`<button type="button" key=${key}
      onClick=${() => orchestrator ? app.pick({ kind: 'session', tab: 'summary' }, orchestrator.conversation) : app.pick({ kind: 'project', key, name })}>
      <strong>${name}</strong><small>${led ? 'Has an orchestrator' : 'No orchestrator'}</small></button>`)}</div></section>`;
}

function Pair({ a, b, names, stamp }) {
  const [count, setCount] = useState(0);
  const box = useRef(null);
  useLayoutEffect(() => { box.current.scrollTop = box.current.scrollHeight; }, [count]);
  return html`<div class="overlay-body" ref=${box}><${MessageList} sides=${[a, b]} names=${names} stamp=${stamp} onCount=${setCount} /></div>`;
}

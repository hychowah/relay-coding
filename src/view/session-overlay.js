// The panel over the graph: what needs the user, one session as its summary
// or its chat, a project without an orchestrator, a feature that sessions share, or the messages between two sessions. It draws the graph's answer and
// the open session's snapshot, and changes neither.
import { goneWords, html, lastActive, modelAndEffort, pathOf, since, time, useEscape, useLayoutEffect, useRef, useState } from './ui.js';
import { Deck, leftIn } from './for-you.js';
import { restingWords } from './graph-bar.js';
import { HeldNotes } from './held-press.js';
import { OrchestratorSection } from './orchestrator.js';
import { hiddenWords } from './shown-workspaces.js';
import { TellsOnGraph } from './graph-note.js';
import { pendingFollowUps } from './conversation.js';
import { AwayChanges, AwayLeft, RecapLink, awayTitle } from './away.js';
import { KIND_LABELS, MessageList, deliveryNote, wasLost } from './messages.js';
import { StageBar } from './change-progress.js';
import { useFinish } from './finish.js';
import { SharedFeature, featureOf, featuresWith, halfName, listOf } from './shared-feature.js';


/** The kinds of decision that a conversation has its own controls for. */
const IN_CHAT = ['approval', 'form', 'follow-up', 'reply', 'prompt', 'held'];

/**
 * `panel` is what the user picked (main.js) and `open` the open session's conversation, `names` each place's name by key, `sessions` each session with its name by
 * key, and `found` the picked one. `opens` hears which decision is open in You. `read`: whether the graph was read since Relay opened `panel.decision`, and `answered`: that reading still has it, so where it does not show the user has just answered it. `startIn(key)`: the workspace a session of that project can start in, if one can. `moveProject(key, place)` puts a project on the graph or in the bar. `write(panel)` draws the open
 * session's message box for a panel (composer.js). `style` sets its width; Chat has its own. Escape closes it unless something inside
 * used the key, as the message box of a working session does to stop it.
 */
export function Overlay({ panel, read, answered, opens, open, graph, names, sessions, found, startIn, moveProject, stamp, snapshot, chat, write, app, style }) {
  const { phone } = app;
  const box = useRef(null);
  useEscape(() => app.pick(null));
  const { decisions } = graph.forYou;
  const id = panel.kind === 'pair' ? `${panel.a}|${panel.b}` : panel.kind === 'session' ? open.id : panel.key ?? panel.kind;
  useLayoutEffect(() => { box.current.focus({ preventScroll: true }); }, [id, !!panel.away]);
  useLayoutEffect(() => { if (panel.decision) box.current.focus({ preventScroll: true }); }, [panel.decision]);
  // The decision that Relay opened is what shows until the user opens another or this one is done.
  const arrived = useRef(null), opensOne = (item) => {
    opens(item);
    if (!panel.decision) return;
    if (item?.ref === panel.decision.ref) arrived.current = panel.decision;
    else if (item || arrived.current === panel.decision) app.leaveDecision(panel.decision);
  };
  const chatting = panel.kind === 'session' && panel.tab === 'chat';
  const own = found ? decisions.filter((item) => item.about.includes(found.session.key)) : [];
  const finish = useFinish({ id, found: panel.kind === 'session' ? found : undefined, own, status: snapshot?.session.status, app });
  const lead = panel.kind === 'project' ? panel.key : panel.kind === 'session' && found?.orchestrates ? found.session.key : undefined, place = lead && startIn(lead);
  const takeovers = new Map(graph.projects.filter(({ takeover }) => takeover).map((project) => [project.key, project]));
  const see = (key) => sessions.has(key) ? app.pick({ kind: 'session', tab: 'summary' }, sessions.get(key).session.conversation)
    : app.pick({ kind: 'project', key, name: takeovers.get(key)?.name });
  // What this panel's own cards show, which say themselves why an answer came back.
  const carded = panel.kind === 'you' ? decisions : panel.kind !== 'session' ? [] : chatting ? own.filter(({ kind }) => !IN_CHAT.includes(kind)) : own;
  let title, sub, body, foot;
  if (panel.kind === 'you') {
    const recap = panel.away && graph.away;
    title = recap ? awayTitle : 'For you';
    sub = recap ? `${time(recap.from)} to ${time(recap.to)}` : graph.incomplete ? 'The mailbox could not be read just now, so this may not be all' : decisions.length ? 'You can undo an answer for 5 seconds' : hiddenWords(graph.workspaces).waiting ? 'Nothing needs you in the workspaces that show' : 'Nothing needs you';
    body = html`<div class="overlay-body">${recap ? html`<${AwayLeft} graph=${graph} app=${app} />` : graph.away && html`<${RecapLink} away=${graph.away} app=${app} />`}
      ${panel.decision && read && !decisions.some(({ ref }) => ref === panel.decision.ref) && html`<p class="decision-gone" role="status"><strong>${answered ? 'You have just answered this decision.' : goneWords(graph.incomplete)}</strong>${decisions.length > 0 && ' Below is what needs you now.'}</p>`}
      <${Deck} key="waiting" items=${decisions} sessions=${sessions} takeovers=${takeovers} app=${app} stamp=${stamp} see=${see} first=${panel.open} only=${panel.decision} opens=${opensOne} />
      <${TellsOnGraph} tells=${graph.tells} app=${app} />
      ${recap && html`<${AwayChanges} away=${recap} app=${app} />`}</div>`;
  } else if (panel.kind === 'project') {
    const project = graph.projects.find(({ key }) => key === panel.key), resting = graph.quiet.find(({ key }) => key === panel.key), waits = (project ?? resting)?.messagesWaiting;
    title = project?.name ?? panel.name;
    sub = !project ? resting ? restingWords(resting) : 'Not on the graph now' : project.takeover || project.orchestrator ? 'Orchestrator' : 'No orchestrator';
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
    ${place && html`<button type="button" class="link" onClick=${() => app.newInGraph(place)}>New session</button>`}
    ${finish.link}</p>${lead && html`<${MoveProject} graph=${graph} of=${lead} move=${moveProject} />`}`;
  return html`<div class="overlay-veil ${chatting ? 'dim' : ''}" aria-hidden="true" onClick=${() => app.pick(null)}></div>
    <div class="overlay-place ${chatting ? 'whole' : ''}" style=${chatting ? undefined : style}>
      <section class="overlay" ref=${box} role="dialog" aria-label=${title} tabindex="-1">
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
  if (graph.incomplete || !project && !graph.quiet.some(({ key }) => key === of)) return '';
  return html`<p class="move-project"><button type="button" onClick=${() => move(of, project ? 'down' : 'up')}>${project ? '↓ Move down to the bar' : '↑ Move up to the graph'}</button></p>`;
}

/** Whether `title` has the words of `name` in it, however they are joined. */
function says(title, name) {
  const words = (text) => ` ${text.toLowerCase().split(/[^\p{L}\p{N}]+/u).join(' ').trim()} `;
  return words(title).includes(words(name));
}

/** Of a session whose orchestrator was asked about it, and has time left to answer. */
const Quiet = ({ quiet: { since: at, asked }, left, project, purpose }) => html`${purpose && html`<p class="purpose">${purpose}</p>`}
  <dl class="facts"><div><dt>Quiet since</dt><dd>${time(at)}</dd></div>${left && html`<div><dt>Work left</dt><dd>${left}</dd></div>`}
    <div><dt>Asked</dt><dd>${project} orchestrator, ${time(asked.at)}</dd></div><div><dt>Needs you</dt><dd>${asked.until > Date.now() ? `Only if it has not answered by ${time(asked.until)}` : 'Its orchestrator asks you something first'}</dd></div></dl>
  <details class="app-sent"><summary>What the app sent</summary><p>${asked.text}</p></details>`;

/** What a session is for, where it is, what comes next and whether it needs the user. What nobody knows is left out. `own`: its decisions, which stand below. */
function Facts({ session: { report, state, quiet }, own, project, incomplete }) {
  if (quiet?.asked && state !== 'stopped') return html`<${Quiet} quiet=${quiet} left=${leftIn({ report })} project=${project} purpose=${report?.purpose} />`;
  const now = report?.now, next = report?.next[0];
  const needs = own.some(({ answering }) => !answering) ? 'Yes, see below' : state === 'asking' ? 'Yes' : incomplete ? 'Not known: the mailbox could not be read just now' : 'No';
  return html`${report?.purpose && html`<p class="purpose">${report.purpose}</p>`}
    <dl class="facts">${now && html`<div><dt>Now</dt><dd>${now}</dd></div>`}${next && html`<div><dt>Next</dt><dd>${next}</dd></div>`}<div><dt>Needs you</dt><dd>${needs}</dd></div></dl>`;
}

function Summary({ graph, found, names, snapshot, own, sessions, stamp, below, app }) {
  if (!found) return html`<div class="overlay-body"><p class="quiet">This session has left the graph. Chat still shows it.</p></div>`;
  const { session, orchestrates } = found, { report, stage } = session;
  // The section stays with the session that hands over, also once it gave up the role, and shows with the new one.
  const project = orchestrates ? session.key : graph.projects.find(({ takeover }) => takeover && [takeover.from, takeover.session].includes(session.key))?.key;
  const lines = graph.lines.filter(({ a, b }) => a === session.key || b === session.key).sort((x, y) => y.newest.at - x.newest.at).slice(0, 4);
  // The card above shows the agent's latest words whole when they ask. A reply that is only an error or a notice is not
  // among them, so it stays here.
  const newest = snapshot?.blocks?.findLast((block) => block.kind === 'agent' || (block.kind === 'note' && ['error', 'event'].includes(block.type)));
  const replyAbove = !!session.asked && newest?.kind !== 'note' && own.some(({ kind }) => kind === 'reply');
  return html`<div class="overlay-body summary">
    <${Facts} session=${session} own=${own} project=${found.project} incomplete=${graph.incomplete} />
    <${Deck} items=${own} sessions=${sessions} app=${app} stamp=${stamp} below=${below}>
    ${featuresWith(graph.features, session.key).map((feature) => html`<button type="button" class="half shared" key=${feature.key} onClick=${() => app.pick({ kind: 'feature', key: feature.key, name: feature.name, from: session.key })}>
      <strong>Part of a shared feature: ${feature.name}</strong><span>Works with ${listOf(feature.halves.filter(({ key }) => key !== session.key).map((half) => half.project ? `${halfName(half, sessions)} in ${half.project}` : halfName(half, sessions)))}.</span></button>`)}
    ${(stage || report || !replyAbove) && html`<section><h3>Progress</h3>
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
      <span class="quiet">${time(newest.at)}</span>${deliveryNote(newest) && html`<small class=${wasLost(newest) ? 'error' : ''}>${deliveryNote(newest)}</small>`}</button>`)}</section>`}
  </div>`;
}

function Pair({ a, b, names, stamp }) {
  const [count, setCount] = useState(0);
  const box = useRef(null);
  useLayoutEffect(() => { box.current.scrollTop = box.current.scrollHeight; }, [count]);
  return html`<div class="overlay-body" ref=${box}><${MessageList} sides=${[a, b]} names=${names} stamp=${stamp} onCount=${setCount} /></div>`;
}

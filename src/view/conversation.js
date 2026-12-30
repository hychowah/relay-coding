// The scrollable session history, including tool steps and their approval controls.
import { useMemo } from './preact.js';
import { AgentMark, Counts, DiffView, Fold, Markdown, WorkingMark, ago, api, duration, html, pathOf, time, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { recordActivity } from './bridge.js';
import { useSessionHistory } from './session-history.js';
import { useSwipeScrollRescue } from './swipe-scroll.js';
import { FollowUp } from './composer.js';
import { ReplyText } from './reply.js';
import { FileCard, placeFiles } from './shown-files.js';
import { holdReload, keepForReload, takeReloadValue } from './refresh.js';

const HISTORY_BATCH = 20;
const needsAnswer = (item) => item.approval?.state === 'pending' || item.steps?.some(needsAnswer);

// Only mounted items have layout boxes. Save the visible item's offset so prepending history
// or restoring a snapshot with a different tail leaves the reader on the same message.
function visibleAnchor(scroller, history) {
  if (!scroller.clientHeight) return;
  const top = scroller.getBoundingClientRect().top;
  for (const item of history.children) {
    const box = item.getBoundingClientRect();
    if (box.bottom > top) return { id: item.dataset.id, offset: box.top - top };
  }
}

const entryById = (history, id) => Array.from(history.children).find((item) => item.dataset.id === id);

function restoreAnchor(scroller, history, anchor) {
  const item = anchor && entryById(history, anchor.id);
  if (!item) return false;
  scroller.scrollTop += item.getBoundingClientRect().top - scroller.getBoundingClientRect().top - anchor.offset;
  return true;
}

export function Conversation({ snapshot, app }) {
  const { session, files } = snapshot;
  const path = pathOf(session), key = `${path}:scroll`;
  const pages = useSessionHistory(path, snapshot);
  // The files the session showed stand among its messages. `latest` is what a reload would show again.
  const latest = useMemo(() => placeFiles(snapshot.blocks, files, !snapshot.before), [snapshot]);
  const blocks = useMemo(() => placeFiles(pages.blocks, files, !pages.before), [pages.blocks, files, pages.before]);
  const [position] = useState(() => takeReloadValue(key, () => null));
  // Old deployment checkpoints measured scrollTop in a fully mounted transcript.
  const [count, setCount] = useState(position?.count ?? (position?.stick === false ? Infinity : HISTORY_BATCH));
  const scroller = useRef(null), history = useRef(null), stick = useRef(position?.stick ?? true);
  const first = useRef(position?.first), restore = useRef(position), focusHistory = useRef(null);
  const lastPosition = useRef(position), previousBlocks = useRef(blocks), releaseReload = useRef(null);
  // Whether the reader is at the tail. A pane that shrank since its observer below last ran has not been scrolled back
  // to its tail yet, so its earlier height counts: a plan or composer opening above or below it is not the reader's scroll.
  const height = useRef(0);
  const followsTail = (el) => el.scrollHeight - el.scrollTop - Math.max(el.clientHeight, height.current) < 80;
  const readPosition = () => ({ top: scroller.current.scrollTop,
    anchor: !stick.current && visibleAnchor(scroller.current, history.current) });
  // Read the outgoing DOM before Preact patches it. A scroll event can still be queued.
  if (blocks !== previousBlocks.current && !restore.current) {
    const visible = scroller.current?.clientHeight;
    if (visible) stick.current = followsTail(scroller.current);
    if (!stick.current) restore.current = visible ? readPosition() : lastPosition.current;
  }
  const anchor = !stick.current && (restore.current ?? lastPosition.current)?.anchor;
  const items = group(blocks);
  const anchorRow = anchor && items.find((row) => row.id === anchor.id || row.members?.some((step) => step.id === anchor.id));
  let start = Math.max(0, items.length - count);
  if (!stick.current && first.current !== undefined) {
    // If the boundary disappeared, keep the requested batch size and the reader's anchored row.
    const previousStart = items.findIndex((item) => item.id === first.current);
    if (previousStart >= 0) start = Math.min(start, previousStart);
  }
  const shown = items.flatMap((block, index) => index >= start || block === anchorRow || needsAnswer(block) ? [{ block, index }] : []);
  const remember = () => {
    if (scroller.current.clientHeight) lastPosition.current = readPosition();
    const reading = !stick.current && lastPosition.current?.anchor;
    if (reading && !latest.some((block) => block.id === reading.id)) {
      releaseReload.current ??= holdReload();
    } else if (releaseReload.current) {
      releaseReload.current();
      releaseReload.current = null;
    }
    return { ...lastPosition.current, stick: stick.current, first: first.current,
      count: Number.isFinite(count) ? count : items.length };
  };
  useLayoutEffect(() => keepForReload(key, () => {
    // A version check can finish before the browser dispatches a queued scroll event.
    const el = scroller.current;
    if (el.clientHeight) stick.current = followsTail(el);
    return remember();
  }));
  useLayoutEffect(() => () => releaseReload.current?.(), []);
  const markVisible = () => {
    const el = scroller.current;
    if (session.replyRevision && el?.clientHeight && !document.hidden && !el.closest('[inert]') && el.scrollHeight - el.scrollTop - el.clientHeight <= 2)
      app.markRead(session);
  };
  const onScroll = ({ currentTarget: el }) => {
    if (!el.clientHeight) return;
    stick.current = followsTail(el);
    remember();
    markVisible();
    if (el.scrollTop <= 1 && el.scrollHeight > el.clientHeight && !el.closest('[inert]')) showEarlier();
  };
  useSwipeScrollRescue(scroller);
  // When the pane changes height, as when the plan or a phone's composer opens or folds, a reader at the tail stays there.
  useEffect(() => {
    const el = scroller.current;
    const observer = new ResizeObserver(() => {
      height.current = el.clientHeight;
      if (stick.current && el.clientHeight) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const previousTail = useRef(undefined);
  const boundary = items.findIndex((item) => item.id === previousTail.current);
  const appended = previousTail.current === null || boundary >= 0;
  useLayoutEffect(() => {
    previousBlocks.current = blocks;
    previousTail.current = items.at(-1)?.id ?? null;
    first.current = items[start]?.id;
    const el = scroller.current;
    if (!el.clientHeight) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (restore.current && !restoreAnchor(el, history.current, anchorRow && { id: anchorRow.id, offset: anchor.offset }))
      el.scrollTop = restore.current.top;
    restore.current = null;
    if (focusHistory.current !== null) entryById(history.current, focusHistory.current)?.focus();
    focusHistory.current = null;
    remember();
    markVisible();
  });
  useEffect(() => {
    document.addEventListener('visibilitychange', markVisible);
    return () => document.removeEventListener('visibilitychange', markVisible);
  }, [session]);
  const hasHidden = shown.length < items.length;
  // The notice of a follow-up question the user dismissed: its card goes with the next snapshot, so it is kept here,
  // where the card was, until the conversation shows a block it did not show then.
  const [dismissed, setDismissed] = useState(null); // { notice, shown: the ids of the blocks shown at the dismissal }
  const noteDismissed = (notice) => setDismissed({ notice, shown: new Set(previousBlocks.current.map((block) => block.id)) });
  useEffect(() => {
    if (dismissed && latest.some((block) => !dismissed.shown.has(block.id))) setDismissed(null);
  }, [latest, dismissed]);
  function showEarlier(event) {
    if (hasHidden) {
      const hidden = items.slice(0, start).filter((item) => item !== anchorRow && !needsAnswer(item));
      const next = hidden[Math.max(0, hidden.length - HISTORY_BATCH)];
      stick.current = false;
      restore.current = readPosition();
      focusHistory.current = event?.detail === 0 ? next.id : null;
      setCount(items.length - items.indexOf(next));
    } else if (!pages.error || event) {
      pages.load(() => {
        if (scroller.current.clientHeight) {
          stick.current = false;
          restore.current = readPosition();
        }
        setCount(history.current.children.length + HISTORY_BATCH);
      });
    }
  }
  const wheelAtTop = (event) => {
    if (event.deltaY < 0 && event.currentTarget.scrollTop <= 1) showEarlier();
  };
  return html`<div class="conversation" ref=${scroller} onScroll=${onScroll} onWheel=${wheelAtTop}><div class="column">
    <p class="day">${session.startedAt ? new Date(session.startedAt).toLocaleDateString([], { dateStyle: 'medium' }) : ''} · ${session.device ? html`<strong class="device-name">${session.device.name}</strong> ` : ''}<code>${session.folder}</code></p>
    ${(hasHidden || pages.before) && html`<button type="button" class="earlier" aria-disabled=${!hasHidden && pages.loading}
      onClick=${showEarlier}>${hasHidden ? 'Show earlier messages' : pages.loading ? 'Loading earlier messages…' : pages.error ? 'Retry earlier messages' : 'Show earlier messages'}</button>`}
    ${pages.error && html`<p class="earlier error" role="status">${pages.error}</p>`}
    <div ref=${history}>${shown.map(({ block, index }, i) => html`<div key=${block.id} data-id=${block.id} tabindex="-1">
      <${Block} arriving=${appended && index > boundary} block=${block} previous=${shown[i - 1]?.index === index - 1 ? items[index - 1] : undefined} session=${session} app=${app} />
    </div>`)}</div>
    ${snapshot.filesUnavailable && html`<p class="quiet" role="status">The files this session showed could not be read just now.</p>`}
    <${Activity} session=${session} blocks=${snapshot.blocks} />
    ${pendingFollowUps(latest).map((step) => html`<${FollowUp} key=${step.approval.requestId} approval=${step.approval} session=${session} app=${app} dismissed=${noteDismissed} />`)}
    ${dismissed && html`<p class="quiet" role="status">${dismissed.notice}</p>`}
    ${session.permissionRequest && html`<${PermissionRequest} key=${pathOf(session)} request=${session.permissionRequest} session=${session} app=${app} />`}
  </div></div>`;
}

// A tool permission request that a Claude Code background session holds for this screen. Claude Code's own prompt
// stays open in its terminal meanwhile, and whichever answers first decides. The input shows whole, as text. The
// card lives as long as the conversation shows a request, so an answer refused because a newer request replaced the
// one answered stays on screen above that newer one. Each request's buttons wait a moment before they answer, so a
// click meant for the request before it, such as a double click's second, does not approve one nobody has read.
export const PERMISSION_READ_TIME = 1_000; // ms
const ANSWERS = { approve: 'Approve', always: 'Always allow', deny: 'Deny' };
/** `hold(words, run)`, here and on a step, makes the answer wait in which the user can undo it (held-press.js). */
export function PermissionRequest({ request, session, app, hold }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false), [ready, setReady] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setReady(request.requestId), PERMISSION_READ_TIME);
    return () => clearTimeout(timer);
  }, [request.requestId]);
  const disabled = busy || ready !== request.requestId;
  const answer = (decision) => hold ? hold(ANSWERS[decision], () => give(decision)) : give(decision);
  const give = async (decision) => {
    setBusy(true);
    recordActivity('approval.answer', { phase: 'started', target: decision });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/approvals/${encodeURIComponent(request.requestId)}`, { decision });
    if (ok) recordActivity('approval.answer', { phase: 'succeeded', target: decision });
    else recordActivity('approval.answer', { phase: 'failed', target: decision, code: unanswered ? 'network-error' : 'approval-failed' });
    const reason = ok ? '' : `${body.error} Check the request shown before answering.`;
    if (!hold) setError(reason);
    await app.refresh();
    app.reloadBar();
    setBusy(false);
    return reason;
  };
  return html`<section class="permission-request" aria-label="Permission request">
    <p>${session.agentName} asks to use <code>${request.tool}</code>.</p>
    <pre>${request.input}</pre>
    ${request.always && html`<p class="quiet">Always allow:</p><ul>${request.always.map((rule) => html`<li>${rule}</li>`)}</ul>`}
    <div class="actions">
      <button type="button" class="primary" disabled=${disabled} onClick=${() => answer('approve')}>Approve</button>
      ${request.always && html`<button type="button" disabled=${disabled} onClick=${() => answer('always')}>Always allow</button>`}
      <button type="button" disabled=${disabled} onClick=${() => answer('deny')}>Deny</button>
    </div>
    ${error && html`<p class="error" role="status">${error}</p>`}
  </section>`;
}

// An optional Codex question can wait long after its turn. Its reply and Dismiss controls sit at the end of the
// conversation, by the waiting label, wherever its row is in the history. The snapshot always carries it.
export const pendingFollowUps = (blocks) => blocks.flatMap((block) => [
  ...(block.approval?.state === 'pending' && block.approval.followUp ? [block] : []), ...pendingFollowUps(block.steps ?? [])]);

/** The steps that wait for the user's Approve or Deny, wherever they are in `blocks`. */
export const pendingApprovals = (blocks) => blocks.flatMap((block) => [
  ...(block.approval?.state === 'pending' && !block.approval.followUp ? [block] : []), ...pendingApprovals(block.steps ?? [])]);

// The last line of the conversation: whether the agent still works, and for how long. The page refetches a
// working snapshot (main.js); this only ticks the elapsed time from the turn's start.
function Activity({ session, blocks }) {
  const { status } = session, [, tick] = useState(0);
  useEffect(() => {
    if (status !== 'running') return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [status]);
  if (session.asking) return html`<p class="activity waiting">Waiting for your reply</p>`;
  if (status === 'waiting' || session.permissionRequest) return html`<p class="activity waiting">Waiting for your approval</p>`;
  if (status === 'blocked') {
    if ((session.prompt?.question || session.prompt?.group) && !session.cannotSend) return '';
    return html`<div class="activity waiting"><div>
      <div>${session.prompt?.reason || 'Claude Code is waiting for input.'}</div>
      <div class="quiet">${session.cannotSend ? 'Answer in the terminal running Claude Code.'
        : html`Answer in Claude Code. Queue only sends a follow-up. In Terminal, find this session with <code>claude agents</code>, then run <code>claude attach ID</code> with its short ID.`}</div>
    </div></div>`;
  }
  if (status === 'stopped') return html`<p class="activity quiet">Not running</p>`;
  if (status !== 'running') {
    const reply = blocks.findLast((block) => block.kind !== 'user')?.at;
    return html`<p class="activity quiet">Idle${reply ? ` · last reply ${ago(reply)}${ago(reply) === 'just now' ? '' : ' ago'}` : ''}</p>`;
  }
  const since = session.turnStartedAt ?? blocks.findLast((block) => block.kind === 'user')?.at;
  const last = blocks.at(-1), step = last?.kind === 'step' && last.state === 'running' ? last : null;
  return html`<p class="activity running"><${WorkingMark} />
    <span>${session.agentName} is working</span>${step ? html`<span class="quiet">·</span> <span class="step-title">${step.title}</span> <code class="detail">${step.detail}</code>` : ''}
    <span class="step-end">${since ? duration(Math.max(0, Math.floor((Date.now() - since) / 1000) * 1000)) : ''}</span></p>`;
}

// Finished neighbouring steps of the same kind fold into one line. Steps with diffs, a proposed plan, approvals or child steps stay apart.
function group(blocks) {
  const out = [];
  const plain = (block) => block.kind === 'step' && block.state === 'completed' && !block.diffs && !block.proposal && !block.approval && !block.steps;
  for (const block of blocks) {
    const last = out.at(-1);
    if (plain(block) && last && (last.kind === 'group' || plain(last)) && last.title === block.title) {
      if (last.kind === 'group') last.members.push(block);
      else out[out.length - 1] = { kind: 'group', id: last.id, title: last.title, members: [last, block] };
    } else out.push(block);
  }
  return out;
}

function Block({ block, previous, session, app, arriving }) {
  // Only messages appended to an open transcript enter. Restoring a tab draws its history at rest.
  const arrival = useRef(arriving).current ? ' arriving' : '';
  if (block.kind === 'user') return html`<div class=${'user' + arrival}><div class="who"><strong>You</strong><span class="quiet">${time(block.at)}</span></div>${block.text && html`<p>${block.text}</p>`}
    ${block.filenames?.map((name) => html`<span class="attached-name" title=${name}>${name}</span>`)}</div>`;
  if (block.kind === 'agent') return html`<div class=${'agent' + arrival}>
    ${previous?.kind !== 'agent' ? html`<div class="who"><${AgentMark} agent=${session.agent} /> <strong>${session.agentName}</strong>
      ${block.model ? html`<span class="chip">${block.model}</span>` : ''}<span class="quiet">${time(block.at)}</span></div>` : ''}
    <${ReplyText} text=${block.text} session=${session} /></div>`;
  if (block.kind === 'note') {
    if (block.type === 'report') {
      const first = block.text.split(/\r?\n/, 1)[0].replace(/^#{1,6}\s+/, '');
      const title = first.length > 80 ? first.slice(0, 79) + '…' : first;
      return html`<details class="note report"><summary>Subagent report · ${title}</summary>
        <${Markdown} text=${block.text} /></details>`;
    }
    if (block.type === 'thinking') return html`<details class="note thinking"><summary>Thinking</summary><p>${block.text}</p></details>`;
    return html`<p class="note ${block.type}">${block.text}</p>`;
  }
  if (block.kind === 'file') return html`<${FileCard} file=${block.file} from=${session.title} />`;
  if (block.kind === 'group') return html`<${Step} step=${{ ...block.members[0], detail: `${block.members[0].detail} and ${block.members.length - 1} more`,
    durationMs: block.members.reduce((sum, member) => sum + (member.durationMs ?? 0), 0), output: undefined, steps: block.members }} session=${session} app=${app} />`;
  return html`<${Step} step=${block} session=${session} app=${app} />`;
}

const ICON = { completed: '✓', running: '•', pending: '◦', error: '✕' };

export function Step({ step, session, app, hold }) {
  const lines = (step.diffs ?? []).reduce((sum, diff) => sum + diff.hunks.reduce((count, hunk) => count + hunk.lines.length, 0), 0);
  const [chosen, setOpen] = useState(!!step.proposal || (lines > 0 && lines <= 30));
  // A pending approval of a file change shows its changes, which are what it asks, however it was left.
  const open = chosen || (lines > 0 && step.approval?.state === 'pending');
  const body = step.diffs || step.proposal || step.output || step.steps;
  const added = (step.diffs ?? []).reduce((sum, diff) => sum + diff.added, 0), removed = (step.diffs ?? []).reduce((sum, diff) => sum + diff.removed, 0);
  return html`<div class="step ${step.state} ${step.diffs ? 'card' : ''} ${open ? 'open' : ''}">
    <button type="button" class="step-line" onClick=${() => body && setOpen(!chosen)} aria-expanded=${body ? open : undefined}>
      <span class="state">${ICON[step.state]}</span>
      <span class="step-title">${step.title}</span> ${!step.approval?.followUp && html`<code class="detail">${step.detail}</code>`}
      <span class="step-end">${step.diffs ? html`<${Counts} added=${added} removed=${removed} />` : ''}
        ${step.durationMs !== undefined ? duration(step.durationMs) : ''}${body ? html`<span class="chevron" aria-hidden="true"></span>` : ''}</span>
    </button>
    ${body ? html`<${Fold} open=${open}>${open && html`<div class="step-body">
      ${(step.diffs ?? []).map((diff) => html`${step.diffs.length > 1 ? html`<p class="file">${diff.file}</p>` : ''}<${DiffView} diff=${diff} />`)}
      ${step.proposal ? html`<div class="proposal"><${Markdown} text=${step.proposal} /></div>` : ''}
      ${step.output ? html`<pre class="output">${step.output}</pre>` : ''}
      ${step.steps ? html`<div class="children">${step.steps.map((child, index, all) => html`<${Block} key=${child.id} block=${child} previous=${all[index - 1]} session=${session} app=${app} />`)}</div>` : ''}
    </div>`}</${Fold}>` : ''}
    ${step.approval?.state === 'pending' ? html`<${Approval} step=${step} session=${session} app=${app} hold=${hold} />` : ''}
  </div>`;
}

function Approval({ step, session, app, hold }) {
  const [error, setError] = useState(''), [busy, setBusy] = useState(false);
  if (step.approval.followUp) return html`<div class="approval"><span>Reply or dismiss it at the end of the conversation.</span></div>`;
  const answer = (decision) => hold ? hold(ANSWERS[decision], () => give(decision)) : give(decision);
  const give = async (decision) => {
    setBusy(true);
    recordActivity('approval.answer', { phase: 'started', target: decision });
    const { ok, body, unanswered } = await api(`${pathOf(session)}/approvals/${encodeURIComponent(step.approval.requestId)}`, { decision });
    if (ok) recordActivity('approval.answer', { phase: 'succeeded', target: decision });
    else recordActivity('approval.answer', { phase: 'failed', target: decision, code: unanswered ? 'network-error' : 'approval-failed' });
    setBusy(false);
    if (!hold) setError(ok ? '' : body.error);
    const read = app.refresh();
    if (hold) await read; // the reading shows what is left before the answer stops standing for it
    return ok ? '' : body.error;
  };
  // The request shows in full, or it cannot be approved here.
  if (step.approval.unreadable) return html`<div class="approval"><span>${session.agentName} asks to ${step.title.toLowerCase()}. ${step.approval.unreadable}
    Deny it here, or answer it in ${session.agentName}.</span>
    <button type="button" disabled=${busy} onClick=${() => answer('deny')}>Deny</button>
    ${error ? html`<p class="error">${error}</p>` : ''}</div>`;
  return html`<div class="approval"><span>${session.agentName} asks to ${step.title.toLowerCase()}${step.approval.asks ? ':' : ' with the changes above.'}</span>
    ${step.approval.asks ? html`<pre class="request">${step.approval.asks}</pre>` : ''}
    <button type="button" class="primary" disabled=${busy} onClick=${() => answer('approve')}>Approve</button>
    <button type="button" disabled=${busy} onClick=${() => answer('deny')}>Deny</button>
    ${error ? html`<p class="error">${error}</p>` : ''}</div>`;
}

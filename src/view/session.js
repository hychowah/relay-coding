// The conversation pane: one session (conversation and composer), the new-session composer, or a draft.
import { api, html, pathOf, useEffect, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { TrustFolder, useSessionChoices } from './session-choices.js';
import { Conversation } from './conversation.js';
import { SessionPlan } from './session-plan.js';
import { Composer } from './composer.js';
import { withFiles, useAttachments } from './attachments.js';
import { useHoldReload, useReloadState } from './refresh.js';

export const ShowBar = ({ app, barOpen }) => barOpen ? '' : html`<button type="button" class="icon show-bar" aria-controls="session-sidebar" aria-expanded="false" title="Show the sidebar" onClick=${app.toggleBar}>☰</button>`;

/** One conversation with its composer. `stopError` shows here where no session heading does, in the graph. `children` stand above the message box: the graph's cards for what it asks. */
export function SessionView({ app, snapshot, error, notice, text, files, barOpen, busy, stop, stopError, children }) {
  useHoldReload(!!files?.length && !snapshot);
  const retry = error && html`<button type="button" onClick=${app.retrySnapshot}>Retry loading session</button>`;
  if (!snapshot) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${error ? 'error' : 'quiet'} role="status">${error || 'Loading the session…'}</p>
    ${retry}
    ${notice && html`<p class="quiet" role="status">${notice}</p>`}</div>`;
  const { session, blocks } = snapshot;
  return html`<div class="session-view">
    ${notice && html`<p class="quiet line" role="status">${notice}</p>`}
    ${error ? html`<p class="error line" role="status">${error} ${retry}</p>` : ''}
    ${stopError && html`<p class="error line" role="status">${stopError}</p>`}
    <${SessionPlan} path=${pathOf(session)} plan=${session.plan} />
    <${Conversation} snapshot=${snapshot} app=${app} />
    ${children}
    <${Composer} session=${session} blocks=${blocks} app=${app} busy=${busy} stop=${stop} initial=${text} initialFiles=${files} />
  </div>`;
}

// Each workspace's + form as the user left it, until a Start creates the session: leaving for another view and pressing
// + again brings it back. It lasts as long as this page; a reload for a new build keeps only the form on screen, so
// chosen files hold that reload off.
const unstarted = new Map(); // targetId → { text, name, settings, files }

/**
 * A new session from "+": in an existing worktree of the workspace, main by default, with an explicit Start.
 * Model and effort come from the server's lists for the agent; Default sends neither, so the agent's own applies (for
 * an Antigravity model, the first effort agy lists for it).
 * Codex inherits the workspace's permission mode unless the user chooses another.
 */
export function NewSession({ app, targetId, workspace, barError, barOpen }) {
  const kept = unstarted.get(targetId) ?? {};
  const [text, setText] = useReloadState(`new:${targetId}:text`, () => kept.text ?? '');
  // Claude Code's name for the new session, which other sessions use to reach it. Each name is for one session, so it
  // is not saved with the settings below.
  const [name, setName] = useReloadState(`new:${targetId}:name`, () => kept.name ?? '');
  const [error, setError] = useReloadState(`new:${targetId}:error`, () => ''), [busy, setBusy] = useState(false);
  const [trust, setTrust] = useState(null);
  // Files for the first message, as the composer's Attach and paste take them.
  const [files, setFiles] = useState(() => kept.files ?? []);
  useHoldReload(!!files.length);
  const { settings, folder, selection, remember, cards, pills, retry, ready, titlePrompt, attachmentLimits, runsIn, branch } = useSessionChoices(targetId, workspace, kept);
  useEffect(() => { if (targetId) unstarted.set(targetId, { text, name, settings, files }); }, [targetId, text, name, settings, files]);
  if (!targetId) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} /><p class="quiet">Choose a session from the list, or open a workspace to start one.</p></div>`;
  if (!workspace) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class=${barError ? 'error' : 'quiet'} role="status">${barError || 'Loading the workspace…'}</p></div>`;
  const chosenAgent = selection.agent;
  const attachments = useAttachments({ files, setFiles, limits: attachmentLimits, disabled: busy, setError });
  const start = async (trustDirectory) => {
    setBusy(true);
    setTrust(null);
    const target = agentTarget(chosenAgent);
    recordActivity('session.start', { phase: 'started', target });
    const named = chosenAgent === 'claude' && name.trim() ? { name: name.trim() } : {};
    let payload = { targetId, ...selection, ...named, text, titlePrompt, trustDirectory };
    if (files.length) {
      try { payload = await withFiles(payload, files); }
      catch (failure) {
        setBusy(false);
        recordActivity('session.start', { phase: 'failed', target, code: 'file-read-failed' });
        return setError(failure.message);
      }
    }
    const { body, unanswered } = await api('/api/sessions', payload);
    setBusy(false);
    // A conversation opens when it started. Otherwise the text stays here with the reason.
    if (!body.agent) {
      if (body.trustDirectory) {
        recordActivity('session.start', { phase: 'failed', target, code: 'trust-required' });
        setError('');
        return setTrust({ folder, directory: body.trustDirectory });
      }
      recordActivity('session.start', { phase: 'failed', target, code: unanswered ? 'network-error' : 'start-failed' });
      return setError(body.error || 'The session was not started.');
    }
    recordActivity('session.start', { phase: 'succeeded', target });
    unstarted.delete(targetId);
    setFiles([]);
    remember();
    app.reloadBar();
    return app.openConversation(body);
  };
  // A workspace on another device that allows no agent is only browsed.
  if (!workspace.agents.length) return html`<div class="empty"><${ShowBar} app=${app} barOpen=${barOpen} />
    <p class="quiet" role="status">${workspace.device ? `${workspace.name} on ${workspace.device.name} is only browsed: no agent runs there.` : 'No agent runs in this workspace.'}</p></div>`;
  return html`<div class="new-session start-form"><${ShowBar} app=${app} barOpen=${barOpen} />
    <div class="start-head"><h1>New session in ${workspace.name}${workspace.device ? ` on ${workspace.device.name}` : ''}</h1>
      <p class="quiet">Pick an agent and describe the task.</p></div>
    ${cards}
    <div class="composer">
      ${chosenAgent === 'claude' ? html`<input class="session-name" aria-label="Name" title="Other Claude Code sessions reach it by this name"
        value=${name} maxLength="200" placeholder="Session name (optional)" onInput=${(event) => setName(event.target.value)} />` : ''}
      <textarea rows="5" value=${text} onInput=${(event) => setText(event.target.value)} aria-label="Request"
        placeholder="What should the session do?" onPaste=${attachments.onPaste}></textarea>
      ${attachments.tray}
      ${pills}
      ${titlePrompt && html`<small class="quiet">One extra Codex request uses the first turn and its attachments. <q>${titlePrompt}</q></small>`}
      <div class="composer-row">${attachments.attach('attach', html`<svg aria-hidden="true" width="16" height="16" viewBox="0 0 20 20" fill="none"
          stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M16 9.5l-6 6a4 4 0 0 1-5.7-5.7l6.5-6.5a2.7 2.7 0 0 1 3.8 3.8l-6.4 6.4a1.3 1.3 0 0 1-1.9-1.9L12 5.9" /></svg>Attach`)}
        <span class="runs-in quiet">Runs in <code>${runsIn ? '⑂ ' : ''}${branch}</code></span>
        <button type="button" class="primary" disabled=${busy || !ready || !text.trim()} onClick=${() => start()}>${busy ? 'Starting…' : 'Start'}</button></div></div>
    ${retry}
    ${trust?.folder === folder && chosenAgent === 'claude'
      ? html`<${TrustFolder} directory=${trust.directory} disabled=${busy || !ready || !text.trim()} approve=${() => start(trust.directory)} />`
      : error ? html`<p class="error" role="status">${error}</p>` : ''}
  </div>`;
}

/** A draft the agent saved: the new-session composer filled in. Nothing starts until the user presses Start. */
export function DraftView({ app, draft, barOpen }) {
  const [text, setText] = useReloadState(`draft:${draft.draftId}`, () => draft.request);
  const [error, setError] = useReloadState(`draft:${draft.draftId}:error`, () => ''), [busy, setBusy] = useState(false);
  const [directory, setDirectory] = useState(null);
  const act = async (action, trustDirectory) => {
    setDirectory(null);
    setBusy(true);
    const activity = action === 'start' ? 'draft.start' : 'draft.discard';
    const target = agentTarget(draft.agent);
    recordActivity(activity, { phase: 'started', target });
    const { ok, body, unanswered } = await api(`/api/drafts/${encodeURIComponent(draft.draftId)}/${action}`, action === 'start' ? { text, trustDirectory } : {});
    setBusy(false);
    if (body.trustDirectory) recordActivity(activity, { phase: 'failed', target, code: 'trust-required' });
    else if (!ok) recordActivity(activity, { phase: 'failed', target, code: unanswered ? 'network-error' : 'request-failed' });
    else recordActivity(activity, { phase: 'succeeded', target });
    setError(body.error || '');
    setDirectory(body.trustDirectory);
    if (body.draft) app.showDraft(body.draft);
    if (body.draft?.conversation) app.reloadBar();
  };
  return html`<div class="new-session"><${ShowBar} app=${app} barOpen=${barOpen} />
    <h1>${draft.title}</h1>
    <p class="quiet">${draft.target.name} · ${draft.agentName} · permission mode ${draft.permissionMode}</p>
    ${draft.status === 'draft' ? html`
      <p class="quiet">Read the request and edit it if needed. Start sends exactly this text to a new session. Nothing starts until you press Start.</p>
      <div class="composer"><textarea rows="12" value=${text} onInput=${(event) => setText(event.target.value)} aria-label="Request"></textarea>
        <div class="composer-row"><span class="spacer"></span>
          <button type="button" disabled=${busy} onClick=${() => act('discard')}>Discard</button>
          <button type="button" class="primary" disabled=${busy || !text.trim()} onClick=${() => act('start')}>${busy ? 'Starting…' : 'Start'}</button></div></div>`
    : html`<p class=${draft.status === 'failed' ? 'error' : ''}>${draft.status === 'starting' ? 'Starting the session. Reopen this request to see the result.'
        : draft.status === 'discarded' ? 'This request was discarded. Nothing was started.'
        // A started draft with no conversation is one an earlier build started in hapi.
        : draft.status === 'started' ? 'This request started a session that this app does not open.' : draft.reason}</p>
      <details><summary>Request</summary><pre class="output">${draft.request}</pre></details>`}
    ${directory && draft.status === 'draft'
      ? html`<${TrustFolder} directory=${directory} disabled=${busy || !text.trim()} approve=${() => act('start', directory)} />`
      : error ? html`<p class="error" role="status">${error}</p>` : ''}
  </div>`;
}

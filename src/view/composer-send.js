// The user's message to an existing session, posted the one way every form uses: the composer, the graph's cards, an ask
// of another project and a comment on a design.
import { api, pathOf } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { withFiles } from './attachments.js';

/** What a plain message to this session does now: 'resume' a stopped Claude Code conversation first, 'queue' behind
 * the turn under way, or 'send'. */
export function followUpKind({ conversation, status, turnStartedAt }) {
  const agent = conversation?.agent;
  if (agent === 'claude' && status === 'stopped') return 'resume';
  if (agent === 'claude' && status === 'running') return 'queue';
  if (agent === 'antigravity' && (status === 'running' || turnStartedAt)) return 'queue';
  return 'send';
}

/** Posts the user's message to this session, resuming a stopped one as its button said. Answers the API's outcome, with
 * `read` when the files could not be read and nothing was posted. */
export async function postMessage(session, payload, files = []) {
  const target = agentTarget(session.conversation?.agent);
  recordActivity('message.send', { phase: 'started', target });
  if (followUpKind(session) === 'resume') payload = { ...payload, resume: true };
  let outcome = null;
  if (files.length) {
    try { payload = await withFiles(payload, files); }
    catch (error) { outcome = { ok: false, body: { error: error.message }, read: true }; }
  }
  outcome ??= await api(`${pathOf(session)}/messages`, payload);
  if (outcome.ok) recordActivity('message.send', { phase: 'succeeded', target });
  else recordActivity('message.send', { phase: 'failed', target, code: outcome.read ? 'file-read-failed'
    : outcome.body.staleClaim ? 'stale-claim' : outcome.unanswered ? 'network-error' : 'send-failed' });
  return outcome;
}

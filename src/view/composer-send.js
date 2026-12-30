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

/** What to say while an OpenCode session takes no message, since one sent then could go unanswered: until its turn ends. The server refuses one too. */
export const waitsFor = ({ conversation, status }) => conversation?.agent === 'opencode' && ['running', 'waiting'].includes(status)
  ? 'OpenCode takes the next message once this turn ends.' : '';

// A session that cannot get a message has `instead` from the server (src/session-graph.ts): `to` is who gets the user's
// words in its place, and without `to` nobody does. `why` is the reason. A form shows that before the press and passes on what it showed.
const CANNOT = { 'folder-gone': 'The folder this session ran in was removed, so it cannot go on.' };
/** Why the session itself gets no message. */
export const cannotFor = ({ why }) => CANNOT[why];
/** Why the user's words can go nowhere. */
export const LOST = 'This session can no longer get messages, and this app finds no orchestrator of its project to ask instead.';
const cut = (text, most) => { const line = text.replace(/\s+/g, ' ').trim(); return line.length > most ? `${line.slice(0, most - 1)}…` : line; };
/** The line above words that another session than `session` gets, which may not know the matter. `about`: what the session wrote that they answer. */
export const lineFor = ({ title }, about) => about ? `About “${cut(about, 300)}”, which the session “${cut(title || 'Untitled session', 80)}” wrote. That session cannot go on, so my answer is for you:`
  : `This is for the session “${cut(title || 'Untitled session', 80)}”. That session cannot go on, so it goes to you:`;
/** Names the receiver before the press. `what`: the words it gets, as this form calls them. */
export const receiverFor = (name, to, line, what) => `“${cut(name || 'Untitled session', 80)}” cannot go on, so ${cut(to.title, 80)} gets ${what}, under this line: “${line}”`;
/** `text` as its receiver gets it. */
export const messageFor = (session, text, instead, about) => instead?.to ? [lineFor(session, about), text].filter(Boolean).join('\n\n') : text;

/** Posts the user's message to this session, or to `instead.to` where the form showed that one, resuming a stopped receiver
 * as its button said. Answers the API's outcome, with `read` when the files could not be read and nothing was posted, and
 * with `went` when `instead.to` was the receiver. That one's stale record is cleared in its own chat, never from this form. */
export async function postMessage(meant, payload, files = [], instead = undefined) {
  if (instead && !instead.to) return { ok: false, body: { error: LOST } };
  const session = instead?.to ?? meant;
  if (instead) payload = { ...payload, meantFor: `${meant.conversation.agent}:${meant.conversation.id}` };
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
  return instead ? { ...outcome, body: { ...outcome.body, staleClaim: undefined }, went: instead.to } : outcome;
}

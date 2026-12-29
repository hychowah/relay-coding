// The new session the user has not started yet, one per workspace, and its start: the + form (session.js) and the graph's
// overlay (graph-new.js) show the same one. This module holds all of it, so a start goes on and its outcome is kept
// when no form shows, and no second one goes out meanwhile. Attached files stay in this page's memory.
import { api, useEffect, useLayoutEffect, useRef, useState } from './ui.js';
import { agentTarget, recordActivity } from './bridge.js';
import { useAttachments, withFiles } from './attachments.js';
import { holdReload, keepForReload, takeReloadValue, useHoldReload } from './refresh.js';
import { rememberedSettings, useSessionChoices } from './session-choices.js';

const EMPTY = { text: '', name: '', files: [], error: '', trust: null, starting: false };
const forms = new Map(Object.entries(takeReloadValue('new-sessions', () => ({})))), shown = new Set();
keepForReload('new-sessions', () => Object.fromEntries([...forms].map(([id, { text, name, settings, error }]) => [id, { text, name, settings, error }])));

// The page before a deployment may be an earlier build's, which kept each field under a key of its own.
function adoptOlder(targetId) {
  if (forms.has(targetId)) return;
  const kept = ['text', 'name', 'settings', 'error'].map((key) => [key, takeReloadValue(`new:${targetId}:${key}`, () => undefined)]).filter(([, value]) => value !== undefined);
  if (kept.length) forms.set(targetId, Object.fromEntries(kept));
}

const formOf = (targetId) => ({ ...EMPTY, ...forms.get(targetId) });
const tell = () => { for (const redraw of shown) redraw(); };
function change(targetId, part) {
  forms.set(targetId, { ...formOf(targetId), ...part });
  tell();
}

/** What was typed and attached goes along to another workspace, unless something is typed there already or a start is out. */
export function moveUnstarted(from, to) {
  const { text, name, files, starting } = formOf(from), there = formOf(to);
  if (from === to || starting || there.starting || !(text || files.length) || there.text || there.files.length) return;
  forms.set(to, { ...there, text, name, files });
  change(from, { text: '', name: '', files: [] });
}

/** Starts the workspace's form with these choices, once at a time. Gives the new conversation, or nothing and keeps the form with the reason. */
async function startSession(targetId, { selection, titlePrompt, folder, remember }, trustDirectory) {
  const { text, name, files, starting } = formOf(targetId);
  if (starting) return;
  change(targetId, { starting: true, trust: null });
  const release = holdReload(), target = agentTarget(selection.agent);
  const failed = (code, part) => {
    recordActivity('session.start', { phase: 'failed', target, code });
    change(targetId, { starting: false, ...part });
  };
  try {
    recordActivity('session.start', { phase: 'started', target });
    const named = selection.agent === 'claude' && name.trim() ? { name: name.trim() } : {};
    let payload = { targetId, ...selection, ...named, text, titlePrompt, trustDirectory };
    if (files.length) {
      try { payload = await withFiles(payload, files); }
      catch (failure) { return void failed('file-read-failed', { error: failure.message }); }
    }
    const { body, unanswered } = await api('/api/sessions', payload);
    if (body.trustDirectory && !body.agent) return void failed('trust-required', { error: '', trust: { folder, directory: body.trustDirectory } });
    if (!body.agent) return void failed(unanswered ? 'network-error' : 'start-failed', { error: body.error || 'The session was not started.' });
    recordActivity('session.start', { phase: 'succeeded', target });
    // What was typed after the press is for another session.
    const typed = formOf(targetId).text;
    if (typed === text) forms.delete(targetId); else forms.set(targetId, { ...EMPTY, text: typed });
    tell();
    remember();
    return body;
  } finally { release(); }
}

/**
 * The unstarted session of a workspace for the form that shows it: what is typed, its choices (useSessionChoices), its files, and `start`.
 * `workspace` is nothing until it is read. `opened(conversation, shows)` follows a start this form made, with whether the form still shows.
 * The reason of a failed start goes with the form that showed it.
 */
export function useSessionStart(targetId, workspace, opened) {
  useState(() => adoptOlder(targetId));
  const [, redraw] = useState(0), mounted = useRef(true), form = formOf(targetId);
  useLayoutEffect(() => {
    const again = () => redraw((count) => count + 1);
    shown.add(again);
    again(); // it may have changed since it was drawn
    return () => { shown.delete(again); };
  }, []);
  useEffect(() => () => {
    mounted.current = false;
    const { error, trust, starting } = formOf(targetId);
    if ((error || trust) && !starting) change(targetId, { error: '', trust: null });
  }, []);
  const set = (key) => (value) => change(targetId, { [key]: value });
  useHoldReload(form.files.length > 0);
  const choices = useSessionChoices(targetId, workspace, { own: { settings: form.settings ?? rememberedSettings(targetId), set: set('settings') } });
  const { selection, ready, folder, attachmentLimits } = choices;
  const attachments = useAttachments({ files: form.files, setFiles: set('files'), limits: attachmentLimits, disabled: form.starting, setError: set('error') });
  const start = async (trustDirectory) => {
    const conversation = await startSession(targetId, choices, trustDirectory);
    if (conversation) opened(conversation, mounted.current);
  };
  return { ...form, setText: set('text'), setName: set('name'), choices, attachments, start,
    blocked: form.starting || !ready || !form.text.trim(),
    asksTrust: selection?.agent === 'claude' && form.trust?.folder === folder ? form.trust.directory : '' };
}

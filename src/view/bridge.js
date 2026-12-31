// Relay HTTP protocol v2 for this screen. Keep the context generation across a reload because Relay
// can retain the same frame and compare later messages to the generation it already has.
import { holdReload } from './refresh.js';

let active = null;

/** Report a semantic action/outcome to Relay's bug recorder while recording is enabled.
 *  Returns whether a note was posted, so a caller that reports a failure once per streak can wait for recording. */
export function recordActivity(name, outcome) {
  return active?.(name, outcome) === true;
}

const IDENTIFIER = /^[a-z][a-z0-9._-]{0,63}$/, PHASES = new Set(['started', 'succeeded', 'failed']);

const AGENTS = new Set(['claude', 'codex', 'antigravity', 'opencode']);
/** Return a known agent identifier for activity targets, never an unchecked value. */
export const agentTarget = (agent) => AGENTS.has(agent) ? agent : undefined;

/** Whether Relay may take a picture of what `root` holds: no password field, and no frame that could hide one from this check. */
function screenAllowed(root) {
  if (root.querySelector('input[type=password]')) return false;
  for (const node of root.querySelectorAll('*')) {
    if (node.shadowRoot && !screenAllowed(node.shadowRoot)) return false;
    if (node.matches('iframe,frame,object,embed') && !(node.contentDocument && screenAllowed(node.contentDocument))) return false;
  }
  return true;
}

export function connectBridge({ token, parentOrigin, getContext, present, initialGeneration, onReport }) {
  const parent = window.parent;
  let generation = initialGeneration ?? 0, pending, recording = false, disposed = false;
  let context = { ...getContext(), generation };
  const post = (message) => { if (!disposed) parent.postMessage(message, parentOrigin); };
  const send = (type, fields = {}) => post({ version: 2, token, type, context, ...fields });
  const stale = (commandId) => send('relay.presented', { commandId, status: 'stale' });
  const publish = () => { context = { ...getContext(), generation: ++generation }; };
  const invalidate = () => {
    const previous = pending;
    pending = undefined;
    previous?.controller.abort();
    publish();
    if (previous) stale(previous.id);
  };
  const updateContext = () => {
    if (disposed) return;
    invalidate();
    send('relay.context');
  };
  const emitActivity = (name, outcome) => {
    if (!recording || disposed) return false;
    // Only these three fields of the outcome ever reach the note.
    const fields = {};
    if (outcome && typeof outcome === 'object') {
      for (const key of ['phase', 'target', 'code']) if (outcome[key] !== undefined) fields[key] = outcome[key];
    }
    // A note is fixed identifiers only and must never break the handler that reports it: drop one that is not.
    if (!PHASES.has(fields.phase)) return false;
    for (const value of [name, fields.phase, fields.target, fields.code]) {
      if (value !== undefined && !(typeof value === 'string' && IDENTIFIER.test(value))) return false;
    }
    try {
      post({ ...fields, version: 2, token, type: 'relay.activity', name });
      return true;
    } catch {
      return false;
    }
  };
  active = emitActivity;

  const onMessage = async (event) => {
    const data = event.data;
    if (disposed || event.source !== parent || event.origin !== parentOrigin || data?.version !== 2 || data.token !== token) return;
    if (data.type === 'relay.checkScreen') {
      post({ version: 2, token, type: 'relay.screenChecked', id: data.id, allowed: !pending && screenAllowed(document) });
      return;
    }
    if (data.type === 'relay.report') {
      onReport?.(data);
      return;
    }
    if (data.type === 'relay.recording') {
      recording = data.recording === true;
      return;
    }
    if (data.type === 'relay.theme') {
      const { mode, colors, font, monoFont } = data.theme;
      const style = document.documentElement.style;
      for (const [name, value] of Object.entries({ ...colors, font, monoFont }))
        style.setProperty(`--relay-${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`, value);
      style.setProperty('color-scheme', mode);
      return;
    }
    if (data.type === 'relay.cancel') {
      if (pending?.id === data.commandId) updateContext();
      return;
    }
    if (data.type !== 'relay.present' || typeof data.commandId !== 'string' || !Number.isSafeInteger(data.expectedGeneration)) return;
    if (data.expectedGeneration !== generation) return stale(data.commandId);
    if (pending) { updateContext(); return stale(data.commandId); }

    const operation = { id: data.commandId, controller: new AbortController() };
    pending = operation;
    const release = holdReload();
    try {
      const intent = data.intent;
      if (typeof intent?.viewId !== 'string' || !intent.viewId) {
        emitActivity('view.present', { phase: 'failed', code: 'invalid-intent' });
        throw new Error('App context requires a viewId.');
      }
      if (intent.explanation) {
        emitActivity('view.present', { phase: 'failed', code: 'explanation-unsupported' });
        throw new Error('This app does not support presentation explanations.');
      }
      const shown = await present(intent, { signal: operation.controller.signal });
      if (pending !== operation || disposed) return;
      if (shown.viewId !== intent.viewId) throw new Error('App rendered a different view than requested.');
      context = { ...shown, generation: ++generation };
      send('relay.presented', { commandId: operation.id, status: 'applied' });
    } catch (error) {
      if (pending !== operation || disposed) return;
      publish();
      send('relay.presented', { commandId: operation.id, status: 'failed', error: error.message });
    } finally {
      if (pending === operation) pending = undefined;
      release();
    }
  };

  window.addEventListener('pointerdown', updateContext, true);
  window.addEventListener('keydown', updateContext, true);
  window.addEventListener('message', onMessage);
  send('relay.ready');
  return {
    updateContext,
    recordActivity: emitActivity,
    dispose() {
      if (disposed) return;
      invalidate();
      disposed = true;
      if (active === emitActivity) active = null;
      window.removeEventListener('pointerdown', updateContext, true);
      window.removeEventListener('keydown', updateContext, true);
      window.removeEventListener('message', onMessage);
    },
    get context() { return context; },
  };
}

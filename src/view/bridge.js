// Relay HTTP protocol v2 for this screen. Keep the context generation across a reload because Relay
// can retain the same frame and compare later messages to the generation it already has.
import { holdReload } from './refresh.js';

export function connectBridge({ token, parentOrigin, getContext, present, initialGeneration }) {
  const parent = window.parent;
  let generation = initialGeneration ?? 0, pending;
  let context = { ...getContext(), generation };
  const send = (type, fields = {}) => parent.postMessage({ version: 2, token, type, context, ...fields }, parentOrigin);
  const stale = (commandId) => send('relay.presented', { commandId, status: 'stale' });
  const publish = () => { context = { ...getContext(), generation: ++generation }; };
  const updateContext = () => {
    const previous = pending;
    pending = undefined;
    previous?.controller.abort();
    publish();
    if (previous) stale(previous.id);
    send('relay.context');
  };

  window.addEventListener('pointerdown', updateContext, true);
  window.addEventListener('keydown', updateContext, true);
  window.addEventListener('message', async (event) => {
    const data = event.data;
    if (event.source !== parent || event.origin !== parentOrigin || data?.version !== 2 || data.token !== token) return;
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
      if (typeof intent?.viewId !== 'string' || !intent.viewId) throw new Error('App context requires a viewId.');
      if (intent.explanation) throw new Error('This app does not support presentation explanations.');
      const shown = await present(intent, { signal: operation.controller.signal });
      if (pending !== operation) return;
      if (shown.viewId !== intent.viewId) throw new Error('App rendered a different view than requested.');
      context = { ...shown, generation: ++generation };
      send('relay.presented', { commandId: operation.id, status: 'applied' });
    } catch (error) {
      if (pending !== operation) return;
      publish();
      send('relay.presented', { commandId: operation.id, status: 'failed', error: error.message });
    } finally {
      if (pending === operation) pending = undefined;
      release();
    }
  });
  send('relay.ready');
  return { updateContext, get context() { return context; } };
}

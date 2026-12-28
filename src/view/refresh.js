import { useLayoutEffect, useState } from './preact.js';

// A reload checkpoint belongs to this frame's history entry. Consume it once; ordinary navigation
// continues to discard local edits when it did before. Only the screen reads these values.
const key = 'coding-sessions:reload';
export const restored = history.state?.[key];
if (restored) history.replaceState(null, '');
const restoredFields = restored?.fields ?? {};
const fields = new Map();

export function takeReloadValue(key, initial) {
  if (!Object.hasOwn(restoredFields, key)) return initial();
  const value = restoredFields[key];
  delete restoredFields[key];
  return value;
}

export function keepForReload(key, read) {
  fields.set(key, read);
  return () => fields.delete(key);
}

// Hidden panes report zero scroll offsets. Retain their last visible position and restore only
// when they have a layout box again, including when a deployment restores directly into Chat.
export function preserveScroll(key, element, initial, remember) {
  let position = takeReloadValue(key, () => initial ?? { top: 0, left: 0 });
  const visible = () => element.getClientRects().length > 0;
  const restore = () => { element.scrollTop = position.top; element.scrollLeft = position.left; };
  const read = () => {
    if (visible()) position = { top: element.scrollTop, left: element.scrollLeft };
    return position;
  };
  let wasVisible = visible();
  if (wasVisible) restore();
  element.addEventListener('scroll', read);
  const observer = new ResizeObserver(() => {
    const shown = visible();
    if (shown && !wasVisible) restore();
    wasVisible = shown;
  });
  observer.observe(element);
  const release = keepForReload(key, read);
  return () => { remember(read()); release(); observer.disconnect(); element.removeEventListener('scroll', read); };
}

export function useReloadState(key, initial) {
  const [value, setValue] = useState(() => takeReloadValue(key, initial));
  useLayoutEffect(() => keepForReload(key, () => value), [key, value]);
  return [value, setValue];
}

// As useReloadState, and the value also lasts while its component is gone: a panel closes at one key press, and what the
// user typed there, or the request a retry must repeat, must outlast that.
export const takeKeptValue = (key, initial) => fields.has(key) ? fields.get(key)() : takeReloadValue(key, initial);
export function useKeptState(key, initial) {
  const [value, setValue] = useState(() => takeKeptValue(key, initial));
  useLayoutEffect(() => { keepForReload(key, () => value); }, [key, value]);
  return [value, setValue];
}

let held = 0;
export function holdReload() {
  held++;
  return () => { held--; };
}

export function useHoldReload(hold) {
  useLayoutEffect(() => hold ? holdReload() : undefined, [hold]);
}

export function watchVersion(checkpoint) {
  const loaded = document.querySelector('meta[name="app-version"]').content;
  let checking = false, composition = null, lastInput = -Infinity;
  document.addEventListener('compositionstart', (event) => { composition = event.target; });
  document.addEventListener('compositionend', () => { composition = null; });
  document.addEventListener('input', () => { lastInput = performance.now(); });
  const canReload = () => !held && !composition?.isConnected && performance.now() - lastInput >= 1_000;
  const check = async () => {
    if (checking || !canReload()) return;
    checking = true;
    try {
      const response = await fetch('/api/version', { cache: 'no-store', signal: AbortSignal.timeout(5_000) });
      if (!response.ok) return;
      const { version } = await response.json();
      if (!canReload() || typeof version !== 'string' || !/^[a-f0-9]{64}$/.test(version) || version === loaded) return;
      const values = Object.fromEntries(Array.from(fields, ([name, read]) => [name, read()]));
      if (!canReload()) return;
      history.replaceState({ [key]: { ...checkpoint(), fields: values } }, '');
      location.reload();
    } catch { /* The service may be restarting, or the browser could not save this checkpoint. Try again later. */ }
    finally { checking = false; }
  };
  setInterval(check, 15_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) check(); });
  window.addEventListener('online', check);
  // Let a restored view fetch its current data before checking again.
  if (!restored) check();
}

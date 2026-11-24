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

export function useReloadState(key, initial) {
  const [value, setValue] = useState(() => takeReloadValue(key, initial));
  useLayoutEffect(() => keepForReload(key, () => value), [key, value]);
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

// Unsent composer drafts, one per conversation, kept in this browser so they survive opening another session, closing
// the tab and reloads: the text, the question it answered, an unconfirmed send's retry attempt and the error of a send
// that failed while the conversation was not shown, and whether a send was still out, so a page that comes back without
// it warns before the text is sent again. Files stay in this tab's memory only, and a deployment reload waits
// while a draft that is not shown holds them.
//
// A draft goes when it is sent or emptied, after a day untouched, or when its conversation is seen going from running
// to stopped while no composer shows it. A composer that shows the conversation keeps its draft, so stopping the run
// you are looking at keeps your text.
import { holdReload } from './refresh.js';

const prefix = 'coding.draft:', DAY = 24 * 60 * 60 * 1000;
// Where this browser refuses storage, drafts last as long as this tab.
const memory = new Map(), files = new Map(), shown = new Set();

function read(path) {
  let record = memory.get(path);
  if (!memory.has(path)) {
    try { record = JSON.parse(localStorage.getItem(prefix + path)); }
    catch { record = null; }
  }
  if (record && !(Date.now() - record.at < DAY)) { drop(path); return null; }
  return record ?? null;
}

function write(path, record) {
  try { localStorage.setItem(prefix + path, JSON.stringify(record)); memory.delete(path); }
  catch { memory.set(path, record); }
}

function drop(path) {
  try { localStorage.removeItem(prefix + path); } catch { /* memory only */ }
  memory.delete(path);
  keepFiles(path, []);
}

function keepFiles(path, list) {
  files.get(path)?.release();
  if (list.length) files.set(path, { list, release: holdReload() });
  else files.delete(path);
}

// Drafts left a day ago go, even for conversations this browser never shows again.
try {
  for (let index = localStorage.length - 1; index >= 0; index--) {
    const key = localStorage.key(index);
    if (key?.startsWith(prefix)) read(key.slice(prefix.length));
  }
} catch { /* memory only */ }

// The draft a composer opens with, while it shows the conversation. Its files move to the composer, which holds the
// reload itself. The conversation page cannot say when Claude Code's list failed, so its status drops nothing.
export function openDraft(path) {
  shown.add(path);
  const record = read(path), list = files.get(path)?.list ?? [];
  keepFiles(path, []);
  return record || list.length ? { ...record, text: record?.text ?? '', files: list } : null;
}

// Called as the composer closes: it keeps the files for when the conversation is shown again.
export function closeDraft(path, draft) {
  shown.delete(path);
  saveDraft(path, draft);
}

// `draft`: text, draftQuestion, attempt, files, sending, and `status`, the conversation's status as its page shows it,
// which only a new draft takes: a page cannot tell when Claude Code's list failed, so later changes come from noteStatus.
// Leave out what has not changed.
export function saveDraft(path, draft) {
  const record = read(path) ?? {};
  const next = { ...record, ...draft, files: undefined, status: record.status ?? draft.status };
  const list = draft.files ?? files.get(path)?.list ?? [];
  if (!next.text && !list.length && !next.attempt) { drop(path); return; }
  // A failed send's error stays with its text until the text changes or another send starts.
  if (draft.text !== undefined && draft.text !== record.text) { next.at = Date.now(); delete next.error; }
  if (draft.sending) delete next.error;
  next.at ??= Date.now();
  write(path, next);
  if (!shown.has(path)) keepFiles(path, list);
}

// A draft's record as it is, for a send that settled while its conversation was not shown.
export function keptDraft(path) {
  const record = read(path);
  return record && { ...record, files: files.get(path)?.list ?? [] };
}

// The statuses a sidebar listing reports, only one that Claude Code's list answered. A Claude Code conversation seen
// going from running to stopped drops its draft, unless a composer shows it.
export function noteStatus(path, status) {
  const record = read(path);
  if (!record || !status || record.status === status) return;
  if (!shown.has(path) && status === 'stopped' && record.status && record.status !== 'stopped') { drop(path); return; }
  write(path, { ...record, status });
}

// What the agents in each workspace are doing, as the bar's listings say, and which workspaces had an agent finish
// since this browser last showed them. readBar gives it every listing it applies, and the bar draws from it.
//
// An agent finished when a session that the last trusted listing had working is neither working nor waiting there
// now. A listing with a warning could not tell which sessions run: its counts show, but it raises no flag and leaves
// the baseline alone. The shown workspace is never flagged, and showing it clears its flag. The baseline and flags stay
// in this browser across reloads and deploys. A run that no listing saw working (shorter than one refresh) is not
// flagged.

const storageKey = 'coding.workspace-activity';
let latest = []; // the activity of the last listing applied
let memory = { working: {}, finished: [] }; // kept too, for when the embedding browser doesn't allow storage

// The stored baseline ({workspace id: working session keys}) and flagged workspace ids. Unreadable means none.
function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey));
    if (saved && typeof saved.working === 'object' && Array.isArray(saved.finished)
      && Object.values(saved.working).every(Array.isArray)) return saved;
  } catch { /* fall back to memory */ }
  return memory;
}
function save(state) {
  memory = state;
  try { localStorage.setItem(storageKey, JSON.stringify(state)); } catch { /* memory only */ }
}

/** Applies one listing ({activity, warning}) fetched while `shown` ('all' or a workspace id) was the bar's workspace. */
export function observe({ activity = [], warning }, shown) {
  latest = activity;
  const { working, finished } = load();
  // Showing a workspace clears its flag even when the listing cannot be trusted.
  if (warning) return finished.includes(shown) ? save({ working, finished: finished.filter((id) => id !== shown) }) : undefined;
  const now = new Map(activity.map((entry) => [entry.id, new Set([...entry.working, ...entry.waiting])]));
  const flagged = new Set(finished);
  for (const [id, keys] of Object.entries(working))
    if (id !== shown && keys.some((key) => !now.get(id)?.has(key))) flagged.add(id);
  flagged.delete(shown);
  save({ working: Object.fromEntries(activity.map((entry) => [entry.id, entry.working])), finished: [...flagged] });
}

/**
 * For the workspaces `ids` (the menu's): `byId` maps each that has something to show to {working, waiting, finished}
 * (session counts; finished 1 when flagged), and `elsewhere` sums the ones other than `shown`, with `finished` counting
 * flagged workspaces. The shown workspace is never flagged.
 */
export function workspaceActivity(shown, ids) {
  const flagged = new Set(load().finished), listed = new Map(latest.map((entry) => [entry.id, entry]));
  const byId = new Map(), elsewhere = { working: 0, waiting: 0, finished: 0 };
  for (const id of ids) {
    const entry = listed.get(id), finished = id !== shown && flagged.has(id) ? 1 : 0;
    const tally = { working: entry?.working.length ?? 0, waiting: entry?.waiting.length ?? 0, finished };
    if (!tally.working && !tally.waiting && !finished) continue;
    byId.set(id, tally);
    if (id !== shown) for (const part of ['working', 'waiting', 'finished']) elsewhere[part] += tally[part];
  }
  return { byId, elsewhere };
}

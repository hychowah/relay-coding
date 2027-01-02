// What typing in the open workspace menu or in the graph's bar finds, by Relay's tab search rules for words (its flutter/lib/tab_search.dart),
// without its picks and its search by meaning. Every typed word must be in the workspace's name, its folder's own name or
// its device's name, or be close to one word of them: the word's letters in order ("rsrch" finds research), or a typo
// away ("stokc" finds stock). Parent folders do not count: most workspaces share them, so they would match everything.

/**
 * The `workspaces` that match `query`, best first, each {workspace, name, folder, near}: `name` and `folder` are the
 * [start, end] ranges to mark in the workspace's name and folderLabel, `folder` only for a word the name lacks. A name
 * that is the query comes first, then names that start with it, then the rest by how well their words match. Equal ones
 * keep their order, with the `shown` workspace after the others. `near`: a word is only close to it.
 */
export function searchWorkspaces(query, workspaces, shown) {
  const typed = query.trim().toLowerCase(), words = typed.split(/\s+/);
  const found = [];
  for (const workspace of workspaces) {
    const title = workspace.name.toLowerCase(), places = folderNames(workspace.folderLabel);
    const name = [], folder = [];
    let score = 0, near = false;
    for (const word of words) {
      const match = place(word, title, places);
      if (!match) break;
      score += match.score;
      near ||= match.near === true;
      (match.inFolder ? folder : name).push(match.range);
    }
    if (name.length + folder.length < words.length) continue;
    const tier = title === typed ? 2 : title.startsWith(typed) ? 1 : 0;
    found.push({ tier, score, last: workspace.id === shown, match: { workspace, name, folder, near } });
  }
  // The sort is stable, so equal ones keep the menu's order.
  return found.sort((a, b) => b.tier - a.tier || b.score - a.score || a.last - b.last).map((entry) => entry.match);
}

// The parts of a folderLabel (`~/work/site`, or `Robot 01 · /home/robot/ws` on a device) that count: the device's name
// and the folder's own, each {text, start}.
function folderNames(label) {
  const device = label.indexOf(' · /'), folder = label.lastIndexOf('/') + 1;
  const parts = [{ text: label.slice(folder).toLowerCase(), start: folder }];
  if (device > 0) parts.unshift({ text: label.slice(0, device).toLowerCase(), start: 0 });
  return parts;
}

// Where `word` matches best: 5 at the start of a word of the name, 4 elsewhere in it, 3 in the folder's or device's name,
// 1 when it is close to one of their words.
function place(word, title, places) {
  const at = title.indexOf(word);
  if (at >= 0) {
    const start = [...title.matchAll(/[\p{L}\p{N}]+/gu)].find((part) => title.startsWith(word, part.index));
    return start ? { score: 5, range: [start.index, start.index + word.length] } : { score: 4, range: [at, at + word.length] };
  }
  for (const { text, start } of places) {
    const found = text.indexOf(word);
    if (found >= 0) return { score: 3, range: [start + found, start + found + word.length], inFolder: true };
  }
  if (word.length < 3) return null;
  for (const { text, start, inFolder } of [{ text: title, start: 0, inFolder: false }, ...places.map((part) => ({ ...part, inFolder: true }))])
    for (const { 0: part, index } of text.matchAll(/[\p{L}\p{N}]+/gu))
      if (inOrder(word, part) || isTypo(word, part)) return { score: 1, near: true, range: [start + index, start + index + part.length], inFolder };
  return null;
}

function inOrder(word, part) {
  let at = 0;
  for (const letter of part) if (letter === word[at]) at++;
  return at === word.length;
}

// Whether `part` is as many typos from `word` as its length allows: none up to three letters, one up to seven, two for a
// longer word. A typo is a letter added, left out, changed, or swapped with its neighbour.
function isTypo(word, part) {
  const allowed = word.length <= 3 ? 0 : word.length <= 7 ? 1 : 2;
  if (!allowed || Math.abs(word.length - part.length) > allowed) return false;
  let before = [], last = Array.from({ length: part.length + 1 }, (_, j) => j);
  for (let i = 1; i <= word.length; i++) {
    const row = [i];
    for (let j = 1; j <= part.length; j++) {
      row[j] = Math.min(last[j] + 1, row[j - 1] + 1, last[j - 1] + (word[i - 1] === part[j - 1] ? 0 : 1));
      if (i > 1 && j > 1 && word[i - 1] === part[j - 2] && word[i - 2] === part[j - 1]) row[j] = Math.min(row[j], before[j - 2] + 1);
    }
    [before, last] = [last, row];
  }
  return last[part.length] <= allowed;
}

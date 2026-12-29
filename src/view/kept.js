// Records this browser keeps for the user under `prefix` in its storage, each for a day after its `at`. What the storage
// refuses lasts as long as the tab, and over a reload by the checkpoint in main.js (`unstored`, `restore`).
const DAY = 24 * 60 * 60 * 1000;

/** `gone(key)` hears of each record that goes, also one that ran out. */
export function keptRecords(prefix, gone = () => {}) {
  const memory = new Map();
  const stored = () => {
    try { return Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)).filter((key) => key?.startsWith(prefix)).map((key) => key.slice(prefix.length)); }
    catch { return []; }
  };
  const records = {
    read(key) {
      let record = memory.get(key);
      if (!memory.has(key)) {
        try { record = JSON.parse(localStorage.getItem(prefix + key)); }
        catch { record = null; }
      }
      if (record && !(Date.now() - record.at < DAY)) { records.drop(key); return null; }
      return record ?? null;
    },
    write(key, record) {
      try { localStorage.setItem(prefix + key, JSON.stringify(record)); memory.delete(key); }
      catch {
        // An older copy would tell another tab, or this browser later, that a message which went is still unsent.
        try { localStorage.removeItem(prefix + key); } catch { /* memory only */ }
        memory.set(key, record);
      }
    },
    drop(key) {
      try { localStorage.removeItem(prefix + key); } catch { /* memory only */ }
      memory.delete(key);
      gone(key);
    },
    all: () => [...new Set([...stored(), ...memory.keys()])].flatMap((key) => records.read(key) ?? []),
    unstored: () => [...memory],
    restore(entries) { for (const [key, record] of entries) memory.set(key, record); },
  };
  records.all(); // what ran out goes, also what this browser never shows again
  return records;
}

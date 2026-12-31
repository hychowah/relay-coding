// One JSON file of this app's own in its data folder: read once, and replaced in one step. It holds the one decision on a
// file that is missing and on one that is damaged: there, but not readable, not JSON, or not what its owner's check
// takes. It knows no record's shape; each owner gives its own check.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

/** Its record's file is damaged, so nothing was saved over it. The message is a phrase that names the file. */
export class UnreadableRecord extends Error {}

/** What a file holds, as `check` takes it. `check` throws for anything that is not the record. */
export function readRecord<T>(file: string, check: (saved: unknown) => T): { value: T } | "missing" | "damaged" {
  try { return { value: check(JSON.parse(readFileSync(file, "utf8"))) }; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "damaged"; }
}

/** Replaces the file in one step. Only the user can read it. Throws, with the file as it was, when it cannot. */
export function replaceRecord(file: string, value: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(value, null, 1), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

const watched = new Map<string, { damaged: () => boolean; advice?: string }>();
/** Lets `damageNote` name this file for as long as `damaged` says so, or give `advice`, a phrase, where repairing or
    removing the file alone is not safe. */
export function noteDamage(file: string, damaged: () => boolean, advice?: string) { watched.set(resolve(file), { damaged, advice }); }

/** What the sidebar says of this folder's damaged files whose loss matters, each looked at now; nothing without one. */
export function damageNote(dataDir: string): string | undefined {
  const found = [...watched].filter(([file, { damaged }]) => dirname(file) === resolve(dataDir) && damaged());
  const names = found.flatMap(([file, { advice }]) => advice ? [] : [basename(file)]).sort(), last = names.pop();
  return [...(last ? [`This app could not read ${names.length ? `${names.join(", ")} and ${last}` : last}. Repair or remove ${names.length ? "them" : "it"} in this app’s data folder.`] : []),
    ...found.flatMap(([, { advice }]) => advice ? [`${advice}.`] : [])].join(" ") || undefined;
}

/**
 * A record in memory and its file. A missing file is `empty`. With `what` ("The conversation pins"), its loss matters: a
 * damaged file is never saved over, and each use looks at it again, so a repaired or removed one counts at once. Without
 * `what` it holds a convenience, and a damaged file counts as a missing one.
 */
export class SavedRecord<T> {
  private readonly file: string;
  private readonly name: string;
  private readonly rule: { empty: T; check: (saved: unknown) => T; what?: string };
  private held: T;
  private damaged = false;
  private absent = false;

  constructor(dataDir: string, name: string, rule: { empty: T; check: (saved: unknown) => T; what?: string }) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, name);
    this.name = name;
    this.rule = rule;
    this.held = rule.empty;
    this.look();
    if (rule.what) noteDamage(this.file, () => !!this.unreadable);
  }

  private look() {
    const found = readRecord(this.file, this.rule.check);
    this.damaged = found === "damaged" && this.rule.what !== undefined;
    this.absent = found === "missing";
    if (typeof found === "object") this.held = found.value;
  }

  private get reason() { return `${this.rule.what} could not be read. Repair or remove ${this.name} in this app’s data folder`; }

  /** Why nobody knows what the record holds, a phrase, or nothing. */
  get unreadable(): string | undefined {
    if (this.damaged) this.look();
    return this.damaged ? this.reason : undefined;
  }

  /** Whether there was no file when this first could be told, and nothing was saved since. */
  get missing(): boolean { return !this.unreadable && this.absent; }

  /** What it holds. Throws UnreadableRecord while the file is damaged. */
  get value(): T {
    if (this.unreadable) throw new UnreadableRecord(this.reason);
    return this.held;
  }

  /** The same, but `empty` while the file is damaged: only where that does no harm, as for what the screen shows. */
  get shown(): T {
    if (this.damaged) this.look();
    return this.held;
  }

  /** Saved before it returns. Throws, with nothing changed, when it cannot be. Work `value` out from what the record holds
      now, with nothing awaited between: that look is what lets a repaired file be saved over. */
  save(value: T) {
    if (this.damaged) throw new UnreadableRecord(this.reason); // without a look, whose content this would replace
    replaceRecord(this.file, value);
    this.absent = false;
    this.held = value;
  }

  /** For what no failed save undoes: it counts from now on, and the next save writes it too. Answers whether it was saved. */
  keep(value: T): boolean {
    try { this.save(value); return true; }
    catch { this.held = value; return false; }
  }
}

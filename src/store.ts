import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DRIVEN_AGENTS, type Agent, type DrivenAgent, type Target } from "./config.ts";

export type Status = "draft" | "starting" | "started" | "discarded" | "failed";

export interface Draft {
  id: string;
  targetId: string;
  agent: DrivenAgent;
  title: string;
  request: string;
  status: Status;
  createdAt: string;
  startedAt?: string;
  conversationId?: string; // the started conversation: Claude Code's session id, Codex's thread id or agy's session id
  reason?: string;
}

export const unknownOutcome = "a session may or may not have been created. Check the sessions before asking for this again.";

/** Drafts in one small JSON file. Writes are synchronous so a status change is saved before any await. */
export class DraftStore {
  private readonly file: string;
  private readonly drafts = new Map<string, Draft>();

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "drafts.json");
    if (existsSync(this.file)) {
      for (const draft of JSON.parse(readFileSync(this.file, "utf8")) as Draft[]) {
        // A stop between the create call and its answer leaves the outcome unknown.
        if (draft.status === "starting")
          Object.assign(draft, { status: "failed", reason: `The coding app stopped while starting, so ${unknownOutcome}` });
        this.drafts.set(draft.id, draft);
      }
    }
  }

  get(id: string) { return this.drafts.get(id); }

  create(fields: Pick<Draft, "targetId" | "agent" | "title" | "request">): Draft {
    const draft: Draft = { id: randomUUID(), ...fields, status: "draft", createdAt: new Date().toISOString() };
    this.drafts.set(draft.id, draft);
    this.save();
    return draft;
  }

  update(draft: Draft, fields: Partial<Draft>) {
    Object.assign(draft, fields);
    this.save();
  }

  private save() { save(this.file, [...this.drafts.values()]); }
}

function save(file: string, value: unknown) {
  writeFileSync(file + ".tmp", JSON.stringify(value, null, 1), { mode: 0o600 });
  renameSync(file + ".tmp", file);
}

/** A conversation's device and its folder there (docs/remote-devices.md). */
export interface DeviceBinding { device: string; folder: string }

/**
 * The device each Codex conversation this app started on another device runs on, and its folder there, by Codex's
 * thread id. Codex's rollouts record the folder but not the device, so this file is what keeps a conversation on its
 * device across reloads, restarts and resumes. A binding is written before the conversation's first message and never
 * changed or removed; a conversation without one is this computer's.
 */
export class DeviceBindings {
  private readonly file: string;
  private bindings: Record<string, DeviceBinding>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "remote-conversations.json");
    this.bindings = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(id: string): DeviceBinding | undefined { return Object.hasOwn(this.bindings, id) ? this.bindings[id] : undefined; }

  /** Binds a new conversation; a conversation already bound elsewhere is refused. Saved before it returns. */
  bind(id: string, binding: DeviceBinding) {
    const known = this.get(id);
    if (known) {
      if (known.device === binding.device && known.folder === binding.folder) return;
      throw new Error("This conversation already runs on another device");
    }
    const bindings = { ...this.bindings, [id]: { device: binding.device, folder: binding.folder } };
    save(this.file, bindings);
    this.bindings = bindings;
  }
}

/** The sidebar's pins, by conversation. */
export class ConversationPins {
  private readonly file: string;
  private keys: Set<string>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "conversation-pins.json");
    this.keys = new Set(existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : []);
  }

  has(agent: Agent, id: string) { return this.keys.has(`${agent}:${id}`); }

  set(agent: Agent, id: string, pinned: boolean) {
    const key = `${agent}:${id}`;
    if (this.keys.has(key) === pinned) return;
    const keys = new Set(this.keys);
    if (pinned) keys.add(key);
    else keys.delete(key);
    save(this.file, [...keys]);
    this.keys = keys;
  }
}

/** One text value per conversation, keyed by agent and transcript id, in one JSON file. */
class ConversationValues {
  private readonly file: string;
  private values: Record<string, string>;

  constructor(dataDir: string, name: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, name);
    this.values = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
  }

  get(agent: Agent, id: string): string | undefined { return this.values[`${agent}:${id}`]; }

  set(agent: Agent, id: string, value: string) {
    const values = { ...this.values, [`${agent}:${id}`]: value };
    save(this.file, values);
    this.values = values;
  }
}

/** Screen names for conversations. */
export class ConversationNames extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "conversation-names.json"); }
}

/** For a conversation, what it asked when the user chose Not waiting (`Conversation.question`). */
export class DismissedQuestions extends ConversationValues {
  constructor(dataDir: string) { super(dataDir, "dismissed-questions.json"); }
}

/** The optional Codex follow-up questions the user dismissed, by conversation and Codex's own question id. */
export class DismissedFollowUps {
  private readonly file: string;
  private keys: Set<string>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "dismissed-follow-ups.json");
    this.keys = new Set(existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : []);
  }

  has(id: string, question: string) { return this.keys.has(JSON.stringify([id, question])); }

  add(id: string, question: string) {
    const key = JSON.stringify([id, question]);
    if (this.keys.has(key)) return;
    save(this.file, [...this.keys, key]);
    this.keys = new Set([...this.keys, key]);
  }
}

/** One Antigravity conversation's run record: its mode and model, when this app's process for it started, and when the
    last one ended (ms). */
export interface AntigravityRun { mode?: string; model?: string; processSince?: number; endedAt?: number }

/**
 * What this app records of each Antigravity conversation it runs: the mode and the model it runs in (agy keeps no
 * record of Always proceed; the model is the one the user chose on this screen), and since when a process of this
 * app's runs it (`processSince`, cleared when that process ends). On load, a mark left by a process that a service
 * restart ended becomes that conversation's `endedAt`. Writes are synchronous.
 */
export class AntigravityRuns {
  private readonly file: string;
  private runs: Record<string, AntigravityRun>;

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "antigravity-runs.json");
    this.runs = existsSync(this.file) ? JSON.parse(readFileSync(this.file, "utf8")) : {};
    const now = Date.now(), left = Object.entries(this.runs).filter(([, run]) => run.processSince !== undefined);
    // The process ended at or before this load, so a status agy wrote while it ran predates `endedAt`.
    if (left.length) this.save(Object.fromEntries(Object.entries(this.runs).map(([id, { processSince, ...run }]) =>
      [id, processSince === undefined ? run : { ...run, endedAt: now }])));
  }

  get(id: string): AntigravityRun | undefined { return this.runs[id]; }

  setMode(id: string, mode: string) { this.update(id, { mode }); }

  setModel(id: string, model: string) { this.update(id, { model }); }

  /** This app no longer chooses the conversation's model. */
  clearModel(id: string) {
    const { model, ...run } = this.runs[id] ?? {};
    this.save({ ...this.runs, [id]: run });
  }

  /** A process of this app's runs the conversation from `at`. */
  started(id: string, at: number) { this.update(id, { processSince: at }); }

  /** This app's process for the conversation ended at `at`. */
  ended(id: string, at: number) {
    const { processSince, ...run } = this.runs[id] ?? {};
    this.save({ ...this.runs, [id]: { ...run, endedAt: at } });
  }

  private update(id: string, fields: AntigravityRun) { this.save({ ...this.runs, [id]: { ...this.runs[id], ...fields } }); }

  private save(runs: Record<string, AntigravityRun>) {
    save(this.file, runs);
    this.runs = runs;
  }
}

/** One kept reading: when it was read (epoch ms) and what was read, unchecked. */
export interface KeptReading { at: number; value: unknown }
const KEPT_BYTES = 256 * 1024;

/**
 * The last good model list and usage reading agy gave (antigravity-models.ts checks what it saves and what it reads
 * back), each with when it was read, in one small JSON file, so that after a restart the screen answers at once. It
 * holds only what the screen shows; nothing of any conversation. A file that is missing, over 256 KiB or cannot be
 * parsed is ignored, as is an entry without a time; an entry its reader rejects is left out of the next save. Writes are synchronous and atomic; one that fails leaves the file as
 * it was and keeps the new reading in memory.
 */
export class AntigravityKept {
  private readonly file: string;
  private kept: Partial<Record<"models" | "usage", KeptReading>> = {};

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, "antigravity-kept.json");
    try {
      if (statSync(this.file).size > KEPT_BYTES) return;
      const saved = JSON.parse(readFileSync(this.file, "utf8"));
      for (const kind of ["models", "usage"] as const) {
        const entry = saved?.[kind];
        if (typeof entry?.at === "number" && Number.isFinite(entry.at) && entry.value !== undefined) this.kept[kind] = { at: entry.at, value: entry.value };
      }
    } catch { /* No file, or one that cannot be read: nothing is kept. */ }
  }

  get(kind: "models" | "usage"): KeptReading | undefined { return this.kept[kind]; }

  /** Forgets an entry its reader would not use, so that the next save leaves it out. */
  drop(kind: "models" | "usage") { const { [kind]: _, ...rest } = this.kept; this.kept = rest; }

  set(kind: "models" | "usage", value: unknown, at = Date.now()) {
    this.kept = { ...this.kept, [kind]: { at, value } };
    try { save(this.file, this.kept); } catch { /* The next good read saves again. */ }
  }
}

/**
 * The folders the user added as workspaces on the screen, in one small JSON file. Each is a workspace like a target
 * that allows every agent this app drives (`DRIVEN_AGENTS`), in Codex's `default` mode (codex.ts); Claude Code gets the + form's mode.
 */
export class FolderStore {
  private readonly file: string;
  private readonly hiddenFile: string;
  private hidden: string[];
  private readonly folders: { id: string; name: string; directory: string }[] = [];

  constructor(dataDir: string) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.hiddenFile = join(dataDir, "hidden-targets.json");
    this.hidden = existsSync(this.hiddenFile) ? JSON.parse(readFileSync(this.hiddenFile, "utf8")) : [];
    this.file = join(dataDir, "folders.json");
    if (existsSync(this.file)) this.folders.push(...JSON.parse(readFileSync(this.file, "utf8")));
  }

  /** Removing a configured target changes its menu visibility only. Its configuration still governs sends. */
  visible(id: string) { return !this.hidden.includes(id); }

  setVisible(id: string, visible: boolean) {
    if (this.visible(id) === visible) return;
    const hidden = visible ? this.hidden.filter((entry) => entry !== id) : [...this.hidden, id];
    save(this.hiddenFile, hidden);
    this.hidden = hidden;
  }

  list(): Target[] {
    return this.folders.map((folder) => ({ ...folder, description: "", agents: [...DRIVEN_AGENTS], permissionMode: "default" }));
  }

  /** Adds a resolved folder, named by its last segment and made unique among `names`, or answers it if already added. */
  add(directory: string, names: string[]): Target {
    const id = "folder-" + createHash("sha256").update(directory).digest("hex").slice(0, 16);
    if (!this.folders.some((folder) => folder.id === id)) {
      const last = basename(directory) || directory;
      let name = last;
      for (let count = 2; names.includes(name); count++) name = `${last} (${count})`;
      this.folders.push({ id, name, directory });
      save(this.file, this.folders);
    }
    return this.list().find((folder) => folder.id === id)!;
  }

  /** Forgets an added folder. Nothing on disk changes. */
  remove(id: string) {
    const index = this.folders.findIndex((folder) => folder.id === id);
    if (index < 0) return false;
    this.folders.splice(index, 1);
    save(this.file, this.folders);
    return true;
  }
}

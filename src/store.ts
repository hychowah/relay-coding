import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Agent } from "./config.ts";

export type Status = "draft" | "starting" | "started" | "discarded" | "failed";

export interface Draft {
  id: string;
  targetId: string;
  agent: Agent;
  title: string;
  request: string;
  status: Status;
  createdAt: string;
  startedAt?: string;
  sessionId?: string; // hapi's session
  conversationId?: string; // a Claude Code background session's conversation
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

  private save() {
    writeFileSync(this.file + ".tmp", JSON.stringify([...this.drafts.values()], null, 1), { mode: 0o600 });
    renameSync(this.file + ".tmp", this.file);
  }
}

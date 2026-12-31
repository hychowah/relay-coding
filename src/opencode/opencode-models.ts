// The models OpenCode offers, as the menus show them: read only on the user's press, and kept in one file of the data
// folder, so that a page or a form shows the last list and starts nothing. A session's message is checked against a list
// read then (opencode-drive.ts), never against this one. It holds names only, and knows no process or connection.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpencodeModel, OpencodeServer } from "./opencode-server.ts";

/** `at`: when it was read, in epoch ms. */
export interface OpencodeModelList { at: number; models: OpencodeModel[] }

export interface OpencodeModels {
  /** The last list read. Starts nothing. */
  kept(): OpencodeModelList | undefined;
  /** Reads it again, which may start this app's server: only for the user's press. When it throws, the last list stays. */
  read(): Promise<OpencodeModelList>;
}

export function createOpencodeModels({ server, dataDir }: { server: Pick<OpencodeServer, "models">; dataDir: string }): OpencodeModels {
  const file = join(dataDir, "opencode-models.json");
  let list: OpencodeModelList | undefined, reading: Promise<OpencodeModelList> | undefined;
  try {
    const { at, models } = JSON.parse(readFileSync(file, "utf8")), isText = (value: unknown) => typeof value === "string";
    if (Number.isFinite(at) && Array.isArray(models) && models.every((model) => [model?.id, model?.label, model?.provider].every(isText) && Array.isArray(model.efforts) && model.efforts.every(isText)))
      list = { at, models };
  } catch { /* No list yet, or one that cannot be read: the user loads it again. */ }
  async function read() {
    list = { at: Date.now(), models: await server.models() };
    try {
      mkdirSync(dataDir, { recursive: true, mode: 0o700 });
      writeFileSync(file + ".tmp", JSON.stringify(list), { mode: 0o600 });
      renameSync(file + ".tmp", file);
    } catch { /* It holds until this app restarts. */ }
    return list;
  }
  return { kept: () => list, read: () => reading ??= read().finally(() => { reading = undefined; }) };
}

// The models OpenCode offers, as the menus show them: read only on the user's press, and kept in one file of the data
// folder, so that a page or a form shows the last list and starts nothing. A session's message is checked against a list
// read then (opencode-drive.ts), never against this one. It holds names only, and knows no process or connection.
import { SavedRecord } from "../saved-record.ts";
import type { OpencodeModel, OpencodeServer } from "./opencode-server.ts";

/** `at`: when it was read, in epoch ms. `old`: the server was at work and could not start again for it, so what the user
    changed in OpenCode since that start may be missing. */
export interface OpencodeModelList { at: number; models: OpencodeModel[]; old: boolean }

export interface OpencodeModels {
  /** The last list read. Starts nothing. */
  kept(): OpencodeModelList | undefined;
  /** Reads it again, which starts this app's server, again when it is at rest: only for the user's press. When it throws, the last list stays. */
  read(): Promise<OpencodeModelList>;
}

export function createOpencodeModels({ server, dataDir }: { server: Pick<OpencodeServer, "models">; dataDir: string }): OpencodeModels {
  const isText = (value: unknown) => typeof value === "string";
  // Without one that can be read, the user loads it again.
  const saved = new SavedRecord<OpencodeModelList | undefined>(dataDir, "opencode-models.json", { empty: undefined, check: ({ at, models, old }: any) => {
    if (!Number.isFinite(at) || !Array.isArray(models) || !models.every((model) => [model?.id, model?.label, model?.provider].every(isText) && Array.isArray(model.efforts) && model.efforts.every(isText))) throw new Error("Not a list of models");
    return { at, models, old: old === true };
  } });
  let reading: Promise<OpencodeModelList> | undefined;
  async function read() {
    const list = { ...await server.models(), at: Date.now() };
    saved.keep(list); // unsaved, it holds until this app restarts
    return list;
  }
  return { kept: () => saved.value, read: () => reading ??= read().finally(() => { reading = undefined; }) };
}

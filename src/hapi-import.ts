/**
 * One-time move from hapi. Copies the title and pin of each session hapi started for a Claude Code or Codex
 * conversation onto that conversation in this app's own names and pins, so the sidebar shows it as hapi did. Run by
 * hand with hapi's hub running and this app stopped: the app keeps names and pins in memory and would write over the
 * copy. Usage: `HAPI_SETTINGS_FILE=… [HAPI_URL=…] node src/hapi-import.ts`, with this app's own environment for its
 * data folder and port.
 *
 * The title is hapi's name for the session, else its summary. The pin is hapi's global pin. Neither replaces a name or
 * pin already set in this app, so a second run changes nothing. When several hapi sessions name one conversation, the
 * most recently used one's title wins, and any pin pins it. A session hapi attached to a conversation started
 * elsewhere is skipped, because this app already listed that conversation with its own name and pin.
 *
 * Changes nothing in hapi, Claude Code or Codex. Reads only `cliApiToken` from hapi's settings file, sends it only to
 * hapi's sign-in and never prints it. Reads everything from hapi before writing anything, so a failure there writes nothing; it exits 1
 * with a phrase safe to show, and says so when a write failed after others were saved (running it again finishes the copy). Nothing in the app imports this file; a later commit deletes it.
 */
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { CONVERSATION_ID, httpOrigin, loadSettings, type Agent } from "./config.ts";
import { ConversationNames, ConversationPins } from "./store.ts";

export interface Imported { titles: number; pins: number; attached: number; unmatched: number }

/** Imports from the hapi hub at `hapiUrl` into `dataDir`, refusing while this app answers on `port`. Throws a phrase safe to show. */
export async function importFromHapi({ hapiUrl, settingsFile, dataDir, port }: { hapiUrl: string; settingsFile: string; dataDir: string; port: number }): Promise<Imported> {
  if (await answers(`http://127.0.0.1:${port}/api/version`))
    throw new Error("Stop the coding app first: it keeps names and pins in memory and would write over the copy.");
  const jwt = await signIn(hapiUrl, settingsFile);
  const get = async (path: string, what: string) => {
    const response = await call(hapiUrl + path, { headers: { Authorization: `Bearer ${jwt}` } });
    const body: any = response.ok ? await response.json().catch(() => null) : null;
    if (!body) throw new Error(`hapi did not give ${what}${response.ok ? "" : ` (HTTP ${response.status})`}.`);
    return body;
  };
  const listed = await get("/api/sessions?limit=500", "its sessions");
  if (!Array.isArray(listed.sessions)) throw new Error("hapi did not give its sessions.");
  const wanted = listed.sessions.filter((session: any) => typeof session?.id === "string" && session.id
    && (titleOf(session.metadata) || session.globalPinned === true));
  // Newest first, so the most recently used session's title is the one kept.
  wanted.sort((a: any, b: any) => lastUse(b) - lastUse(a));

  const found = { titles: new Map<string, string>(), pins: new Set<string>(), attached: 0, unmatched: 0 };
  for (const session of wanted) {
    const metadata = (await get(`/api/sessions/${encodeURIComponent(session.id)}`, "a session"))?.session?.metadata;
    if (attached(metadata)) { found.attached++; continue; }
    const conversation = conversationOf(metadata);
    if (!conversation) { found.unmatched++; continue; }
    const key = `${conversation.agent}:${conversation.id}`, title = titleOf(metadata);
    if (title && !found.titles.has(key)) found.titles.set(key, title);
    if (session.globalPinned === true) found.pins.add(key);
  }

  const names = new ConversationNames(dataDir), pins = new ConversationPins(dataDir);
  const imported: Imported = { titles: 0, pins: 0, attached: found.attached, unmatched: found.unmatched };
  try {
    for (const [key, title] of found.titles) {
      const [agent, id] = key.split(":") as [Agent, string];
      if (names.get(agent, id) === undefined) { names.set(agent, id, title); imported.titles++; }
    }
    for (const key of found.pins) {
      const [agent, id] = key.split(":") as [Agent, string];
      if (!pins.has(agent, id)) { pins.set(agent, id, true); imported.pins++; }
    }
  } catch (error) {
    if (imported.titles + imported.pins === 0) throw error;
    throw new PartlyWritten(`${imported.titles} titles and ${imported.pins} pins were copied before this; run the import again to finish: ${(error as Error).message}`);
  }
  return imported;
}

// Whether anything answers HTTP at `url`. Only a failed connection counts as no.
async function answers(url: string) {
  try { await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(5_000) }); return true; }
  catch { return false; }
}

async function call(url: string, init: RequestInit) {
  try { return await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(90_000) }); }
  catch { throw new Error("hapi did not answer."); }
}

// Signs in with hapi's cliApiToken, the only key read from its settings file.
async function signIn(hapiUrl: string, settingsFile: string): Promise<string> {
  let token: unknown;
  try { token = JSON.parse(readFileSync(settingsFile, "utf8"))?.cliApiToken; }
  catch { throw new Error("hapi's settings file cannot be read as JSON."); }
  if (typeof token !== "string" || !token.trim()) throw new Error("hapi's settings file has no cliApiToken.");
  const response = await call(hapiUrl + "/api/auth", { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ accessToken: token.trim() }) });
  const body: any = response.ok ? await response.json().catch(() => null) : null;
  if (typeof body?.token !== "string") throw new Error(`hapi refused the sign-in (HTTP ${response.status}).`);
  return body.token;
}

// The title the screen shows: hapi's name, else its summary, as a single line of at most 200 characters.
function titleOf(metadata: any): string {
  const pick = (value: unknown) => typeof value === "string" ? value.replace(/\p{Cc}+/gu, " ").trim().slice(0, 200).trim() : "";
  return pick(metadata?.name) || pick(metadata?.summary?.text);
}

// A write failed after others were saved.
class PartlyWritten extends Error {}

const lastUse = (session: any) => Number(session.lastUserMessageAt) || Number(session.createdAt) || 0;

// A session hapi attached to a conversation started outside it (hapi's cli/src/claude/existing.ts and cli/src/codex/shared/existing.ts).
const attached = (metadata: any) => metadata?.codexLiveAttachment === true || metadata?.claudeLiveAttachment === true
  || metadata?.nativeSessionConnectRequired === true;

// The Claude Code or Codex conversation a session hapi started runs, by its agent's own id field.
function conversationOf(metadata: any): { agent: Agent; id: string } | undefined {
  const agent = metadata?.flavor;
  const id = agent === "claude" ? metadata.claudeSessionId : agent === "codex" ? metadata.codexSessionId : undefined;
  return typeof id === "string" && CONVERSATION_ID.test(id.trim()) ? { agent, id: id.trim() } : undefined;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    if (!process.env.HAPI_SETTINGS_FILE) throw new Error("Set HAPI_SETTINGS_FILE to hapi's settings file.");
    const { dataDir, port } = loadSettings();
    const done = await importFromHapi({ hapiUrl: httpOrigin(process.env.HAPI_URL ?? "http://127.0.0.1:3006"),
      settingsFile: process.env.HAPI_SETTINGS_FILE, dataDir, port });
    console.log(`Copied ${done.titles} titles and ${done.pins} pins. Skipped ${done.attached} sessions attached to a conversation started elsewhere and ${done.unmatched} with no Claude Code or Codex conversation.`);
  } catch (error) {
    console.error(`The import stopped${error instanceof PartlyWritten ? "" : " and changed nothing"}: ${(error as Error).message}`);
    process.exitCode = 1;
  }
}

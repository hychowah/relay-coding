// Made-up sessions for the reading operations, with something planted in each text that may not leave. Every name, path,
// address and key is invented.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openLog, type Address } from "../packages/coding-mailbox/src/message-log.ts";
import { createCodingHistory, type Source } from "../src/coding-history.ts";
import type { Link } from "../src/relay.ts";
import { claudeAgents, gitTarget, said, setup, transcript } from "./fixture.ts";

export const minute = 60_000, hour = 60 * minute;
// One of each thing that may not leave. `dir` stands for the test's own folder, which is a path too.
export const KEY = ["sk", "-proj-", "Ab3dEf6hIj9kLmN0pQrStUvWxYz"].join("");
export const PLANTED = `see /home/robin/plans and ~/robin-plans/x at http://10.9.8.7:3000/robin or box.tail1a2b.ts.net with ${KEY} password=robinpw`;
export const TAKEN = /robin|10\.9\.8|3000|tail1a2b|sk-proj|Ab3dEf/;

/** Every file under a folder with its bytes, apart from databases' own side files. */
export const contents = (folder: string): Record<string, string> => Object.fromEntries(readdirSync(folder, { recursive: true, encoding: "utf8" }).sort().filter((name) => !/-(?:shm|wal)$/.test(name) && statSync(join(folder, name)).isFile()).map((name) => [name, readFileSync(join(folder, name), "base64")]));

/** What an operation refused with, as Relay gets it. */
export class Refused extends Error {}
/** An answer's `data`, after what holds for every one: with its links it stays within its size, and each link is a session or decision that the data names. */
function dataOf({ data, links }: { data: any; links?: Link[] }) {
  assert.ok(JSON.stringify({ data, links }).length <= 12_000, `${JSON.stringify({ data, links }).length} characters`);
  const named = new Set([...JSON.stringify(data).matchAll(/"(?:sessionId|decisionId|sender|waitsFor)":"([\w:-]+)"/g)].map(([, id]) => id));
  assert.deepEqual(new Set(links?.map(({ id }) => id)), named);
  assert.ok(links === undefined || (links.length === named.size && links.length > 0), "each once, and no empty list");
  return data;
}
type Call = (operation: string, args?: Record<string, unknown>) => Promise<any>;
/** A made-up decision is about its sessions, unless it says otherwise. */
const aboutEach = (graph: any) => graph.forYou ? { ...graph, forYou: { ...graph.forYou, decisions: graph.forYou.decisions.map((decision: any) => ({ about: decision.sessions?.map(({ key }: any) => key) ?? [decision.session], ...decision })) } } : graph;
/** The operations over made-up facts, for what the app itself cannot be brought to. A conversation is given as `{session, blocks, before?}`,
    with what it waits for among the session's fields. */
export function over({ graph, beside, hidden = () => [], conversation = async () => undefined, history = async () => undefined, signal = new AbortController().signal, ...more }: Partial<Pick<Source, "history">> & { signal?: AbortSignal; graph: () => Promise<any>; beside?: object; hidden?: () => string[]; conversation?: (of: { agent: string; id: string }) => Promise<any> } & Partial<Omit<Source, "conversation" | "hidden" | "sessions">>): Call {
  const reading = createCodingHistory({ sessions: async () => ({ graph: aboutEach(await graph()), beside: { rest: [], of: new Map(), ...beside } }), hidden: () => new Set(hidden()), history, startGone: async () => false, git: async () => ({ inMain: "unknown", why: "Not asked." }), ...more,
    async conversation(of) {
      const found = await conversation(of);
      if (!found) return;
      const { status, asking, asked, held, replyRevision = 0, title = "", sent, sender, named, folder = "", ...waits } = found.session;
      return { listed: { ...found.listed, id: of.id, title, sent, sender, named, folder, startedAt: 0, lastWriteAt: 0, lastEntryAt: 0, lastReply: "", replyRevision, activity: { status, asking, asked, held, running: false } }, before: found.before ?? null, page: { blocks: found.blocks, waits } };
    } });
  return async (operation, args = {}) => {
    const answer = await reading.call(operation, args, signal);
    if ("refused" in answer) throw new Refused(answer.refused);
    return dataOf(answer);
  };
}

/** The app with its stand-ins, a visible and another workspace and a mailbox, and its operations as Relay's server calls them. */
export async function world(t: TestContext) {
  const app = await setup(t, (dir) => {
    const other = join(dir, "secretplan");
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    execFileSync("git", ["-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "Start"]);
    return [gitTarget(dir), { id: "other", name: "Secretplan", description: "Another.", directory: other, agents: ["claude", "codex"], permissionMode: "default" }];
  }), { dir, request, post } = app;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // past an earlier test's read of Claude Code's list
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  const call: Call = async (operation, args = {}) => {
    const event = await app.call(operation, args);
    if (event.type === "error") throw new Refused(event.message);
    return dataOf(event.result);
  };
  /** Text lines as one session's transcript: `u` the user's, `a` the agent's, one second apart and ending `age` ago. */
  const claude = (folder: string, lines: ["u" | "a", string][], age = minute, id: string = randomUUID()) => {
    const at = (index: number) => new Date(Date.now() - age - (lines.length - index) * 1000).toISOString();
    const file = transcript(dir, "claude", id, lines.map(([who, text], index) => ({ ...said(`${id}-${index}`, 0, who === "u" ? "user" : "assistant", who === "u" ? text : [{ type: "text", text }]), cwd: folder, timestamp: at(index) })), Date.now() - age);
    return { id, file, side: `claude:${id}` as Address };
  };
  return { ...app, db, call, claude, repo: join(dir, "repo"), linked: join(dir, "repo-fix-x"), other: join(dir, "secretplan"),
    lead: (project: string, side: string) => db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(project, side),
    hide: async (project: string, hidden = true) => assert.equal((await post("/api/graph/hidden", { project, hidden })).status, 200),
    overview: async (page?: string) => call("sessions.overview", page === undefined ? {} : { page }),
    messages: async (sessionId: string, before?: string) => call("sessions.messages", { sessionId, ...(before === undefined ? {} : { before }) }) };
}
export const refused = (answer: Promise<unknown>, says: RegExp) => assert.rejects(answer, (error) => error instanceof Refused && says.test(error.message));

/** Everything the operations say now, for the sessions named: each page of the overview and each of its decisions, then the sessions and some searches. */
export async function everything(w: Awaited<ReturnType<typeof world>>, sides: string[]) {
  const said: string[] = [], saying = (answer: Promise<unknown>) => answer.then((answer) => JSON.stringify(answer), (error) => { assert.ok(error instanceof Refused); return error.message; }).then((text) => { said.push(text); });
  const pages: any[] = [];
  do pages.push(await w.overview(pages.at(-1)?.next)); while (pages.at(-1).next);
  for (const page of pages) said.push(JSON.stringify(page));
  for (const { decisionId } of pages.flatMap(({ decisions }) => decisions)) await saying(w.call("sessions.decision", { decisionId }));
  // What a search finds for the words that the tests put into what must stay out.
  for (const query of ["Secretplan", "done", "words", "Go"]) await saying(w.call("sessions.search", { query }));
  for (const side of sides) await saying(w.messages(side));
  return said;
}

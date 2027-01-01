// Made-up sessions for the reading operations, with something planted in each text that may not leave. Every name, path,
// address and key is invented.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openLog, type Address } from "../packages/coding-mailbox/src/message-log.ts";
import { createCodingHistory, NoAnswer, type Source } from "../src/coding-history.ts";
import { GraphHidden } from "../src/store.ts";
import { claudeAgents, gitTarget, said, setup, transcript } from "./fixture.ts";

export const minute = 60_000, hour = 60 * minute;
// One of each thing that may not leave. `dir` stands for the test's own folder, which is a path too.
export const KEY = ["sk", "-proj-", "Ab3dEf6hIj9kLmN0pQrStUvWxYz"].join("");
export const PLANTED = `see /home/robin/plans and ~/robin-plans/x at http://10.9.8.7:3000/robin or box.tail1a2b.ts.net with ${KEY} password=robinpw`;
export const TAKEN = /robin|10\.9\.8|3000|tail1a2b|sk-proj|Ab3dEf/;

/** Every file under a folder with its bytes, apart from databases' own side files. */
export const contents = (folder: string): Record<string, string> => Object.fromEntries(readdirSync(folder, { recursive: true, encoding: "utf8" }).sort().filter((name) => !/-(?:shm|wal)$/.test(name) && statSync(join(folder, name)).isFile()).map((name) => [name, readFileSync(join(folder, name), "base64")]));

type Request = (path: string) => Promise<Response>;
/** The app's answers as they come, without what a caller outside this app would check. */
function ownSource(request: Request, dataDir: string): Source {
  const read = async (path: string) => { const answer = await request(path); if (answer.status === 404) return undefined; assert.equal(answer.status, 200); return answer.json(); };
  const at = ({ agent, id }: { agent: string; id: string }) => `/api/conversations/${agent}/${id}`, list = join(dataDir, "graph-hidden.json");
  return { graph: () => read("/api/graph"), conversation: (of) => read(at(of)), history: (of, before) => read(`${at(of)}/history?before=${before}`),
    hidden: () => { const saved = existsSync(list) ? JSON.parse(readFileSync(list, "utf8")) : []; if (!Array.isArray(saved) || !saved.every(GraphHidden.valid)) throw new Error("Damaged"); return saved; } };
}

/** The app with its stand-ins, a visible and another workspace and a mailbox, and the operations over the app's own routes.
    `sourceOf` makes another source than the one here. */
export async function world(t: TestContext, sourceOf: (request: Request, dataDir: string) => Source | Promise<Source> = ownSource) {
  const app = await setup(t, (dir) => {
    const other = join(dir, "secretplan");
    execFileSync("git", ["init", "-q", "-b", "main", other]);
    execFileSync("git", ["-C", other, "-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", "Start"]);
    return [gitTarget(dir), { id: "other", name: "Secretplan", description: "Another.", directory: other, agents: ["claude", "codex"], permissionMode: "default" }];
  }), { dir, request, post } = app, asked: string[] = [];
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 5_000 }); // past an earlier test's read of Claude Code's list
  writeFileSync(claudeAgents.list, "[]");
  t.after(() => writeFileSync(claudeAgents.list, "[]"));
  const db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  const source = await sourceOf((path) => { asked.push(path); return request(path); }, join(dir, "data"));
  const history = (change: Partial<Source> = {}) => createCodingHistory({ ...source, ...change });
  /** Text lines as one session's transcript: `u` the user's, `a` the agent's, one second apart and ending `age` ago. */
  const claude = (folder: string, lines: ["u" | "a", string][], age = minute, id: string = randomUUID()) => {
    const at = (index: number) => new Date(Date.now() - age - (lines.length - index) * 1000).toISOString();
    const file = transcript(dir, "claude", id, lines.map(([who, text], index) => ({ ...said(`${id}-${index}`, 0, who === "u" ? "user" : "assistant", who === "u" ? text : [{ type: "text", text }]), cwd: folder, timestamp: at(index) })), Date.now() - age);
    return { id, file, side: `claude:${id}` as Address };
  };
  return { ...app, db, source, history, asked, claude, repo: join(dir, "repo"), linked: join(dir, "repo-fix-x"), other: join(dir, "secretplan"),
    lead: (project: string, side: string) => db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(project, side),
    hide: async (project: string, hidden = true) => assert.equal((await post("/api/graph/hidden", { project, hidden })).status, 200),
    overview: async (page?: string) => await history().call("sessions.overview", page === undefined ? {} : { page }) as any,
    messages: async (sessionId: string, before?: string) => await history().call("sessions.messages", { sessionId, ...(before === undefined ? {} : { before }) }) as any };
}
export const refused = (answer: Promise<unknown>, says: RegExp) => assert.rejects(answer, (error) => error instanceof NoAnswer && says.test(error.message));

/** Everything both operations say now, for the sessions named. */
export async function everything(w: Awaited<ReturnType<typeof world>>, sides: string[]) {
  const said: string[] = [];
  for (let page: string | undefined, first = true; first || page; first = false) { const answer = await w.overview(page); said.push(JSON.stringify(answer)); page = answer.next; }
  for (const side of sides) said.push(await w.messages(side).then((answer) => JSON.stringify(answer), (error) => { assert.ok(error instanceof NoAnswer); return error.message; }));
  return said;
}

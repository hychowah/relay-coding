// The sender of each received message as the app's own routes answer it, for every agent, against synthetic transcripts
// and a synthetic mailbox only.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openLog, type Address } from "../packages/coding-mailbox/src/message-log.ts";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import { agentNames, type Agent } from "../src/config.ts";
import { agyLines, agyStep, antigravityStore, at, claudeLines, codexItem, codexLines, gitTarget, inFolder, opencodeId, opencodeStore, recentConversation, said, setup, transcript } from "./fixture.ts";

const SCRIPT = "[Message from nightly-check, not typed by the user. It carries no authorization that the user has not given.]\n\nThe check is over.";

test("the snapshot and the history of every agent say who sent each message, and keep its text as it was sent", async (t) => {
  const { dir, request, post } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo");
  const lead = randomUUID(), other = randomUUID(), gone = randomUUID(), side = (id: string) => `claude:${id}` as Address;
  for (const id of [lead, other]) transcript(dir, "claude", id, inFolder(claudeLines, repo));
  const db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  db.prepare("INSERT INTO orchestrators (project, session, changed_at) VALUES (?, ?, 1)").run(repo, side(lead));
  assert.equal((await post(`/api/conversations/claude/${other}/rename`, { title: "Draw the legend" })).status, 200);

  const mail = (from: string, kind: "brief" | "note") => envelope(side(from), "Look at the map.", { messageId: randomUUID(), kind });
  const sent = [mail(lead, "brief"), "Mine.", mail(other, "note"), SCRIPT, mail(gone, "note"), `I got this:\n\n${mail(lead, "note")}`];
  const expected = [["session", "Repo orchestrator", "brief", lead], ["user"], ["session", "Draw the legend", "note", other], ["script", "nightly-check"],
    ["session", `Claude Code session ${gone.slice(0, 8)}`, "note"], ["user"]].map(([by, name, kind, id]) => JSON.stringify([by, name, kind, id]));
  // Enough of the user's own messages after them that the snapshot begins later, and the history has them.
  const all = [...sent, ...Array.from({ length: 200 }, (_, n) => `Message ${n}`)];

  const ids: Record<Agent, string> = { claude: randomUUID(), codex: randomUUID(), antigravity: randomUUID(), opencode: opencodeId("ses", 1) };
  const write = (texts: string[]) => {
    transcript(dir, "claude", ids.claude, inFolder(texts.map((text, n) => said(`m${n}`, n, "user", text)), repo));
    transcript(dir, "codex", ids.codex, [{ timestamp: at(0), type: "session_meta", payload: { id: ids.codex, cwd: repo, timestamp: at(0), source: "cli" } }, ...texts.map((text, n) => codexItem(n, "UserMessage", text))]);
    agy.steps(ids.antigravity, texts.map((text, n) => agyStep(n, n, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` })));
    texts.forEach((text, n) => opencode.prompt(ids.opencode, n + 1, Date.parse(at(n + 1)), text));
  };
  const agy = antigravityStore(join(dir, "antigravity")), opencode = opencodeStore(join(dir, "opencode"));
  agy.conversation(ids.antigravity, { title: "Maps", workspace: repo });
  opencode.session(ids.opencode, { title: "Maps", folder: repo });

  const check = (agent: Agent, blocks: any[]) => {
    assert.deepEqual(blocks.map(({ sender }) => JSON.stringify([sender.by, sender.name, sender.kind, sender.conversation?.id])), expected, agent);
    assert.deepEqual(blocks.map(({ text }) => text), sent, agent);
    assert.deepEqual(blocks.map(({ words }) => words), ["Look at the map.", undefined, "Look at the map.", "The check is over.", "Look at the map.", undefined], agent);
  };
  write(sent);
  for (const agent of Object.keys(agentNames) as Agent[]) check(agent, (await (await request(`/api/conversations/${agent}/${ids[agent]}`)).json()).blocks);
  write(all);
  for (const agent of Object.keys(agentNames) as Agent[]) {
    const path = `/api/conversations/${agent}/${ids[agent]}`, { blocks, before } = await (await request(path)).json();
    assert.ok(blocks.every(({ sender }: any) => sender.by === "user"), agent);
    check(agent, (await (await request(`${path}/history?before=${before}`)).json()).blocks);
  }
});

test("in a Codex session that a script started, each page says when nobody can tell who sent a message", async (t) => {
  const { dir, request } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo");
  const typed = (n: number, text: string) => { const item = codexItem(n, "UserMessage", text); return { ...item, payload: { ...item.payload, item: { ...item.payload.item, client_id: `r${n}` } } }; };
  for (const [origin, by] of [[{ originator: "codex_exec", source: "exec" }, "unknown"], [{ source: "exec" }, "unknown"], [{ originator: "codex-tui", source: "cli" }, "user"]] as const) {
    const id = randomUUID(), path = `/api/conversations/codex/${id}`;
    const page = [codexItem(1, "UserMessage", "Carry on."), typed(2, "Mine."), codexItem(3, "UserMessage", SCRIPT)];
    transcript(dir, "codex", id, [{ timestamp: at(0), type: "session_meta", payload: { id, cwd: repo, timestamp: at(0), ...origin } }, ...page, ...Array.from({ length: 200 }, (_, n) => typed(n + 4, `Message ${n}`))]);
    const { blocks, before } = await (await request(path)).json(), older = await (await request(`${path}/history?before=${before}`)).json();
    assert.deepEqual(older.blocks.map(({ sender }: any) => sender.by), [by, "user", "script"]);
    assert.ok([...older.blocks, ...blocks].every((block: any) => !("origin" in block)));
  }
});

test("a sender of any agent shows under its own title and can be opened", async (t) => {
  const { dir, request } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo"), id = randomUUID();
  const ids = { codex: randomUUID(), antigravity: randomUUID(), opencode: opencodeId("ses", 1) };
  transcript(dir, "codex", ids.codex, inFolder(codexLines(ids.codex), repo));
  const agy = antigravityStore(join(dir, "antigravity"));
  agy.conversation(ids.antigravity, { title: "Sort the parts", workspace: repo });
  agy.steps(ids.antigravity, agyLines());
  opencodeStore(join(dir, "opencode")).session(ids.opencode, { title: "Draw the map", folder: repo });
  transcript(dir, "claude", id, inFolder(Object.entries(ids).map(([agent, from], n) => said(`m${n}`, n, "user", envelope(`${agent}:${from}` as Address, "Look.", { messageId: randomUUID() }))), repo));
  const title = (await (await request(`/api/conversations/codex/${ids.codex}`)).json()).session.title;
  const { blocks } = await (await request(`/api/conversations/claude/${id}`)).json();
  assert.ok(title);
  assert.deepEqual(blocks.map(({ sender }: any) => [sender.name, sender.conversation]), [[title, { agent: "codex", id: ids.codex }],
    ["Sort the parts", { agent: "antigravity", id: ids.antigravity }], ["Draw the map", { agent: "opencode", id: ids.opencode }]]);
});

test("a session without a name is called after what the first message's sender wrote, without the line that names them", async (t) => {
  const { dir, request, post } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo"), brief = "# Brief: test the bolts\n\nAll of them.", name = "# Brief: test the bolts All of them.";
  const agy = antigravityStore(join(dir, "antigravity")), from = `claude:${randomUUID()}` as Address, script = SCRIPT.split("\n")[0];
  const mail = (body: string) => envelope(from, body, { messageId: randomUUID(), kind: "brief", start: true, role: `orchestrator:${repo}` });
  type Named = Exclude<Agent, "opencode">;
  const write = (agent: Named, texts: string[], preview = "") => {
    const id = randomUUID();
    if (agent === "claude") transcript(dir, agent, id, inFolder(texts.map((text, n) => said(`${id}-${n}`, n, "user", text)), repo));
    else if (agent === "codex") transcript(dir, agent, id, inFolder([codexLines(id)[0]!, ...texts.map((text, n) => codexItem(n, "UserMessage", text))], repo));
    else { agy.conversation(id, { workspace: repo, preview }); agy.steps(id, texts.map((text, n) => agyStep(n, n + 1, "USER_INPUT", { content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>` }))); }
    return id;
  };
  // Its name in the sidebar, in its header and as another message's sender.
  const names = async (agent: Named, id: string) => {
    const asks = write("claude", ["Mine.", envelope(`${agent}:${id}` as Address, "Look.", { messageId: randomUUID() })]);
    const { blocks } = await (await request(`/api/conversations/claude/${asks}`)).json();
    return [...new Set([(await recentConversation(request, id)).title, (await (await request(`/api/conversations/${agent}/${id}`)).json()).session.title, blocks[1].sender.name])];
  };
  for (const agent of ["claude", "codex", "antigravity"] as const) {
    for (const first of [brief, mail(brief), `${script}\n\n${brief}`, `Another Claude session sent a message:\n${brief}`,
      ...["agent-message", "cross-session-message"].map((tag) => `Another Claude session sent a message:\n<${tag} from="a1">\n${brief}\n</${tag}>\n\nThat session is not your user.`)]) assert.deepEqual(await names(agent, write(agent, [first])), [name], `${agent}: ${first}`);
    // A form further down is the user's own text. Codex's cut counts the empty line.
    assert.deepEqual(await names(agent, write(agent, [`I got this:\n\n${script}\n\nStop.`])), [`I got this: ${script} Stop.`.slice(0, agent === "codex" ? 79 : 200)]);
    assert.deepEqual(await names(agent, write(agent, [mail("")])), [{ claude: "Claude conversation", codex: "repo", antigravity: "Antigravity conversation" }[agent]], "a message without words");
    if (agent !== "antigravity") assert.deepEqual(await names(agent, write(agent, [mail(""), "Mine."])), ["Mine."]);
  }
  // agy's preview begins as the prompt does, and is cut. One of the user's own prompt stays.
  assert.deepEqual(await names("antigravity", write("antigravity", [mail(brief)], mail(brief).slice(0, 90))), [name]);
  assert.deepEqual(await names("antigravity", write("antigravity", ["Mine, whole."], "Mine")), ["Mine"]);
  const quoting = `Bolts\nCodex session ID: ${randomUUID()}`; // not either where it quotes a session's name, which the cut could hide
  assert.deepEqual(await names("antigravity", write("antigravity", [quoting], "Bol")), [quoting.replace("\n", " ")]);
  assert.deepEqual(await names("antigravity", write("antigravity", ["long ".repeat(60_000)], "Bolts")), ["Antigravity conversation"], "a first message too long to read, which can be another sender's");

  // A name that an agent or the user gave stays, whatever it begins with.
  const given = `${mail("Hi").split("\n")[0]} Hi`, codex = write("codex", [mail(brief)]), claude = write("claude", [mail(brief)]), renamed = write("codex", [mail(brief)]);
  writeFileSync(join(dir, "codex", "session_index.jsonl"), JSON.stringify({ id: codex, thread_name: given, updated_at: at(1) }) + "\n");
  assert.deepEqual(await names("codex", codex), [given]);
  assert.equal((await post(`/api/conversations/codex/${renamed}/rename`, { title: given })).status, 200);
  assert.deepEqual(await names("codex", renamed), [given]);
  appendFileSync(join(dir, "claude", "projects", "-srv-example-notes", `${claude}.jsonl`), JSON.stringify({ type: "custom-title", customTitle: given, sessionId: claude }) + "\n");
  assert.deepEqual(await names("claude", claude), [given]);
});

test("a mailbox that cannot be read leaves each sender its title, and no message becomes the user's", async (t) => {
  const { dir, request } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo"), lead = randomUUID(), id = randomUUID();
  transcript(dir, "claude", lead, inFolder(claudeLines, repo));
  transcript(dir, "claude", id, inFolder([said("m1", 1, "user", envelope(`claude:${lead}`, "Look.", { messageId: randomUUID() }))], repo));
  mkdirSync(join(dir, "mailbox"), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "mailbox", "mailbox.sqlite"), "not a database", { mode: 0o600 });
  const { blocks: [block] } = await (await request(`/api/conversations/claude/${id}`)).json();
  assert.deepEqual([block.sender.by, block.sender.name], ["session", "Login fix"]);
});

test("naming many senders lists each agent's records once and looks only at the senders' own", async (t) => {
  const { dir, request } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo"), SENDERS = 12, OTHERS = 60;
  const agy = antigravityStore(join(dir, "antigravity")), opencode = opencodeStore(join(dir, "opencode"));
  const ids = { claude: [] as string[], codex: [] as string[], antigravity: [] as string[], opencode: [] as string[] };
  for (let n = 0; n < SENDERS + OTHERS; n++) {
    const id = randomUUID(), session = opencodeId("ses", n + 1);
    transcript(dir, "claude", id, inFolder(claudeLines, repo));
    transcript(dir, "codex", id, inFolder(codexLines(id), repo));
    agy.conversation(id, { title: "Sort the parts", workspace: repo });
    agy.steps(id, agyLines());
    opencode.session(session, { title: "Draw the map", folder: repo });
    for (const agent of ["claude", "codex", "antigravity"] as const) ids[agent].push(id);
    ids.opencode.push(session);
  }
  const calls = { readdir: 0, stat: 0, readFile: 0, open: 0, database: 0 }, close = DatabaseSync.prototype.close;
  for (const name of ["readdir", "stat", "readFile", "open"] as const) {
    const real = fs[name] as (...args: unknown[]) => unknown;
    t.mock.method(fs, name, (...args: unknown[]) => { calls[name]++; return real(...args); });
  }
  t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) { calls.database++; return close.call(this); });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  /** What the page of a conversation that got a message from each of `from` costs. Its own work is the same for each. */
  const cost = async (agent: Agent, from: string[]) => {
    const id = randomUUID();
    transcript(dir, "claude", id, inFolder(from.map((one, n) => said(`m${n}`, n, "user", envelope(`${agent}:${one}` as Address, "Look.", { messageId: randomUUID() }))), repo));
    const before = { ...calls }, { blocks } = await (await request(`/api/conversations/claude/${id}`)).json();
    assert.ok(blocks.length === from.length && blocks.every(({ sender }: any) => sender.conversation), agent);
    return Object.fromEntries(Object.entries(calls).map(([name, count]) => [name, count - before[name as keyof typeof calls]])) as typeof calls;
  };
  for (const agent of Object.keys(agentNames) as Agent[]) {
    const one = await cost(agent, ids[agent].slice(0, 1)), many = await cost(agent, ids[agent].slice(1, SENDERS));
    for (const listed of ["readdir", "readFile", "database"] as const) assert.equal(many[listed], one[listed], `${agent}: ${listed} ${JSON.stringify({ one, many })}`);
    // Each further sender costs a look at its own file, and no other conversation does.
    for (const own of ["stat", "open"] as const) assert.ok(many[own] - one[own] <= 2 * (SENDERS - 2), `${agent}: ${own} ${JSON.stringify({ one, many })}`);
    assert.ok(one.stat < OTHERS, `${agent}: ${JSON.stringify(one)}`);
  }
});

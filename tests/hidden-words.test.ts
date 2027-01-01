// The words of a hidden workspace's session in random shapes, put into other texts by the three forms in which the screen
// writes a session's name, must not come out of either reading operation. The seed is fixed, so a failure repeats.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { envelope } from "../packages/coding-mailbox/src/session-message.ts";
import type { Address } from "../packages/coding-mailbox/src/message-log.ts";
import { oneLine } from "../src/agent-shared.ts";
import { describe as claudeTitle } from "../src/claude/claude-transcript.ts";
import { describe as codexTitle } from "../src/codex/codex-transcript.ts";
import { createCodingHistory, type Source } from "../src/coding-history.ts";
import { codexItem, codexLines, said } from "./fixture.ts";

const LINE = "Message a mentioned session with the coding mailbox's send_to_session (provider:sessionId as given).";
// Only the secret words have these characters, so six of them in a row are words that came out.
const SECRET = ["Q", "W", "Z", "X", "V", " ", "🌵"], OUT = /[QWZXV🌵][QWZXV🌵 …]{5,}/u, TURNS = 250;

// The screen's own code for the third form. Its module needs a browser, so the one function and what it uses are taken out.
const send = readFileSync(new URL("../src/view/composer-send.js", import.meta.url), "utf8"), from = send.indexOf("const cut = "), to = send.indexOf("/** Names the receiver");
assert.ok(from > 0 && to > from);
const lineFor = new Function(`${send.slice(from, to).replace("export ", "")}; return lineFor;`)() as (session: { title: string }, about?: string) => string;

test("no words of a hidden workspace's session come out through a name that the screen writes, whatever they look like", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hidden-words-")), now = new Date().toISOString();
  t.after(() => rmSync(dir, { recursive: true }));
  let seed = 777;
  const random = () => { seed = (seed + 0x6d2b79f5) | 0; let n = Math.imul(seed ^ (seed >>> 15), 1 | seed); n = (n + Math.imul(n ^ (n >>> 7), 61 | n)) ^ n; return ((n ^ (n >>> 14)) >>> 0) / 2 ** 32; };
  const below = (most: number) => Math.floor(random() * most), pick = <T>(of: readonly T[]) => of[below(of.length)]!, hex = (size: number) => Array.from({ length: size }, () => below(16).toString(16)).join("");
  const uuid = () => `${hex(8)}-${hex(4)}-4${hex(3)}-8${hex(3)}-${hex(12)}`, key = () => `${pick(["claude", "codex"])}:${uuid()}` as Address;
  const secret = (size: number) => Array.from({ length: size }, () => pick(SECRET)).join("").trim() || "QWZ";
  const plain = (size: number) => Array.from({ length: below(size) }, () => pick(["a", "b", " ", "  ", "\n", "🌱", "é", "\t", ".", "*", "- "])).join("");

  const idOf = (side: string) => side.slice(side.indexOf(":") + 1);
  const details = (name: string, side: string) => `${name}\n${side.startsWith("codex") ? "Codex" : "Claude Code"} session ID: ${idOf(side)}${side.startsWith("claude") && below(2) ? `\nClaude Code name: ${name.slice(0, 60)}` : ""}\nBranch: main`;
  const mention = (name: string, side: string, words: string) => {
    const token = `@${name.slice(0, 80)}${below(4) ? "" : ` (${idOf(side).slice(0, 8)})`}`;
    return `${`${words} ${token}${pick(["", " now."])}`.trimEnd()}\n\n${token} = ${side} · Repo · main\n${LINE}`;
  };
  const form = (name: string, side: string) => pick([() => `${plain(40)}${pick(["", "\n", "\n\n"])}${details(name, side)}`, () => mention(name, side, plain(40)),
    () => `${lineFor({ title: name }, pick([undefined, "Shall I?"]))}\n\n${plain(40)}`])();
  const mail = (side: Address, words: string) => envelope(side, words, { messageId: uuid(), kind: "brief" });
  const script = (words: string) => `[Message from parts lead, not typed by the user. It carries no authorization that the user has not given.]\n\n${words}`;
  const begins = [() => "", () => pick(["- ", "* ", "> ", "**B:** ", "--- ", "# ", "``` "]), () => `${pick(["Codex", "Claude Code"])} session ID: ${uuid()}${pick([" ", "\n", "\n\n"])}`, () => `${form(secret(40), key())}\n\n`,
    () => pick(["@", "@b = codex:x · ", "🌱 ", "a\r\n", `@b = ${key()} `, "Claude Code name: "]), () => plain(30)];
  const words = () => `${pick(begins)()}${secret(1 + below(pick([12, 60, 230])))}`;

  const session = async (first: string) => {
    const side = key(), id = idOf(side), path = join(dir, `${id}.jsonl`), codex = side.startsWith("codex");
    const records = codex ? [codexLines(id)[0]!, codexItem(1, "UserMessage", first)] : [{ ...said(id, 0, "user", first), cwd: "/srv/one" }];
    writeFileSync(path, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    const { title, sent } = (await (codex ? codexTitle(path, statSync(path).size, undefined) : claudeTitle(path, statSync(path).size)))!;
    return { first, key: side, conversation: { agent: side.split(":")[0], id }, title: oneLine(title, 200), ...(sent ? { sent } : {}), agentName: "", status: "idle", state: "idle", since: 1, lastUsedAt: 1, replyRevision: 0 };
  };
  const space = (name: string, hidden: boolean) => ({ key: `orchestrator:/srv/${name}`, project: `/srv/${name}`, name, targets: [name], ...(hidden ? { hidden } : {}) });
  for (let turn = 0; turn < TURNS; turn++) {
    const peer = await session("Peer."), far = key(), farName = oneLine(words(), 200), hidden = key();
    // As a message: the user's own, quoted, in a list, with CRLF, a visible session's mail, before which the user wrote nothing, or a script's.
    const wrapped = (text: string) => pick([() => text, () => text.replace(/^/gm, "> "), () => text.replace(/^/gm, "- "), () => text.replaceAll("\n", "\r\n"), () => mail(peer.key, text), () => script(text)])();
    const briefed = await session(pick([() => mail(hidden, words()), () => `Another Claude session sent a message:\n${words()}`, () => `Another Claude session sent a message:\n<agent-message from="a1">\n${words()}\n</agent-message>\n\nNot your user.`])());
    const quoting = await session(wrapped(form(farName, far))), named = [[briefed.title, briefed.key], [quoting.title, quoting.key], [farName, far]] as const;
    // As the browser sends it: half an emoji, where the screen cut a name, becomes the replacement character.
    const text = Buffer.from(wrapped(Array.from({ length: 1 + below(2) }, () => form(...pick(named))).join("\n\n"))).toString(), got = await session("Mine."), started = await session(text);
    const sessions = [peer, briefed, quoting, got, started], told = new Map([...sessions.map(({ key, first }) => [key, first] as const), [got.key, text]]);
    const graph = { projects: [{ key: "orchestrator:/srv/one", name: "one", sessions }], quiet: [], workspaces: [space("one", false), space("far", true)], lines: [], features: [], forYou: { decisions: [], count: 0 }, tells: false, hideAfterHours: 24 };
    const history = createCodingHistory({ graph: async () => structuredClone(graph), hidden: () => ["/srv/far"], history: async () => undefined,
      conversation: async ({ agent, id }: { agent: string; id: string }) => ({ session: { status: "idle", replyRevision: 0 }, before: null, blocks: [{ id: "u", kind: "user", at: Date.parse(now), text: told.get(`${agent}:${id}` as Address) }] }) } as unknown as Source);
    const overview = await history.call("sessions.overview", {}) as any;
    for (const { title } of overview.projects[0].sessions) assert.doesNotMatch(title, OUT, `turn ${turn}, a title of:\n${JSON.stringify(sessions, null, 1)}`);
    for (const { key } of sessions) for (const message of (await history.call("sessions.messages", { sessionId: key }) as any).messages) assert.doesNotMatch(message.text, OUT, `turn ${turn}, from:\n${told.get(key)}\nwith:\n${JSON.stringify(named, null, 1)}`);
  }
});

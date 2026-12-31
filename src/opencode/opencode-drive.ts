// What this app does in an OpenCode conversation: starts one, sends to it, stops its turn and answers what it asks, and
// what runs and waits in it now. It speaks through the app's own server (opencode-server.ts) and proves by OpenCode's
// database (opencode-transcript.ts) that a message arrived. It knows no port, process or route, and nothing of the screen.
//
// Read from OpenCode's source at 1.18.32, and tested against a stand-in made from it. What one run of the real one showed
// (2026-12-31), and what it did not, is in docs/development.md:
// - The server takes a message before it stores it. A failure before that comes only as an event, and the same id sent
//   twice stores the text twice and runs the turn twice. So nothing is ever sent again but by the user's own press.
// - A session's message ids must grow with time: OpenCode compares them to tell what is new.
// - What runs and waits is only in the server's memory. A subagent's requests carry the subagent's own session.
import { randomBytes, randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { cardOf, CHANGES_UNSHOWN, REQUEST_SHOWN, type Asks, type Request } from "../blocks.ts";
import { needFolder, phraseOf, type StartOutcome } from "../config.ts";
import { fromPatch } from "../diff.ts";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed } from "../json-rpc.ts";
import type { OpencodeSend, OpencodeSends } from "../store.ts";
import { ASK_FIRST_METADATA, askFirstRules, modeOf, MODES, type OpencodeMode } from "./opencode-modes.ts";
import type { Approval, OpencodeApi, OpencodeServer, Question, Rule } from "./opencode-server.ts";
import * as opencode from "./opencode-transcript.ts";

/** What this app's server holds for a conversation, its subagents included. `preparing`: a message is on its way.
    `requests`: what waits for the user, by the id of the step it is about, or by its own id when no step shows it or another
    request already has that step. */
export interface OpencodeLive { running: boolean; preparing: boolean; requests: Map<string, Request> }

/** Drives conversations. Trusts its input, which server.ts checked. Everything but `live` and `onChange` is the user's own action. */
export interface OpencodeDrive {
  /** A new session in `folder`, in `mode`, with the user's first message. Refused: nothing is left behind. Unknown: a
      session may exist, or the text may have arrived. */
  start(folder: string, text: string, mode: OpencodeMode): Promise<StartOutcome>;
  /** Resolves once OpenCode stored the message. The session's folder, agent and mode are OpenCode's own. RpcUnavailable and
      RpcRefused: nothing arrived, keep the draft. RpcUnconfirmed: it may have. The same `requestId` again only looks,
      unless it is certain that nothing arrived. Another message waits until that is known, or until minutes have passed
      and nothing runs in the session. `free` throws while another program works in it; it is asked before a server is started for
      the message, and again right before OpenCode gets it. */
  send(id: string, message: { text: string; requestId: string }, free: () => void): Promise<void>;
  /** Whether the message is this app's, given the newest one in the session: its turn runs in this app's server, as `live` says, or not at all. */
  sent(id: string, message: string): boolean;
  /** Ends the turn, its subagents' included. `idle`: nothing of this app's ran in it. */
  stop(id: string): Promise<"stopped" | "idle">;
  /** The user's Approve, for this once, or Deny. Deny on a question declines it. `gone`: it no longer waits. `unreadable`:
      the card could not show the whole request, so it is not approved. */
  answer(id: string, requestId: string, decision: "approve" | "deny"): Promise<"done" | "gone" | { unreadable: string }>;
  /** The user's reply to the question the card shows, or decline for all of them. The replies go out together, after the last one. */
  reply(id: string, requestId: string, reply: { text: string } | { decline: true }): Promise<"done" | "gone" | { refused: string }>;
  /** Undefined when this app's server holds nothing for it, as for a session that was only opened. */
  live(id: string): OpencodeLive | undefined;
  /** This app just started, and the server from before has not said yet what runs: `live` does not know either. It ends once
      the server has answered for each of its folders, or is gone, or has not answered for a while. */
  finding(): boolean;
  onChange(id: string, listener: () => void): () => void;
}

// `late`: how long a message can still be stored after an error, which may be the turn's before it. `lost`: after this an
// open message no longer holds back the next one.
const WAITS = { confirm: 30_000, late: 2_000, lost: 5 * 60_000, look: 100, again: 1_000 }; // ms
const SENDING = "A message is already on its way in this conversation";
const BUSY = "OpenCode is still working in this conversation. Wait for it, or stop it, before sending another message";
const HELD = "OpenCode is waiting for an answer in this conversation. Answer it before sending another message";
const UNRESOLVED = "It is not known yet whether the last message arrived. Look at the conversation before sending another";
const NO_BUILD = "Ask first needs OpenCode's build agent, and the OpenCode settings for this folder turn it off. Nothing was sent";
const gone = (model: string) => `OpenCode does not offer ${model} here now. Send one message with another model in OpenCode's terminal first. Nothing was sent`;
const NOT_YET = "OpenCode has not said yet what it asks for. If this stays, deny it.";
const REPLACES = "It would replace a file that already exists, and what that file holds cannot be shown here.";
const INNER_CALL = "It asks to use a tool from inside a script, and what it gives that tool cannot be shown here.";
const A_QUESTION = "This is a question. Answer it, or decline it.";

/** By field: OpenCode may keep a rule's fields in another order. */
const sameRules = (kept: unknown[], rules: Rule[]) => kept.length === rules.length && rules.every((rule, index) => {
  const one = kept[index] as Partial<Rule> | null;
  return one?.permission === rule.permission && one.pattern === rule.pattern && one.action === rule.action;
});

type State = Awaited<ReturnType<OpencodeApi["state"]>>;
type Held = { folder: string; at: number } & ({ approval: Approval } | { question: Question });

// OpenCode's own form of a message id: 12 hex digits of the time and a counter, then 14 random characters.
let lastTime = 0, count = 0;
function messageId() {
  const time = Date.now();
  count = time === lastTime ? count + 1 : 1;
  lastTime = time;
  const digits = ((BigInt(time) * 0x1000n + BigInt(count)) & 0xffffffffffffn).toString(16).padStart(12, "0");
  return `msg_${digits}${Array.from(randomBytes(14), (byte) => "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"[byte % 62]).join("")}`;
}

/** Call it in the same turn as `createOpencodeServer`, so that it hears of a server found again. `root` is OpenCode's data folder. */
export function createOpencodeDrive({ server, root, sends, waits: given = {} }: { server: OpencodeServer; root: string; sends: OpencodeSends; waits?: Partial<typeof WAITS> }): OpencodeDrive {
  const waits = { ...WAITS, ...given };
  const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const listeners = new Map<string, Set<() => void>>();
  const changed = (id: string) => { for (const listener of listeners.get(id) ?? []) listener(); };

  // What runs and waits, by folder, as the server last said.
  const states = new Map<string, State>(), reads = new Map<string, { going: Promise<boolean>; next?: Promise<boolean> }>();
  const firstSeen = new Map<string, number>(), answered = new Map<string, string[][]>(); // by request: when it came, and the answers to its first questions
  const parents = new Map<string, string | undefined>();

  /** The session on the screen that `session` belongs to: itself, or the one whose subagent it is. */
  function top(session: string): string {
    if (!parents.has(session)) {
      let found;
      try { found = opencode.stored(root, session); } catch { /* asked again at the next look */ }
      if (!found) return session;
      parents.set(session, found.parent);
    }
    const parent = parents.get(session);
    return parent ? top(parent) : session;
  }
  const sessionsOf = (state: State | undefined) => new Set([...state?.running ?? [], ...state?.approvals.map(({ session }) => session) ?? [], ...state?.questions.map(({ session }) => session) ?? []].map(top));

  function take(folder: string, state: State | undefined) {
    const about = new Set([...sessionsOf(states.get(folder)), ...sessionsOf(state)]);
    if (state) states.set(folder, state); else states.delete(folder);
    const waiting = new Set([...states.values()].flatMap(({ approvals, questions }) => [...approvals, ...questions].map(({ id }) => id)));
    for (const id of waiting) if (!firstSeen.has(id)) firstSeen.set(id, Date.now());
    for (const kept of [firstSeen, answered]) for (const id of kept.keys()) if (!waiting.has(id)) kept.delete(id);
    for (const id of about) changed(id);
  }
  let runs = 0; // how many servers were lost: an answer of one of them says nothing about the next
  /** Whether what runs there is known now: not when the server gave no answer, which is asked for again. */
  async function look(folder: string): Promise<boolean> {
    const run = runs;
    try {
      const state = await server.current()?.state(folder);
      if (run === runs) take(folder, state);
    } catch (error) {
      if (run !== runs) return true;
      if (error instanceof RpcUnconfirmed) { setTimeout(() => void refresh(folder), waits.again).unref(); return false; }
      take(folder, undefined);
    }
    return true;
  }
  /** Reads the folder's state, from now on: a read that began before does not count. */
  function refresh(folder: string): Promise<boolean> {
    const read = reads.get(folder);
    if (read) return read.next ??= read.going.then(() => refresh(folder));
    const going = look(folder).finally(() => reads.delete(folder));
    reads.set(folder, { going });
    return going;
  }
  server.onChange((change) => {
    if (change !== "lost") return void refresh(change.folder);
    runs++;
    for (const folder of [...states.keys()]) take(folder, undefined);
  });
  let finding = true;
  const found = server.found.then((folders) => Promise.all(folders.map(async (folder) => {
    for (const until = Date.now() + waits.confirm; !await refresh(folder) && Date.now() < until;) await pause(waits.again);
  }))).catch(() => {}).then(() => { finding = false; for (const id of listeners.keys()) changed(id); });

  // Sending.
  const sending = new Map<string, { requestId: string; done: Promise<unknown> }>();
  /** One message at a time in a conversation. A second press of the same one waits for the first. */
  function alone<T>(id: string, requestId: string, work: () => Promise<T>): Promise<T> {
    const going = sending.get(id);
    if (going) return going.requestId === requestId ? going.done as Promise<T> : Promise.reject(new RpcUnavailable(SENDING));
    const done = work().finally(() => { sending.delete(id); changed(id); });
    sending.set(id, { requestId, done });
    changed(id);
    return done;
  }
  /** Before the message goes out, a request without an answer means only that the message was not sent. */
  const before = <T>(asked: Promise<T>) => asked.catch((error) => { throw error instanceof RpcUnconfirmed ? new RpcUnavailable(error.message) : error; });
  const isThere = (id: string, { messageId }: { messageId: string }) => { try { return opencode.arrived(root, id, messageId); } catch { return undefined; } };
  function settle(id: string, record: OpencodeSend, state: "sent" | "nothing") {
    try { if (sends.get(id)?.state !== state) sends.set(id, { ...record, state }); } catch { /* Worked out again at the next press. */ }
    return state;
  }
  /** What became of a message sent earlier, by the database and by whether the server that got it still runs. */
  function fateOf(id: string, record: OpencodeSend, running: string): OpencodeSend["state"] {
    if (record.state === "sent") return "sent";
    const there = isThere(id, record);
    if (there) return settle(id, record, "sent");
    return there === false && record.server !== running ? settle(id, record, "nothing") : record.state;
  }

  /** The rules of Ask first as the user's settings are now. Without the build agent there are no rules of the user's to
      copy, and an empty list would drop what they deny. */
  async function askFirst(api: OpencodeApi, folder: string): Promise<Rule[]> {
    const { agents, tools } = await before(api.rules(folder)), build = agents.get(MODES["ask-first"].agent);
    if (!build) throw new RpcUnavailable(NO_BUILD);
    return askFirstRules(build, tools);
  }

  /** Sends `text` once and waits until OpenCode stored it. */
  async function write(api: OpencodeApi, { id, folder, agent, model, text, requestId }: { id: string; folder: string; agent: string; model?: opencode.Model; text: string; requestId: string }) {
    const last = sends.get(id), passed = [...last?.passed ?? [], ...last?.state === "open" ? [{ requestId: last.requestId, messageId: last.messageId }] : []];
    const arrived = last?.state === "sent" ? last.messageId : last?.arrived;
    const record: OpencodeSend = { requestId, messageId: messageId(), server: api.server, at: Date.now(), state: "open", ...(passed.length ? { passed } : {}), ...(arrived ? { arrived } : {}) };
    try { sends.set(id, record); } catch { throw new RpcUnavailable("This app could not save that it sends this message, so it did not send it"); }
    await confirm(id, record, () => api.prompt(folder, id, { messageId: record.messageId, agent, model, text }));
  }
  async function confirm(id: string, record: OpencodeSend, deliver?: () => Promise<void>) {
    let refused: { reason: string; at: number } | undefined, lost = false;
    const quiet = server.onChange((change) => {
      if (change === "lost") lost = true;
      else if (change.failed?.session === id) refused ??= { reason: change.failed.reason, at: Date.now() };
    });
    try {
      try { await deliver?.(); }
      catch (error) {
        if (error instanceof RpcUnconfirmed) { /* It may have arrived. */ }
        else { settle(id, record, "nothing"); throw error; }
      }
      for (const until = Date.now() + waits.confirm; ; await pause(waits.look)) {
        // These first and then the database, so that a message stored just before them counts.
        // An error names only the session, so it may be the turn's before this message, which then still comes.
        const over = Date.now() >= until, reason = refused && Date.now() - refused.at >= waits.late ? refused.reason : undefined, ended = lost, there = isThere(id, record);
        if (there) { settle(id, record, "sent"); return; }
        if (there === false && (reason !== undefined || ended)) {
          settle(id, record, "nothing");
          throw reason !== undefined ? new RpcRefused(reason) : new RpcUnavailable("OpenCode's server ended before it took the message");
        }
        if (over) throw new RpcUnconfirmed("OpenCode has not stored the message yet");
      }
    } finally { quiet(); }
  }

  // Cards.
  const heldIn = (id: string): Held[] => [...states].flatMap(([folder, { approvals, questions }]) => [
    ...approvals.map((approval) => ({ folder, approval })), ...questions.map((question) => ({ folder, question }))])
    .map((held) => ({ ...held, at: firstSeen.get(rawOf(held).id) ?? 0 })).filter((held) => top(rawOf(held).session) === id);
  const rawOf = (held: { approval: Approval } | { question: Question }) => "approval" in held ? held.approval : held.question;
  /** A question's id on the screen names which of its questions the card shows, so a second press cannot answer the next one. */
  const shownId = (held: Held) => "approval" in held ? held.approval.id : `${held.question.id}:${answered.get(held.question.id)?.length ?? 0}`;
  const optionsOf = (options: { label: string; description: string }[]) => options.map(({ label, description }) => ({ label: label.slice(0, REQUEST_SHOWN), ...(description ? { description: description.slice(0, REQUEST_SHOWN) } : {}) }));

  function requestOf(held: Held): Request {
    const requestId = shownId(held), common = { requestId, state: "pending", at: held.at };
    if ("approval" in held) { const asks = asksOf(held.approval, held.folder); return { ...common, asks, card: cardOf(asks) }; }
    const { questions, id } = held.question, index = answered.get(id)?.length ?? 0, asked = questions[index];
    if (!asked) { const asks = { unknown: "OpenCode asks something this app cannot show. It can only be declined." }; return { ...common, asks, card: cardOf(asks) }; }
    const text = `${questions.length > 1 ? `Question ${index + 1} of ${questions.length}\n\n` : ""}${asked.question}${asked.several ? "\n\nYou can name more than one." : ""}`;
    return { ...common, followUp: { id: requestId, text: text.slice(0, REQUEST_SHOWN), options: optionsOf(asked.options) } };
  }

  const isPath = (path: unknown): path is string => typeof path === "string" && !!path;
  const isAt = (path: string) => !!lstatSync(path, { throwIfNoEntry: false });
  /** What an approval asks, whole: OpenCode's own words for it, and the input of its tool call, which only the database has. */
  function asksOf({ permission, patterns, metadata, tool }: Approval, folder: string): Asks {
    if (permission === "edit" && (Array.isArray(metadata.files) || typeof metadata.diff === "string")) try {
      // OpenCode's diffs leave out the indentation that all their lines share.
      const files = Array.isArray(metadata.files) ? metadata.files : [{ filePath: metadata.filepath, patch: metadata.diff }];
      if (!files.every(({ filePath, movePath }: any) => isPath(filePath) && (movePath === undefined || isPath(movePath)))) return { unknown: CHANGES_UNSHOWN };
      // A patch that adds a file, or moves one, replaces what is at that path, and its diff does not say so.
      const at = (path: string) => resolve(folder, path);
      if (files.some(({ type, filePath, movePath }: any) => (type === "add" && isAt(at(filePath))) || (movePath && at(movePath) !== at(filePath) && isAt(at(movePath))))) return { unknown: REPLACES };
      return { diffs: files.flatMap(({ type, filePath, movePath, patch }: any) => fromPatch(patch).map((diff) => ({ ...diff, file: movePath ? `${filePath} → ${movePath}` : type === "delete" ? `${filePath} (deleted)` : String(filePath) }))) };
    } catch { return { unknown: CHANGES_UNSHOWN }; }
    let step;
    try { step = tool && opencode.stepOf(root, tool); } catch { /* as not known yet */ }
    if (tool && !step) return { unknown: NOT_YET };
    if (step?.tool === "execute" && permission !== step.tool) return { unknown: INNER_CALL };
    const input: any = step?.input;
    if (permission === "bash" && typeof metadata.command === "string" && input?.command === metadata.command)
      return { command: metadata.command, folder: resolve(folder, typeof input.workdir === "string" ? input.workdir : "") };
    // The tool wrote the metadata, so it stands under a name of its own and hides none of OpenCode's.
    return { input: { permission, patterns, ...(Object.keys(metadata).length ? { metadata } : {}), ...(step ? { input } : {}) } };
  }

  /** The step on the conversation's page that a request is about: its own call, or the one that runs the subagent. */
  function stepFor(id: string, { session, tool }: Approval | Question): string | undefined {
    try {
      if (session === id) return tool && opencode.stepOf(root, tool)?.id;
      for (let child = session; ;) {
        const parent = parents.get(child);
        if (!parent) return;
        if (parent === id) return opencode.subagentStep(root, id, child);
        child = parent;
      }
    } catch { return; }
  }

  return {
    async start(folder, text, mode) {
      try {
        await needFolder(folder);
        // OpenCode names only real paths, so a link would stand for a second folder that nothing is ever heard of.
        const real = await realpath(folder);
        return await server.use(real, async (api): Promise<StartOutcome> => {
          const { agent } = MODES[mode], rules = mode === "ask-first" ? await askFirst(api, real) : undefined;
          let made: { id: string; folder: string };
          try { made = await api.create(real, { agent, ...(rules ? { permission: rules, metadata: ASK_FIRST_METADATA } : {}) }); }
          catch (error) {
            if (error instanceof RpcUnconfirmed) return { kind: "unknown", reason: "OpenCode did not say whether it created the session" };
            throw error;
          }
          const requestId = randomUUID();
          try {
            await alone(made.id, requestId, () => write(api, { ...made, agent, text, requestId }));
            return { kind: "started", conversationId: made.id };
          } catch (error) {
            if (error instanceof RpcUnconfirmed) return { kind: "unknown", reason: "OpenCode created the session and has not confirmed the message" };
            try { await api.remove(made.folder, made.id); }
            catch { return { kind: "unknown", reason: `an empty session may be left, without the message: ${phraseOf(error)}` }; }
            throw error;
          } finally { void refresh(made.folder); }
        });
      } catch (error) { return { kind: "refused", reason: phraseOf(error) }; }
    },

    sent(id, message) {
      const { messageId, arrived, passed = [] } = sends.get(id) ?? {};
      return [messageId, arrived, ...passed.map((one) => one.messageId)].includes(message);
    },

    send: (id, { text, requestId }, free) => alone(id, requestId, async () => {
      const earlier = sends.get(id), repeats = earlier?.requestId === requestId && earlier.state === "open";
      if (earlier?.requestId === requestId && (earlier.state === "sent" || isThere(id, earlier))) { settle(id, earlier, "sent"); return; }
      // One that a later message went past is never sent again either.
      const passed = earlier?.passed?.find((one) => one.requestId === requestId);
      if (passed) { if (isThere(id, passed)) return; throw new RpcUnconfirmed("OpenCode has not stored the message"); }
      try {
        const read = () => {
          let session: opencode.Origin | undefined;
          try { session = opencode.stored(root, id); } catch (error) { throw new RpcUnavailable(phraseOf(error)); }
          if (!session) throw new RpcUnavailable("This conversation is no longer in OpenCode");
          return session;
        };
        const { folder } = read();
        if (!repeats) free();
        await needFolder(folder).catch((error) => { throw new RpcUnavailable(error.message); });
        await server.use(folder, async (api) => {
          const last = sends.get(id), fate = last && fateOf(id, last, api.server);
          if (last?.requestId === requestId && fate !== "nothing") return fate === "sent" ? undefined : confirm(id, last);
          if (fate === "open" && Date.now() - last!.at < waits.lost) throw new RpcUnavailable(UNRESOLVED);
          // OpenCode stores a message for a model it no longer has, and then fails without an answer on the page. A list
          // that cannot be read stops nothing.
          const { model } = read(), offered = model && await api.models(folder).catch(() => undefined);
          if (offered && !offered.some(({ id }) => id === `${model!.provider}/${model!.id}`)) throw new RpcUnavailable(gone(model!.id));
          const now = await before(api.state(folder));
          if ([...now.approvals, ...now.questions].some(({ session }) => top(session) === id)) throw new RpcUnavailable(HELD);
          if (now.running.some((session) => top(session) === id)) throw new RpcUnavailable(BUSY);
          if (fate === "open") { const there = isThere(id, last!); if (there) settle(id, last!, "sent"); else if (there === undefined) throw new RpcUnavailable(UNRESOLVED); }
          free();
          // Read only now: another program may have ended a turn meanwhile, with another agent or model.
          const session = read(), mode = modeOf(session);
          if (mode === "ask-first") {
            // OpenCode only adds rules, after the ones it has. The new list still replaces the old one, because it is
            // whole and begins with "ask" for everything: a deny the user took back is gone, a new one holds.
            const rules = await askFirst(api, folder);
            if (!sameRules(session.rules.slice(-rules.length), rules)) await before(api.addRules(folder, id, rules));
          }
          await write(api, { id, folder, model: session.model, agent: mode === "own-rules" ? session.agent ?? MODES[mode].agent : MODES[mode].agent, text, requestId });
        });
        void refresh(folder);
      } catch (error) {
        // What stops a second look says nothing of the message itself.
        if (repeats && error instanceof RpcUnavailable && sends.get(id)?.state === "open") throw new RpcUnconfirmed(error.message);
        throw error;
      }
    }),

    async stop(id) {
      await sending.get(id)?.done.catch(() => {}); // a message on its way would start its turn after the stop
      await found;
      const folder = opencode.stored(root, id)?.folder;
      if (!folder || !server.current()) return "idle";
      if (reads.has(folder)) await refresh(folder);
      if (!states.has(folder)) return "idle"; // this app did nothing there, and must not load it
      const stopped = await server.use(folder, async (api) => {
        const mine = ({ running, approvals, questions }: State) => new Set([...running, ...approvals.map(({ session }) => session), ...questions.map(({ session }) => session)].filter((session) => top(session) === id));
        if (!mine(await api.state(folder)).size) return false;
        await api.abort(folder, id);
        for (const session of mine(await api.state(folder))) await api.abort(folder, session);
        return true;
      });
      await refresh(folder);
      return stopped ? "stopped" : "idle";
    },

    async answer(id, requestId, decision) {
      const held = heldIn(id).find((one) => shownId(one) === requestId);
      if (!held) return "gone";
      const { folder } = held, raw = rawOf(held).id;
      if (decision === "approve") {
        if ("question" in held) return { unreadable: A_QUESTION };
        const { card } = requestOf(held);
        if (!card || "unreadable" in card) return { unreadable: card?.unreadable ?? NOT_YET };
      }
      const ended = await server.use(folder, (api) => "question" in held ? api.decline(folder, raw) : decision === "approve" ? api.approve(folder, raw) : api.deny(folder, raw));
      await refresh(folder);
      return ended;
    },

    async reply(id, requestId, reply) {
      const held = heldIn(id).find((one) => shownId(one) === requestId);
      if (!held) return "gone";
      if ("approval" in held) return { refused: "This request is not a question. Approve or deny it" };
      const { folder, question: { id: raw, questions } } = held, earlier = answered.get(raw) ?? [], asked = questions[earlier.length];
      let answers: string[][] | undefined;
      if (!("decline" in reply)) {
        if (!asked) return { refused: "This question cannot be answered here. Decline it" };
        const text = reply.text.trim(), option = optionsOf(asked.options).findIndex(({ label }) => label.trim() === text);
        if (option < 0 && asked.onlyOptions) return { refused: "Choose one of the question's options: it takes no other answer" };
        answers = [...earlier, [asked.options[option]?.label ?? text]];
        if (answers.length < questions.length) { answered.set(raw, answers); changed(id); return "done"; }
      }
      const ended = await server.use(folder, (api) => answers ? api.reply(folder, raw, answers) : api.decline(folder, raw));
      await refresh(folder);
      return ended;
    },

    live(id) {
      const running = [...states.values()].some((state) => state.running.some((session) => top(session) === id)), preparing = sending.has(id), requests = new Map<string, Request>();
      for (const held of heldIn(id)) {
        const step = stepFor(id, rawOf(held));
        requests.set(step && !requests.has(step) ? step : rawOf(held).id, requestOf(held));
      }
      return running || preparing || requests.size ? { running, preparing, requests } : undefined;
    },

    finding: () => finding,

    onChange(id, listener) {
      const all = listeners.get(id) ?? listeners.set(id, new Set()).get(id)!;
      all.add(listener);
      return () => { all.delete(listener); if (!all.size) listeners.delete(id); };
    },
  };
}

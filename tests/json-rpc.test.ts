import assert from "node:assert/strict";
import { test } from "node:test";
import { openPeer, RpcRefused, RpcUnavailable, RpcUnconfirmed, type Handlers, type Link } from "../src/json-rpc.ts";

// A link held in memory: what the peer writes lands in `sent`, `receive` delivers a message from the other side, and
// `end` closes it from that side.
function memoryLink() {
  const sent: any[] = [];
  let listener = (_text: string) => {}, open = true, ended = () => {};
  const closed = new Promise<void>((done) => { ended = done; });
  const end = () => { open = false; ended(); };
  const link: Link = { open: () => open, send: (text) => sent.push(JSON.parse(text)), onText: (next) => { listener = next; }, closed, close: end, terminate: end };
  return { link, sent, end, receive: (message: object) => listener(JSON.stringify({ jsonrpc: "2.0", ...message })) };
}
const quiet: Handlers = { onNotification() {}, onRequest() {} };

test("a request gets its answer, or the peer's own error cut to 300 characters", async () => {
  const { link, sent, receive } = memoryLink();
  const peer = openPeer(link, quiet, { wait: 1000, name: "Agent" });
  const answered = peer.request("one", { a: 1 });
  const refused = peer.request("two", {});
  assert.deepEqual(sent, [{ jsonrpc: "2.0", id: 1, method: "one", params: { a: 1 } }, { jsonrpc: "2.0", id: 2, method: "two", params: {} }]);
  receive({ id: 2, error: { code: -32601, message: "x".repeat(400) } });
  receive({ id: 1, result: { ok: true } });
  assert.deepEqual(await answered, { ok: true });
  await assert.rejects(refused, (error: Error) => error instanceof RpcRefused && error.message.length === 300 && error.code === -32601);
});

test("a request whose link closes before the answer is unconfirmed, and one after the close is unavailable", async () => {
  const { link, sent, end } = memoryLink();
  const peer = openPeer(link, quiet, { wait: 1000, name: "Agent" });
  const asked = peer.request("one", {});
  end();
  await assert.rejects(asked, (error: Error) => error instanceof RpcUnconfirmed && error.message === "the connection to Agent closed");
  await peer.closed;
  await assert.rejects(peer.request("two", {}), (error: Error) => error instanceof RpcUnavailable && error.message === "the connection to Agent is closed");
  assert.deepEqual(sent.map((message) => message.method), ["one"]);
});

test("a request unanswered after its wait is unconfirmed; one with no wait waits for its answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { link, receive } = memoryLink();
  const peer = openPeer(link, quiet, { wait: 1000, name: "Agent" });
  const timed = peer.request("one", {});
  const shorter = peer.request("two", {}, { wait: 10 });
  const unbounded = peer.request("three", {}, { wait: null });
  t.mock.timers.tick(10);
  await assert.rejects(shorter, (error: Error) => error instanceof RpcUnconfirmed && error.message === "Agent did not answer in time");
  t.mock.timers.tick(10_000);
  await assert.rejects(timed, RpcUnconfirmed);
  receive({ id: 3, result: "late" });
  assert.equal(await unbounded, "late");
});

test("the peer's requests and notifications reach the handlers, and this side answers, refuses and notifies", () => {
  const { link, sent, receive } = memoryLink();
  const seen: unknown[] = [];
  const peer = openPeer(link, { onNotification: (method, params) => seen.push(["note", method, params]),
    onRequest: (id, method, params) => seen.push(["ask", id, method, params]) }, { wait: 1000, name: "Agent" });
  receive({ method: "changed", params: { a: 1 } });
  receive({ id: "ask-1", method: "approve" });
  assert.deepEqual(seen, [["note", "changed", { a: 1 }], ["ask", "ask-1", "approve", {}]]);
  peer.respond("ask-1", { decision: "accept" });
  peer.respondError(7, -32601, "not offered");
  peer.notify("ready");
  peer.notify("cancel", { id: "s" });
  assert.deepEqual(sent, [
    { jsonrpc: "2.0", id: "ask-1", result: { decision: "accept" } },
    { jsonrpc: "2.0", id: 7, error: { code: -32601, message: "not offered" } },
    { jsonrpc: "2.0", method: "ready" },
    { jsonrpc: "2.0", method: "cancel", params: { id: "s" } },
  ]);
});

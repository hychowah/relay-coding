import assert from "node:assert/strict";
import { test } from "node:test";
import { Server as SocketServer } from "socket.io";
import { base, setup } from "./fixture.ts";

test("the terminal passes keys to hapi's terminal socket and its output to the screen, and closes with its stream", { timeout: 5000 }, async (t) => {
  const { app, hapi, post } = await setup(t);
  // A stand-in for hapi's terminal socket: a shell that echoes, in a running session only.
  const io = new SocketServer(hapi.server);
  t.after(() => io.close());
  const tokens: unknown[] = [], writes: unknown[] = [];
  let closed!: (payload: unknown) => void;
  const closedTerminal = new Promise((done) => { closed = done; });
  io.of("/terminal").use((socket, next) => { tokens.push(socket.handshake.auth.token); next(); });
  io.of("/terminal").on("connection", (socket) => {
    socket.on("terminal:create", ({ sessionId, terminalId, cols, rows }) => {
      if (sessionId !== "running") return socket.emit("terminal:error", { terminalId, message: "Session is inactive or unavailable." });
      socket.emit("terminal:ready", { terminalId });
      socket.emit("terminal:output", { sessionId, terminalId, data: `${cols}x${rows} $ ` });
    });
    socket.on("terminal:write", (payload) => {
      writes.push(payload.data);
      socket.emit("terminal:output", { sessionId: "running", terminalId: payload.terminalId, data: payload.data.replace("\r", "\r\n") });
    });
    socket.on("terminal:close", closed);
  });

  const refused = await post("/api/sessions/stopped/terminal", { cols: 80, rows: 24 });
  assert.equal(refused.status, 502);
  assert.match((await refused.json()).error, /Session is inactive or unavailable/);

  const { terminalId } = await (await post("/api/sessions/running/terminal", { cols: 100, rows: 30 })).json();
  assert.deepEqual(tokens, ["jwt-1", "jwt-2"], "each terminal signs in afresh, with hapi's sign-in, not the access token");
  const stream = await app.request(`${base}/api/terminals/${terminalId}/output`, { headers: { "Sec-Fetch-Site": "same-origin" } });
  const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let received = "";
  const until = async (text: string) => { while (!received.includes(text)) received += (await reader.read()).value; };
  await until(JSON.stringify("100x30 $ "));
  assert.equal((await post(`/api/terminals/${terminalId}/input`, { data: "ls -a\r" })).status, 200);
  await until(JSON.stringify("ls -a\r\n"));
  assert.deepEqual(writes, ["ls -a\r"]);

  await reader.cancel();
  assert.match(JSON.stringify(await closedTerminal), /"terminalId"/);
  assert.equal((await post(`/api/terminals/${terminalId}/input`, { data: "x" })).status, 404);
});

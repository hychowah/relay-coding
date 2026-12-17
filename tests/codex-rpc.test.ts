import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectCodex, type Method } from "../src/codex/codex-rpc.ts";
import { RpcRefused, RpcUnavailable, RpcUnconfirmed } from "../src/json-rpc.ts";
import { standInCodex, StandInError } from "./codex-stand-in.ts";

const scratch = (t: { after: (fn: () => void) => void }) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "codex-rpc-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const quiet = { onNotification() {}, onRequest() {} };

test("a connection initializes, carries requests both ways, and reports Codex's own errors", async (t) => {
  const codex = await standInCodex(t, scratch(t));
  codex.answers["model/list"] = () => ({ data: [{ id: "m" }] });
  codex.answers["turn/start"] = () => { throw new StandInError("x".repeat(400)); };
  const seen: unknown[] = [];
  const channel = await connectCodex(codex.command, {
    onNotification: (method, params) => seen.push(["note", method, params]),
    onRequest: (id, method, params) => seen.push(["ask", id, method, params]),
  });
  t.after(() => channel.close());
  await waitFor(() => codex.calls.length === 2);
  assert.deepEqual(codex.calls.map((call) => call.method), ["initialize", "initialized"]);
  assert.equal(codex.calls[0].params.capabilities.experimentalApi, true);
  assert.deepEqual(await channel.request("model/list", {}), { data: [{ id: "m" }] });
  await assert.rejects(channel.request("turn/start", {}), (error: Error) => error instanceof RpcRefused && error.message.length === 300);
  await assert.rejects(channel.request("thread/unknown" as Method, {}), (error: Error) => error instanceof RpcRefused && /unknown method/.test(error.message));

  codex.notify("thread/status/changed", { threadId: "t" });
  const id = codex.ask("item/commandExecution/requestApproval", { threadId: "t" });
  await waitFor(() => seen.length === 2);
  assert.deepEqual(seen, [["note", "thread/status/changed", { threadId: "t" }], ["ask", id, "item/commandExecution/requestApproval", { threadId: "t" }]]);
  channel.respond(id, { decision: "accept" });
  await waitFor(() => codex.responses.length === 1);
  assert.deepEqual(codex.responses, [{ id, result: { decision: "accept" } }]);
});

test("a request whose connection closes before the answer is unconfirmed, and the channel says it closed", async (t) => {
  const codex = await standInCodex(t, scratch(t));
  codex.answers["turn/start"] = () => { throw "close"; };
  const channel = await connectCodex(codex.command, quiet);
  await assert.rejects(channel.request("turn/start", {}), RpcUnconfirmed);
  await channel.closed;
  await assert.rejects(channel.request("model/list", {}), RpcUnavailable);
});

test("no daemon is unavailable, and only a connection asked to start one starts it, in a scope of its own", async (t) => {
  const dir = scratch(t);
  const codex = await standInCodex(t, dir, { running: false });
  await assert.rejects(connectCodex(codex.command, quiet), RpcUnavailable);
  assert.deepEqual(codex.commands(), ["app-server daemon version"]);

  // A stand-in systemd-run: it notes its arguments and runs the command after `--`. A stand-in runtime folder holds
  // the user's systemd manager's socket.
  const bin = join(dir, "bin"), runtime = join(dir, "runtime");
  mkdirSync(bin);
  mkdirSync(join(runtime, "systemd"), { recursive: true });
  writeFileSync(join(runtime, "systemd", "private"), "");
  writeFileSync(join(bin, "systemd-run"), `#!/bin/sh\necho "$@" > ${JSON.stringify(join(dir, "systemd-run.log"))}\nwhile [ "$1" != "--" ]; do shift; done\nshift\nexec "$@"\n`);
  chmodSync(join(bin, "systemd-run"), 0o755);
  const { PATH: path, XDG_RUNTIME_DIR: runtimeBefore } = process.env;
  process.env.PATH = `${bin}:${path}`;
  process.env.XDG_RUNTIME_DIR = runtime;
  t.after(() => {
    process.env.PATH = path;
    if (runtimeBefore === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = runtimeBefore;
  });
  const channel = await connectCodex(codex.command, quiet, { start: true });
  channel.close();
  assert.deepEqual(codex.commands().slice(1), ["app-server daemon version", "app-server daemon start", "app-server daemon version"]);
  assert.match(readFileSync(join(dir, "systemd-run.log"), "utf8"), /^--user --scope --quiet --collect --unit=coding-sessions-codex-daemon-\d+-[0-9a-f]{8} -- \S+ app-server daemon start/);
});

test("a daemon socket that another user could reach is refused before any connection", async (t) => {
  const codex = await standInCodex(t, scratch(t));
  chmodSync(codex.socketPath, 0o666);
  await assert.rejects(connectCodex(codex.command, quiet), (error: Error) => error instanceof RpcUnavailable && /not private/.test(error.message));
  assert.equal(codex.calls.length, 0);
});

async function waitFor(check: () => boolean) {
  for (let tries = 0; !check(); tries++) {
    if (tries > 200) throw new Error("timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

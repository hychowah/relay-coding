// The one-time import from hapi, against a stand-in hapi of its own so this file goes with src/hapi-import.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { importFromHapi } from "../src/hapi-import.ts";
import { ConversationNames, ConversationPins } from "../src/store.ts";

const settings = { cliApiToken: "synthetic-access-token", serverUrl: "https://private-address.test", otherSecret: "synthetic-other-secret" };
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface Hub { sessions: any[]; full: Record<string, any>; authStatus?: number; listStatus?: number }

async function listen(handle: (path: string, body: string, auth?: string) => { status: number; body: unknown }): Promise<{ url: string; port: number; server: Server }> {
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      const answer = handle(request.url ?? "", body, request.headers.authorization);
      response.writeHead(answer.status, { "Content-Type": "application/json" }).end(JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, port, server };
}

async function standInHapi(hub: Hub) {
  return listen((path, body, auth) => {
    if (path === "/api/auth") return JSON.parse(body).accessToken === settings.cliApiToken && !hub.authStatus
      ? { status: 200, body: { token: "jwt" } } : { status: hub.authStatus ?? 401, body: { error: "no" } };
    if (auth !== "Bearer jwt") return { status: 401, body: {} };
    if (path === "/api/sessions?limit=500") return hub.listStatus ? { status: hub.listStatus, body: {} } : { status: 200, body: { sessions: hub.sessions } };
    const id = decodeURIComponent(path.replace("/api/sessions/", ""));
    return hub.full[id] ? { status: 200, body: { session: hub.full[id] } } : { status: 404, body: {} };
  });
}

// A port nothing listens on, for "this app is stopped".
async function freePort() {
  const { port, server } = await listen(() => ({ status: 200, body: {} }));
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function setup() {
  const folder = mkdtempSync(join(tmpdir(), "coding-hapi-import-"));
  const settingsFile = join(folder, "hapi-settings.json"), dataDir = join(folder, "data");
  writeFileSync(settingsFile, JSON.stringify(settings));
  return { folder, settingsFile, dataDir, done: () => rmSync(folder, { recursive: true, force: true }) };
}

// A listed session and its full metadata, from what hapi holds for it.
function session(id: string, at: number, metadata: Record<string, unknown>, globalPinned = false) {
  return { listed: { id, lastUserMessageAt: at, globalPinned, metadata: { name: metadata.name, summary: metadata.summary } }, full: { id, metadata } };
}

function hubOf(...entries: ReturnType<typeof session>[]): Hub {
  return { sessions: entries.map((entry) => entry.listed), full: Object.fromEntries(entries.map((entry) => [entry.full.id, entry.full])) };
}

test("the import copies hapi's titles and pins onto the conversations hapi started, never over this app's own, and only once", async () => {
  const { settingsFile, dataDir, done } = setup();
  const hub = hubOf(
    session("named", 50, { flavor: "claude", claudeSessionId: uuid(1), name: "Named\nin hapi", summary: { text: "Summary" } }, true),
    session("summarised", 40, { flavor: "codex", codexSessionId: uuid(2), summary: { text: "From the summary" } }),
    // An older session for the same conversation: the newer title wins, and its pin still pins it.
    session("older", 30, { flavor: "claude", claudeSessionId: uuid(1), name: "Older title" }),
    session("pinned-older", 20, { flavor: "codex", codexSessionId: uuid(2) }, true),
    // Already named and pinned in this app: hapi's title and pin do not replace them.
    session("mine", 45, { flavor: "claude", claudeSessionId: uuid(3), name: "hapi's name" }, true),
    session("attached", 60, { flavor: "claude", claudeSessionId: uuid(4), name: "Attached", claudeLiveAttachment: true }, true),
    session("codex-attached", 60, { flavor: "codex", codexSessionId: uuid(5), name: "Attached", codexLiveAttachment: true }),
    session("other-agent", 60, { flavor: "gemini", geminiSessionId: uuid(6), name: "Gemini" }, true),
    session("no-id", 60, { flavor: "claude", name: "Never started" }),
    session("not-a-uuid", 60, { flavor: "codex", codexSessionId: "thread-1", name: "Odd id" }),
    // Neither a title nor a pin: not read further.
    session("plain", 60, { flavor: "claude", claudeSessionId: uuid(7) }));
  const hapi = await standInHapi(hub);
  try {
    new ConversationNames(dataDir).set("claude", uuid(3), "My own name");
    const port = await freePort();
    const imported = await importFromHapi({ hapiUrl: hapi.url, settingsFile, dataDir, port });
    assert.deepEqual(imported, { titles: 2, pins: 3, attached: 2, unmatched: 3 });
    const names = new ConversationNames(dataDir), pins = new ConversationPins(dataDir);
    assert.deepEqual([names.get("claude", uuid(1)), names.get("codex", uuid(2)), names.get("claude", uuid(3)), names.get("claude", uuid(4)), names.get("claude", uuid(7))],
      ["Named in hapi", "From the summary", "My own name", undefined, undefined]);
    assert.deepEqual([1, 2, 3, 4].map((n) => pins.has(n === 2 ? "codex" : "claude", uuid(n))), [true, true, true, false]);

    const before = ["conversation-names.json", "conversation-pins.json"].map((name) => readFileSync(join(dataDir, name), "utf8"));
    assert.deepEqual(await importFromHapi({ hapiUrl: hapi.url, settingsFile, dataDir, port }), { titles: 0, pins: 0, attached: 2, unmatched: 3 });
    assert.deepEqual(["conversation-names.json", "conversation-pins.json"].map((name) => readFileSync(join(dataDir, name), "utf8")), before);
  } finally { hapi.server.close(); done(); }
});

test("the import writes nothing when hapi is down, refuses its sign-in or its list, or while this app runs, and says what a failed write left", async () => {
  const { settingsFile, dataDir, done } = setup();
  const hub = hubOf(session("named", 50, { flavor: "claude", claudeSessionId: uuid(1), name: "Named" }, true));
  const hapi = await standInHapi(hub), app = await listen(() => ({ status: 200, body: { version: "x" } }));
  try {
    const port = await freePort();
    const fails = async (hapiUrl: string, appPort: number, reason: RegExp) => {
      await assert.rejects(importFromHapi({ hapiUrl, settingsFile, dataDir, port: appPort }), reason);
      assert.equal(existsSync(join(dataDir, "conversation-names.json")) || existsSync(join(dataDir, "conversation-pins.json")), false);
    };
    await fails(`http://127.0.0.1:${await freePort()}`, port, /^Error: hapi did not answer\.$/);
    hub.authStatus = 403;
    await fails(hapi.url, port, /^Error: hapi refused the sign-in \(HTTP 403\)\.$/);
    delete hub.authStatus; hub.listStatus = 500;
    await fails(hapi.url, port, /^Error: hapi did not give its sessions \(HTTP 500\)\.$/);
    delete hub.listStatus;
    await fails(hapi.url, app.port, /^Error: Stop the coding app first/);
    // A write that fails after another was saved says what was copied; running it again finishes the copy.
    mkdirSync(join(dataDir, "conversation-pins.json.tmp"), { recursive: true });
    await assert.rejects(importFromHapi({ hapiUrl: hapi.url, settingsFile, dataDir, port }),
      /^Error: 1 titles and 0 pins were copied before this; run the import again to finish: EISDIR/);
    assert.equal(new ConversationNames(dataDir).get("claude", uuid(1)), "Named");
    rmSync(join(dataDir, "conversation-pins.json.tmp"), { recursive: true });
    assert.deepEqual(await importFromHapi({ hapiUrl: hapi.url, settingsFile, dataDir, port }), { titles: 0, pins: 1, attached: 0, unmatched: 0 });
  } finally { hapi.server.close(); app.server.close(); done(); }
});

test("run by hand, the import prints counts only and nothing from hapi's settings file", async () => {
  const { folder, settingsFile, dataDir, done } = setup();
  const hub = hubOf(session("named", 50, { flavor: "claude", claudeSessionId: uuid(1), name: "Named" }, true));
  const hapi = await standInHapi(hub);
  const targets = join(folder, "targets.json");
  writeFileSync(targets, JSON.stringify([{ id: "notes", name: "Notes", description: "Synthetic.", directory: folder, agents: ["claude"] }]));
  const env = { PATH: process.env.PATH, HAPI_SETTINGS_FILE: settingsFile, HAPI_URL: hapi.url, CODING_DATA_DIR: dataDir,
    CODING_TARGETS_FILE: targets, PORT: String(await freePort()) };
  const run = (extra: Record<string, string> = {}) => promisify(execFile)(process.execPath, ["src/hapi-import.ts"], { env: { ...env, ...extra } })
    .then(({ stdout, stderr }) => ({ code: 0, out: stdout + stderr }), (error) => ({ code: error.code as number, out: error.stdout + error.stderr }));
  try {
    const ran = await run();
    assert.deepEqual(ran, { code: 0, out: "Copied 1 titles and 1 pins. Skipped 0 sessions attached to a conversation started elsewhere and 0 with no Claude Code or Codex conversation.\n" });
    hub.authStatus = 401;
    const refused = await run();
    assert.deepEqual(refused, { code: 1, out: "The import stopped and changed nothing: hapi refused the sign-in (HTTP 401).\n" });
    for (const secret of Object.values(settings)) assert.equal((ran.out + refused.out).includes(secret), false);
  } finally { hapi.server.close(); done(); }
});

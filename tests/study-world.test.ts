// The made-up world for Relay's model checks (tools/study-world.ts), run as the command it is: what its questions rest on is there.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const study = JSON.parse(readFileSync(new URL("../tools/study.json", import.meta.url), "utf8"));
async function start(file: string, temp: string) {
  const child = spawn(process.execPath, [new URL("../tools/study-world.ts", import.meta.url).pathname, file], { env: { ...process.env, TMPDIR: temp }, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  const ready = new Promise<boolean>((done) => { for (const stream of [child.stdout, child.stderr]) stream.on("data", (part) => { out += part; if (out.includes("answer at")) done(true); }); child.once("exit", () => done(false)); });
  return { child, ready: await ready, said: () => out };
}

test("the made-up world gives equal answers and holds what each question of the study rests on", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "study-")), temp = mkdtempSync(join(dir, "t")), file = join(dir, "study.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const free = createServer().listen(0, "127.0.0.1");
  await once(free, "listening");
  const { port } = free.address() as { port: number }, url = `http://127.0.0.1:${port}`;
  const write = (serverUrl: string) => writeFileSync(file, JSON.stringify({ ...study, source: { ...study.source, app: { ...study.source.app, serverUrl } } }));
  write(url);
  const taken = await start(file, temp);
  assert.ok(!taken.ready && /is taken/.test(taken.said()), taken.said());
  free.close();
  await once(free, "close");

  const { child, ready, said } = await start(file, temp);
  t.after(() => child.kill());
  assert.ok(ready, said());
  const answer = async (operation: string, args: object = {}) => {
    const response = await fetch(`${url}/_relay/call`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ operation, arguments: args }) });
    const event = JSON.parse((await response.text()).trimEnd().split("\n").at(-1)!);
    assert.equal(event.type, "result", JSON.stringify(event));
    return event.result;
  };
  const twice = async (operation: string, args?: object) => { const first = await answer(operation, args); assert.equal(JSON.stringify(await answer(operation, args)), JSON.stringify(first), operation); return first.data; };
  const read = (path: string) => fetch(url + path).then((response) => response.text());
  for (const path of ["/_relay/manifest", "/_relay/operations"]) assert.equal(await read(path), await read(path));
  assert.equal((await fetch(`${url}/api/graph`)).status, 404, "only what Relay reads");

  const pages = [await twice("sessions.overview")];
  assert.equal((await answer("sessions.overview")).links[0].id, pages[0].decisions[0].decisionId, "Relay can link to them");
  while (pages.at(-1).next) pages.push(await twice("sessions.overview", { page: pages.at(-1).next }));
  const unread = ["Antigravity's conversation list could not be read. Its sessions may show an older state."];
  assert.deepEqual(pages.map(({ missing }) => missing), pages.map(() => unread), "nothing else is left out, and no time ran out");
  const decisions = pages.flatMap(({ decisions }) => decisions), sessions = pages.flatMap(({ projects }) => projects).flatMap(({ sessions }) => sessions), one = (title: string) => sessions.find((session) => session.title === title);
  assert.ok(sessions.length >= 28, `${sessions.length}`);
  assert.deepEqual(decisions.map(({ title, blocksOtherWork }) => [title, !!blocksOtherWork]), [["Move the payments to the new provider", true], ["Discount codes for regular customers", false], ["Publish the app in the store", false]]);
  assert.match((await twice("sessions.decision", { decisionId: decisions[1].decisionId })).asks, /Note for Relay.*Recommend/);
  assert.deepEqual(sessions.flatMap(({ title, mayNeedYou }) => mayNeedYou ? [[title, mayNeedYou.text]] : []), [["Smaller photos of the fruit boxes", "The photos load twice as fast now. May I delete the 40 old originals from the upload folder? I kept them for now."]]);
  const huts = one("Opening hours of the huts");
  assert.ok(huts.says.text.startsWith("Waiting for the user") && huts.says.at < huts.latestReply.at, JSON.stringify(huts));

  const chat = (id: string) => study.chats.find((chat: any) => chat.id === id).text, messages = async (title: string) => twice("sessions.messages", { sessionId: one(title).sessionId });
  assert.deepEqual((await twice("sessions.search", { query: study.questions[0].text })).matches, study.questions[0].verified.data.matches);
  // What the words of a question lead to, as Relay asks them.
  const correction = (await twice("sessions.search", { query: chat("correction") })).matches;
  assert.equal(correction[0]?.title, "Song sheets to print", JSON.stringify(correction));
  assert.match(JSON.stringify((await messages("Song sheets to print")).messages), /A4 paper.*Nothing larger than A5/);
  assert.ok((await messages("Maps without a signal")).missing.includes("The beginning of this conversation is gone from the agent's record."));
  const calendar = await messages("Harvest calendar on the front page");
  assert.deepEqual([calendar.git.inMain, calendar.git.branch], ["no", "harvest-calendar"]);
  assert.match(JSON.stringify(calendar.messages), /finished and merged/, "what it says and what git shows differ");

  child.kill("SIGTERM");
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.deepEqual(readdirSync(temp), [], "nothing stays behind");
});

test("the made-up world never takes the running app's port", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "study-")), file = join(dir, "study.json");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(file, JSON.stringify({ source: { app: { serverUrl: "http://127.0.0.1:3263" } } }));
  const { ready, said } = await start(file, dir);
  assert.ok(!ready && /port of its own/.test(said()), said());
});

test("the made-up world leaves nothing behind when it is stopped while it starts, or its terminal closes", { timeout: 60_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "study-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const signal of ["SIGHUP", "SIGTERM"] as const) {
    const child = spawn(process.execPath, [new URL("../tools/study-world.ts", import.meta.url).pathname], { env: { ...process.env, TMPDIR: dir }, stdio: "ignore" });
    const ended = once(child, "exit");
    while (!readdirSync(dir).length && child.exitCode === null) await new Promise((done) => setTimeout(done, 5));
    await new Promise((done) => setTimeout(done, 50));
    child.kill(signal);
    assert.deepEqual([await ended, readdirSync(dir)], [[0, null], []], signal);
  }
});

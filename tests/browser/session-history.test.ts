import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright";
import { base, gitTarget, parent, setup } from "../fixture.ts";

test("scrolling to the top loads older messages in place", { timeout: 30_000 }, async (t) => {
  const { app, hapi, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = "history";
  const session = { id, active: true, thinking: true, createdAt: Date.now(), metadata: { name: "History fixture", path: join(dir, "repo"), flavor: "claude" } };
  hapi.behaviour.sessions = [session];
  hapi.behaviour.session[id] = session;
  const message = (seq: number): { id: string; localId: null; seq: number; createdAt: number; content: object } => ({
    id: `message-${seq}`, localId: null, seq, createdAt: 1_000,
    content: { role: "user", content: { type: "text", text: `Message ${seq}` } },
  });
  const messages = Array.from({ length: 405 }, (_, index) => message(index + 1));
  const toolMessage = (seq: number, role: "assistant" | "user", content: object) => ({
    role: "agent", content: { type: "output", data: {
      type: role, uuid: `tool-message-${seq}`, parentUuid: null, message: { role, content: [content] },
    } },
  });
  messages[204].content = toolMessage(205, "assistant",
    { type: "tool_use", name: "Read", id: "history-tool", input: { file_path: "older.txt" } });
  messages[205].content = toolMessage(206, "user",
    { type: "tool_result", tool_use_id: "history-tool", content: "Older file contents." });
  hapi.behaviour.messagePage = ({ beforeSeq, limit }) => {
    const end = beforeSeq ? Number(beforeSeq) - 1 : messages.length;
    const start = Math.max(0, end - Number(limit));
    return { messages: messages.slice(start, end), page: { hasMore: start > 0, nextBeforeAt: 1_000, nextBeforeSeq: start + 1 } };
  };
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    const url = new URL(request.url);
    return app.fetch(new Request(base + url.pathname + url.search, request));
  } });
  t.after(() => server.close());
  await new Promise<void>((done) => server.once("listening", done));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1200, height: 800 } });
  page.setDefaultTimeout(4_000);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await page.goto(`http://127.0.0.1:${address.port}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}`);
  await page.getByRole("button", { name: /Open workspace/ }).click();
  await page.getByRole("button", { name: "Repo", exact: true }).click();
  await page.getByRole("button", { name: /^Sessions/ }).click();
  await page.locator(".session-row .session").filter({ hasText: "History fixture" }).click();
  const chat = page.locator(".conversation");
  const row = (number: number) => chat.getByText(`Message ${number}`, { exact: true });
  const mounted = () => chat.locator("[data-id]").count();
  await chat.evaluate((el) => { (el as HTMLElement).style.overflowAnchor = "none"; });
  const olderCalls = () => hapi.calls.filter((call) => call.path.includes("beforeSeq=")).map((call) => call.path);
  const top = () => chat.evaluate((el) => { el.scrollTop = 0; });
  const revealTo = async (number: number) => {
    await top();
    await row(number).waitFor({ state: "attached" });
  };

  await row(405).waitFor();
  assert.equal(await mounted(), 20);
  for (let first = 366; first >= 226; first -= 20) await revealTo(first);
  const tool = chat.locator(".step");
  await top();
  await tool.waitFor({ state: "attached" });
  assert.equal(await mounted(), 200);
  assert.deepEqual(olderCalls(), []);

  await page.route("**/history?before=*", (route) => route.fulfill({ status: 502, json: { error: "Synthetic history refusal" } }), { times: 1 });
  await top();
  await chat.getByText("Synthetic history refusal", { exact: true }).waitFor();
  const offset = () => tool.evaluate((text) => {
    const el = text.closest(".conversation")!;
    return Math.round(text.getBoundingClientRect().top - el.getBoundingClientRect().top);
  });
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  await page.route("**/history?before=*", async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  await chat.getByRole("button", { name: "Retry earlier messages" }).click();
  await chat.getByRole("button", { name: "Loading earlier messages…" }).waitFor();
  const reading = await offset();
  release();
  await row(185).waitFor({ state: "attached" });
  assert.equal(await mounted(), 220);
  assert.equal(await row(184).count(), 0);
  assert.equal(await tool.count(), 1);
  assert.equal(await tool.locator(".step-title").innerText(), "Read");
  assert.equal(await tool.locator(".detail").innerText(), "older.txt");
  assert.ok(Math.abs(await offset() - reading) <= 1);
  assert.equal(olderCalls().length, 1);

  for (let first = 165; first >= 25; first -= 20) await revealTo(first);
  await revealTo(6);
  assert.equal(olderCalls().length, 1);
  await revealTo(1);
  assert.deepEqual(olderCalls(), [
    "/api/sessions/history/messages?limit=200&beforeAt=1000&beforeSeq=206",
    "/api/sessions/history/messages?limit=200&beforeAt=1000&beforeSeq=6",
  ]);
  assert.equal(await chat.getByRole("button", { name: "Show earlier messages" }).count(), 0);
  assert.equal(await row(405).count(), 1);

  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  messages.push(message(406), message(407));
  await refresh();
  await row(407).waitFor({ state: "attached" });
  assert.equal(await row(1).count(), 1);
  assert.equal(await row(207).count(), 1);
  await tool.locator(".step-line").dispatchEvent("click");
  await tool.getByText("Older file contents.", { exact: true }).waitFor();

  messages.push(...Array.from({ length: 220 }, (_, index) => message(index + 408)));
  await refresh();
  await row(627).waitFor({ state: "attached" });
  assert.equal(await row(1).count(), 0);
  await chat.getByRole("button", { name: "Show earlier messages" }).dispatchEvent("click", { detail: 1 });
  await row(427).waitFor({ state: "attached" });
  assert.equal(olderCalls().at(-1), "/api/sessions/history/messages?limit=200&beforeAt=1000&beforeSeq=428");
});

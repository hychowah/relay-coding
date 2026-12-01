import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium } from "playwright";
import { base, gitTarget, parent, setup } from "../fixture.ts";

const message = (seq: number): { id: string; localId: null; seq: number; createdAt: number; content: object } => ({
  id: `message-${seq}`, localId: null, seq, createdAt: 1_000,
  content: { role: "user", content: { type: "text", text: `Message ${seq}` } },
});

const toolMessage = (seq: number, role: "assistant" | "user", content: object, extra: object = {}) => ({
  role: "agent", content: { type: "output", data: {
    type: role, uuid: `tool-message-${seq}`, parentUuid: null, message: { role, content: [content] }, ...extra,
  } },
});

async function openHistory(t: TestContext, messages: ReturnType<typeof message>[], queued?: object, flavor = "claude", state: object = {}) {
  const { app, hapi, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const id = "history";
  const session = { id, active: true, thinking: true, createdAt: Date.now(), metadata: { name: "History fixture", path: join(dir, "repo"), flavor }, ...state };
  hapi.behaviour.sessions = [session];
  hapi.behaviour.session[id] = session;
  hapi.behaviour.messagePage = ({ beforeSeq, limit }) => {
    const end = beforeSeq ? Number(beforeSeq) - 1 : messages.length;
    const start = Math.max(0, end - Number(limit));
    return { messages: [...(!beforeSeq && queued ? [queued] : []), ...messages.slice(start, end)], page: { hasMore: start > 0, nextBeforeAt: 1_000, nextBeforeSeq: start + 1,
      snapshotHeadAt: 1_000, snapshotHeadSeq: messages.length } };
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
  return { page, hapi, chat: page.locator(".conversation") };
}

test("sent messages stay inset and the agent is identified after a tool step", async (t) => {
  const messages = [message(1), message(2), message(3)];
  messages[0].content = { role: "user", content: { type: "text", text: "long-filename-".repeat(60) } };
  messages[1].content = toolMessage(2, "assistant", { type: "tool_use", name: "Read", id: "read", input: { file_path: "notes.txt" } });
  messages[2].content = toolMessage(3, "assistant", { type: "text", text: "I read the file." });
  const { page, chat } = await openHistory(t, messages);
  const sent = chat.locator(".user"), reply = chat.locator(".agent");
  await sent.getByText("You", { exact: true }).waitFor();
  await reply.getByText("Claude Code", { exact: true }).waitFor();
  for (const width of [1200, 390]) {
    await page.setViewportSize({ width, height: 800 });
    const bubble = await sent.boundingBox(), prose = await reply.boundingBox();
    assert.ok(bubble && prose && bubble.x > prose.x);
    assert.ok(Math.abs((bubble.x + bubble.width) - (prose.x + prose.width)) <= 1);
    assert.ok(await sent.evaluate((el) => el.scrollWidth <= el.clientWidth));
  }
});

test("scrolling to the top loads older messages in place", { timeout: 30_000 }, async (t) => {
  const messages = Array.from({ length: 405 }, (_, index) => message(index + 1));
  messages[205].content = toolMessage(206, "assistant",
    { type: "tool_use", name: "Read", id: "history-tool", input: { file_path: "older.txt" } });
  const queued = { ...message(1_000), createdAt: 900, localId: "queued-request", invokedAt: null };
  const { page, hapi, chat } = await openHistory(t, messages, queued);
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
  await revealTo(1_000);
  assert.equal(await mounted(), 201);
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
  await row(186).waitFor({ state: "attached" });
  assert.equal(await mounted(), 221);
  assert.equal(await row(185).count(), 0);
  assert.equal(await tool.count(), 1);
  assert.equal(await tool.locator(".step-title").innerText(), "Read");
  assert.equal(await tool.locator(".detail").innerText(), "older.txt");
  assert.ok(Math.abs(await offset() - reading) <= 1);
  assert.equal(olderCalls().length, 1);

  for (let first = 166; first >= 6; first -= 20) await revealTo(first);
  assert.equal(olderCalls().length, 1);
  await chat.getByRole("button", { name: "Show earlier messages" }).dispatchEvent("click", { detail: 1 });
  await row(1).waitFor({ state: "attached" });
  assert.deepEqual(olderCalls(), [
    "/api/sessions/history/messages?limit=200&beforeAt=1000&beforeSeq=206",
    "/api/sessions/history/messages?limit=200&beforeAt=1000&beforeSeq=6",
  ]);
  assert.equal(await chat.getByRole("button", { name: "Show earlier messages" }).count(), 0);
  assert.equal(await row(405).count(), 1);

  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  const result = message(407);
  result.content = toolMessage(407, "user", { type: "tool_result", tool_use_id: "history-tool", content: "Older file contents." });
  messages.push(message(406), result);
  await refresh();
  await row(406).waitFor({ state: "attached" });
  assert.equal(await row(1).count(), 1);
  assert.equal(await row(207).count(), 1);
  assert.equal(await row(1_000).count(), 1);
  assert.equal(await row(207).evaluate((entry) => entry.closest("[data-id]")?.previousElementSibling?.getAttribute("data-id")), "history-tool");
  assert.equal(await tool.locator(".step-title").innerText(), "Read");
  assert.equal(await tool.locator(".detail").innerText(), "older.txt");
  await tool.locator(".step-line").dispatchEvent("click");
  await tool.getByText("Older file contents.", { exact: true }).waitFor();

  async function center(number: number) {
    await row(number).evaluate((el) => {
      const scroller = el.closest(".conversation")!;
      return new Promise<void>((done) => {
        scroller.addEventListener("scroll", () => done(), { once: true });
        el.scrollIntoView({ block: "center" });
      });
    });
  }
  const visiblePosition = () => chat.evaluate((el) => {
    const top = el.getBoundingClientRect().top;
    const first = [...el.querySelectorAll("[data-id]")].find((row) => row.getBoundingClientRect().bottom > top);
    return { id: first?.getAttribute("data-id"), offset: Math.round((first?.getBoundingClientRect().top ?? top) - top) };
  });
  await center(50);
  const saved = await visiblePosition();
  let versionChecks = 0, waitingDeployment = true;
  const versionRoute = "**/api/version";
  await page.route(versionRoute, (route) => {
    versionChecks++;
    return waitingDeployment ? route.fulfill({ json: { version: "a".repeat(64) } }) : route.continue();
  });
  const snapshotPath = "**/api/sessions/history";
  await Promise.all([page.waitForResponse(snapshotPath), refresh()]);
  assert.equal(versionChecks, 0);
  assert.deepEqual(await visiblePosition(), saved);
  assert.equal(await row(50).count(), 1);

  waitingDeployment = false;
  await center(390);
  await Promise.all([page.waitForResponse(versionRoute), refresh()]);
  assert.equal(versionChecks, 1);
  await page.unroute(versionRoute);

  messages.push(...Array.from({ length: 220 }, (_, index) => message(index + 408)));
  await refresh();
  await row(627).waitFor({ state: "attached" });
  assert.equal(await row(1).count(), 0);
  await chat.getByRole("button", { name: "Show earlier messages" }).dispatchEvent("click", { detail: 1 });
  await row(427).waitFor({ state: "attached" });
  assert.equal(olderCalls().at(-1), "/api/sessions/history/messages?limit=200&beforeAt=1000&beforeSeq=428");
});

test("an older Agent card shows all its later sidechain records", { timeout: 30_000 }, async (t) => {
  const messages = Array.from({ length: 205 }, (_, index) => message(index + 1));
  messages[4].content = toolMessage(5, "assistant", {
    type: "tool_use", name: "Agent", id: "parent-agent", input: { prompt: "Read two files" },
  });
  messages[3].content = toolMessage(4, "assistant", {
    type: "tool_use", name: "Read", id: "split-read", input: { file_path: "boundary.txt" },
  });
  messages[5].content = toolMessage(6, "user", {
    type: "tool_result", tool_use_id: "split-read", content: "Result from the next page.",
  });
  const child = { isSidechain: true, parentToolUseId: "parent-agent", parentUuid: "tool-message-5" };
  messages[200].content = toolMessage(201, "assistant", { type: "tool_use", name: "Read", id: "child-a",
    input: { file_path: "one.txt" } }, child);
  messages[201].content = toolMessage(202, "user", { type: "tool_result", tool_use_id: "child-a",
    content: "Contents of one." }, { ...child, parentUuid: "tool-message-201" });
  messages[202].content = toolMessage(203, "assistant", { type: "tool_use", name: "Read", id: "child-b",
    input: { file_path: "two.txt" } }, { ...child, parentUuid: null });
  const queued = { ...message(1_000), createdAt: 900, localId: "queued-request", invokedAt: null };
  const { page, hapi, chat } = await openHistory(t, messages, queued);
  const rows = chat.locator("[data-id]");
  const show = chat.getByRole("button", { name: "Show earlier messages" });
  await rows.nth(19).waitFor({ state: "attached" });
  for (let count = 40; count <= 180; count += 20) {
    await show.dispatchEvent("click", { detail: 1 });
    await rows.nth(count - 1).waitFor({ state: "attached" });
  }
  await show.dispatchEvent("click", { detail: 1 });
  await chat.locator('[data-id="split-read"]').waitFor({ state: "attached" });
  assert.ok(await rows.count() <= 200);
  assert.equal(hapi.calls.filter((call) => call.path.includes("beforeSeq=")).length, 0);
  await show.dispatchEvent("click", { detail: 1 });
  const card = chat.locator('[data-id="parent-agent"]');
  await card.waitFor({ state: "attached" });
  assert.equal(await card.getByText("Agent", { exact: true }).count(), 1);
  await card.locator(".step-line").first().dispatchEvent("click", { detail: 1 });
  const children = card.locator(".children .step");
  assert.deepEqual(await children.locator(".detail").allTextContents(), ["one.txt", "two.txt"]);
  await children.first().locator(".step-line").dispatchEvent("click", { detail: 1 });
  assert.equal(await children.first().getByText("Contents of one.", { exact: true }).count(), 1);
  assert.equal(hapi.calls.filter((call) => call.path.includes("beforeSeq=")).length, 1);
  assert.equal(await page.getByText("one.txt", { exact: true }).count(), 1);
  assert.equal(await page.getByText("two.txt", { exact: true }).count(), 1);
  assert.equal(await chat.locator('[data-id="child-b"]').count(), 0);
  const splitRead = chat.locator('[data-id="split-read"]');
  assert.equal(await splitRead.count(), 1);
  assert.equal(await splitRead.locator(".step-title").innerText(), "Read");
  assert.equal(await splitRead.locator(".detail").innerText(), "boundary.txt");
  await splitRead.locator(".step-line").dispatchEvent("click", { detail: 1 });
  assert.equal(await splitRead.getByText("Result from the next page.", { exact: true }).count(), 1);
});

test("an optional Codex question asked long ago is answered or dismissed under Waiting for your reply", { timeout: 30_000 }, async (t) => {
  const questionId = JSON.stringify(["request_user_input_async", "item-1", 0]);
  const requestId = "codex-async-question:" + JSON.stringify(["thread", questionId]);
  const input = { isBlocking: false, questions: [{ id: questionId, question: "Which roles did you apply for?", isOther: true, options: [] }] };
  const messages = Array.from({ length: 40 }, (_, index) => message(index + 1));
  messages[1].content = { role: "agent", content: { type: "codex", data: { type: "tool-call", callId: requestId, id: "q1", name: "request_user_input", input } } };
  const { hapi, chat } = await openHistory(t, messages, undefined, "codex", { thinking: false,
    agentState: { requests: { [requestId]: { tool: "request_user_input", toolCallId: requestId, arguments: input, createdAt: 1_000 } } } });
  const waiting = chat.locator(".activity", { hasText: "Waiting for your reply" });
  await waiting.waitFor();
  // The question keeps its place in the history. Its reply and Dismiss controls sit under the label, in view.
  const dismiss = chat.getByRole("button", { name: "Dismiss" });
  await dismiss.waitFor();
  assert.equal(await dismiss.count(), 1);
  assert.equal(await chat.locator(".step").getByText("Reply or dismiss it at the end of the conversation.").count(), 1);
  assert.ok(await dismiss.evaluate((el) => {
    const box = el.getBoundingClientRect(), view = el.closest(".conversation")!.getBoundingClientRect();
    return box.top >= view.top && box.bottom <= view.bottom;
  }));
  await dismiss.click();
  await chat.getByText("Question dismissed.").waitFor();
  assert.equal(hapi.calls.filter((call) => call.path.includes("/permissions/")).at(-1)!.path,
    "/api/sessions/history/permissions/" + encodeURIComponent(requestId) + "/deny");
});

import assert from "node:assert/strict";
import { serve } from "@hono/node-server";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright";
import { at, base, chooseWorkspace, claudeAgents, codexItem, gitTarget, parent, said, setup, transcript } from "../fixture.ts";

// A Claude Code conversation that works on, so the page reads it again when shown. The server keeps Claude Code's agent
// list for 5 seconds per process (src/claude/claude.ts), so the list is written before any screen in this file reads one.
const working = "66666666-6666-4666-8666-666666666666";
writeFileSync(claudeAgents.list, JSON.stringify([{ kind: "background", id: working.slice(0, 8), sessionId: working, pid: process.pid, status: "busy", state: "working" }]));

const message = (n: number) => said(`message-${n}`, n, "user", `Message ${n}`);
const tool = (n: number, role: "assistant" | "user", content: object) => said(`tool-message-${n}`, n, role, [content]);

// A screen showing one conversation in Repo, whose transcript has `lines`; `add` writes more. `served` holds each path
// the server answered.
async function openHistory(t: TestContext, lines: object[], agent: "claude" | "codex" = "claude", id = "77777777-7777-4777-8777-777777777777") {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]);
  const root = join(dir, "repo");
  const file = transcript(dir, agent, id, agent === "claude" ? lines.map((line) => ({ ...line, cwd: root }))
    : [{ timestamp: at(0), type: "session_meta", payload: { id, cwd: root, timestamp: at(0), source: "cli" } }, ...lines]);
  const served: string[] = [];
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    const url = new URL(request.url);
    served.push(url.pathname + url.search);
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
  await chooseWorkspace(page, "Repo");
  await page.getByRole("button", { name: /^Sessions/ }).click();
  await page.locator(".session-row .session").first().click();
  const add = (more: object[]) => appendFileSync(file, more.map((line) => JSON.stringify({ ...line, cwd: root }) + "\n").join(""));
  return { page, id, served, add, chat: page.locator(".conversation") };
}

test("embedded images in agent Markdown stay as alt text outside Design", async (t) => {
  const { chat } = await openHistory(t, [message(1),
    tool(2, "assistant", { type: "text", text: "![Chart](data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=)" })]);
  const reply = chat.locator(".agent .markdown");
  assert.equal(await reply.innerText(), "Chart");
  assert.equal(await reply.locator("img").count(), 0);
});

test("sent messages stay inset and the agent is identified after a tool step", async (t) => {
  const { page, chat } = await openHistory(t, [said("long", 1, "user", "long-filename-".repeat(60)),
    tool(2, "assistant", { type: "tool_use", name: "Read", id: "read", input: { file_path: "notes.txt" } }),
    tool(3, "assistant", { type: "text", text: "I read the file." })]);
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

test("finished steps of one kind fold into one line that opens to show each", async (t) => {
  const files = ["one.txt", "two.txt", "three.txt"];
  const { page } = await openHistory(t, [message(1), ...files.flatMap((file, index) => [
    tool(2 + index * 2, "assistant", { type: "tool_use", id: `read-${index}`, name: "Read", input: { file_path: file } }),
    tool(3 + index * 2, "user", { type: "tool_result", tool_use_id: `read-${index}`, content: `Contents of ${file}` })]), message(9)]);
  const steps = page.locator(".conversation .step"), details = steps.locator(".detail");
  await steps.first().waitFor();
  assert.deepEqual(await details.allTextContents(), ["one.txt and 2 more"]);
  await steps.first().locator(".step-line").click();
  await steps.nth(3).waitFor();
  assert.deepEqual(await details.allTextContents(), ["one.txt and 2 more", ...files]);
  await steps.nth(2).locator(".step-line").click();
  await steps.nth(2).getByText("Contents of two.txt", { exact: true }).waitFor();
});

test("scrolling to the top loads older messages in place", { timeout: 30_000 }, async (t) => {
  const lines = Array.from({ length: 405 }, (_, index) => message(index + 1));
  lines[205] = tool(206, "assistant", { type: "tool_use", name: "Read", id: "history-tool", input: { file_path: "older.txt" } });
  const { page, id, served, add, chat } = await openHistory(t, lines, "claude", working);
  const row = (number: number) => chat.getByText(`Message ${number}`, { exact: true });
  const mounted = () => chat.locator("[data-id]").count();
  await chat.evaluate((el) => { (el as HTMLElement).style.overflowAnchor = "none"; });
  const olderCalls = () => served.filter((path) => path.startsWith(`/api/conversations/claude/${id}/history?before=`));
  const top = () => chat.evaluate((el) => { el.scrollTop = 0; });
  const revealTo = async (number: number) => {
    await top();
    await row(number).waitFor({ state: "attached" });
  };

  await row(405).waitFor();
  assert.equal(await mounted(), 20);
  for (let first = 366; first >= 226; first -= 20) await revealTo(first);
  const step = chat.locator(".step");
  await top();
  await step.waitFor({ state: "attached" });
  assert.equal(await mounted(), 200);
  assert.deepEqual(olderCalls(), []);

  await page.route("**/history?before=*", (route) => route.fulfill({ status: 502, json: { error: "Synthetic history refusal" } }), { times: 1 });
  await top();
  await chat.getByText("Synthetic history refusal", { exact: true }).waitFor();
  const offset = () => step.evaluate((text) => {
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
  assert.equal(await mounted(), 220);
  assert.equal(await row(185).count(), 0);
  assert.equal(await step.count(), 1);
  assert.equal(await step.locator(".step-title").innerText(), "Read");
  assert.equal(await step.locator(".detail").innerText(), "older.txt");
  assert.ok(Math.abs(await offset() - reading) <= 1);
  assert.equal(olderCalls().length, 1);

  for (let first = 166; first >= 6; first -= 20) await revealTo(first);
  assert.equal(olderCalls().length, 1);
  await chat.getByRole("button", { name: "Show earlier messages" }).dispatchEvent("click", { detail: 1 });
  await row(1).waitFor({ state: "attached" });
  assert.equal(olderCalls().length, 2);
  assert.equal(await chat.getByRole("button", { name: "Show earlier messages" }).count(), 0);
  assert.equal(await row(405).count(), 1);

  const refresh = () => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  add([message(406), tool(407, "user", { type: "tool_result", tool_use_id: "history-tool", content: "Older file contents." })]);
  await refresh();
  await row(406).waitFor({ state: "attached" });
  assert.equal(await row(1).count(), 1);
  assert.equal(await row(207).count(), 1);
  assert.equal(await row(207).evaluate((entry) => entry.closest("[data-id]")?.previousElementSibling?.getAttribute("data-id")), "history-tool");
  assert.equal(await step.locator(".step-title").innerText(), "Read");
  assert.equal(await step.locator(".detail").innerText(), "older.txt");
  await step.locator(".step-line").dispatchEvent("click");
  await step.getByText("Older file contents.", { exact: true }).waitFor();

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
  const snapshotPath = `**/api/conversations/claude/${id}`;
  await Promise.all([page.waitForResponse(snapshotPath), refresh()]);
  assert.equal(versionChecks, 0);
  assert.deepEqual(await visiblePosition(), saved);
  assert.equal(await row(50).count(), 1);

  waitingDeployment = false;
  await center(390);
  await Promise.all([page.waitForResponse(versionRoute), refresh()]);
  assert.equal(versionChecks, 1);
  await page.unroute(versionRoute);

  add(Array.from({ length: 220 }, (_, index) => message(index + 408)));
  await refresh();
  await row(627).waitFor({ state: "attached" });
  assert.equal(await row(1).count(), 0);
  await chat.getByRole("button", { name: "Show earlier messages" }).dispatchEvent("click", { detail: 1 });
  await row(427).waitFor({ state: "attached" });
  assert.equal(olderCalls().length, 3);
});

// A Codex turn that asked one optional question long ago, said much more and ended.
const questionId = JSON.stringify(["request_user_input_async", "item-question", 0]);
const askedLongAgo = [{ timestamp: at(1), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } }, codexItem(1, "UserMessage", "Message 1"),
  { timestamp: at(2), type: "event_msg", payload: { type: "item_completed", turn_id: "turn-1",
    item: { type: "AgentMessage", id: "item-question", delivery: "async", questions: [{ title: "Which roles did you apply for?" }] } } },
  ...Array.from({ length: 38 }, (_, index) => codexItem(index + 3, "AgentMessage", `Message ${index + 3}`)),
  { timestamp: at(41), type: "event_msg", payload: { type: "task_complete", turn_id: "turn-1" } }];
const questionPost = (page: Page) => page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname.includes("/questions/"));

test("an optional Codex question asked long ago is dismissed under Waiting for your reply, and the conversation says so", { timeout: 30_000 }, async (t) => {
  const { page, id, chat, add } = await openHistory(t, askedLongAgo, "codex", "019f0000-0000-7000-8000-000000000066");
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
  const dismissal = questionPost(page);
  await dismiss.click();
  const answered = await dismissal;
  assert.equal(answered.status(), 200);
  assert.equal(new URL(answered.url()).pathname, `/api/conversations/codex/${id}/questions/${encodeURIComponent(questionId)}`);
  assert.deepEqual(answered.request().postDataJSON(), { dismiss: true });
  // Set aside, it no longer waits for the user. Its card goes with it, and the notice shows where the card was.
  await waiting.waitFor({ state: "detached" });
  assert.equal(await dismiss.count(), 0);
  const notice = chat.getByRole("status").filter({ hasText: "Question dismissed." });
  await notice.waitFor();
  // A snapshot that shows nothing new keeps it. The next thing the conversation shows clears it.
  const read = page.waitForResponse((response) => response.request().method() === "GET" && new URL(response.url()).pathname === `/api/conversations/codex/${id}`);
  add([{ timestamp: at(42), type: "event_msg", payload: { type: "background_event" } }]);
  await (await read).finished();
  await page.waitForTimeout(200);
  assert.equal(await notice.count(), 1);
  add([codexItem(43, "AgentMessage", "Message 43")]);
  await chat.getByText("Message 43", { exact: true }).waitFor();
  await notice.waitFor({ state: "detached" });
});

test("a reply to an optional Codex question says so until the conversation shows the answer", { timeout: 30_000 }, async (t) => {
  const { page, id, chat, add } = await openHistory(t, askedLongAgo, "codex", "019f0000-0000-7000-8000-000000000067");
  await chat.getByRole("textbox", { name: "Your answer" }).fill("Both roles");
  const reply = questionPost(page);
  await chat.getByRole("button", { name: "Send reply" }).click();
  const answered = await reply;
  assert.equal(answered.status(), 200);
  assert.equal(new URL(answered.url()).pathname, `/api/conversations/codex/${id}/questions/${encodeURIComponent(questionId)}`);
  assert.deepEqual(answered.request().postDataJSON(), { text: "Both roles" });
  // The question stays open until Codex's rollout shows the reply. Until then its card says the reply went, and takes no other.
  const notice = chat.getByRole("status").filter({ hasText: "Reply submitted." });
  await notice.waitFor();
  assert.equal(await chat.getByRole("button", { name: "Dismiss" }).count(), 0);
  assert.equal(await chat.getByRole("button", { name: "Send reply" }).count(), 0);
  add([codexItem(42, "UserMessage", `<send_user_message_question_reply>\n${JSON.stringify([{ answer: "Both roles", question: "Which roles did you apply for?", questionItemId: questionId }])}\n</send_user_message_question_reply>`)]);
  await chat.locator(".user").getByText("Both roles", { exact: true }).waitFor();
  await notice.waitFor({ state: "detached" });
});

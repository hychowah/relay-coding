// Links to files in a reply, pressed inside a frame sandboxed as Relay's, on a computer and a phone.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BrowserContextOptions } from "playwright";
import { chooseWorkspace, gitTarget, parent, said, setup, transcript } from "../fixture.ts";
import { graphScene } from "./graph-scene.ts";
import { servedPage } from "./served-page.ts";

const DESKTOP = { viewport: { width: 1200, height: 860 } }, PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const text = "BT /F1 40 Tf 60 700 Td (Floor plan) Tj ET 0.2 0.4 0.8 rg 60 300 300 300 re f";
const PDF = Buffer.from(`%PDF-1.7\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n2 0 obj<</Type/Pages/Count 1/Kids[3 0 R]>>endobj\n3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>>>endobj
4 0 obj<</Length ${text.length}>>stream\n${text}\nendstream endobj\n5 0 obj<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>endobj\ntrailer<</Size 6/Root 1 0 R>>\n%%EOF`, "latin1");
const CODE = Array.from({ length: 300 }, (_, n) => `export const line${n + 1} = ${n + 1};`).join("\r\n");

const REPLY = (repo: string) => `The drawings are ready:

- [Combined PDF](private/work/drawings/combined.pdf), all sheets in one file, and [the first sheet with its long title, as the builder asked for it last week](<private/work/first sheet.png>)
- The change is in [src/plan.ts:240](${repo}/src/plan.ts:240) and the notes in [NOTES.md](./NOTES.md)
- A [still page](page.html), [everything as a zip](private/work/all.zip) and [last week's](private/old.pdf)

A line of [a large page](large.html:3). Open this in your browser: \`\\\\wsl.localhost\\Ubuntu${repo.replaceAll("/", "\\")}\\page.html\`

See [the rule](https://example.org/rule) or [the app](/_relay/private/x.pdf), also [by its other name](http://localhost:3263/api/x). ![Chart](out/chart.png)`;

async function chat(t: TestContext, options: BrowserContextOptions) {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]), repo = join(dir, "repo");
  mkdirSync(join(repo, "private/work/drawings"), { recursive: true });
  mkdirSync(join(repo, "src"));
  for (const [path, bytes] of [["private/work/drawings/combined.pdf", PDF], ["private/work/first sheet.png", PNG], ["src/plan.ts", CODE], ["NOTES.md", "# Notes\n\n[More](src/plan.ts)"], ["page.html", "<h1>Still</h1><script>alert(1)</script>"], ["private/work/all.zip", "PK"], ["large.html", `<h1>Large</h1>\n${"<!-- -->".repeat(1024 * 1024 + 1)}`]] as const)
    writeFileSync(join(repo, path), bytes);
  const start = Date.now() - 3_600_000;
  let minute = 0;
  const line = (words: string, role: "user" | "assistant" = "assistant") => ({ ...said(`m${++minute}`, 1, role, role === "user" ? words : [{ type: "text", text: words }]), timestamp: new Date(start + minute * 60_000).toISOString(), cwd: repo });
  transcript(dir, "claude", "77777777-7777-4777-8777-777777777777", [line("Make the drawings.", "user"), ...Array.from({ length: 6 }, (_, n) => line(`Working on part ${n + 1}.\n\nMore about it.`)), line(REPLY(repo)),
    ...Array.from({ length: 6 }, (_, n) => line(`After it ${n + 1}.\n\nMore.`))]);
  const { page, local } = await servedPage(t, app, { ...options, permissions: ["local-network-access"] });
  page.setDefaultTimeout(8_000);
  const asked: string[] = [], failures: string[] = [];
  page.context().on("request", (request) => { if (/^https?:/.test(request.url())) asked.push(request.url()); });
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("dialog", (dialog) => { failures.push(`dialog ${dialog.message()}`); dialog.dismiss(); });
  await page.context().route("https://example.org/**", (route) => route.fulfill({ contentType: "text/html", body: "The rule" }));
  await page.route(`${parent}/host`, (route) => route.fulfill({ contentType: "text/html", body: `<meta name="viewport" content="width=device-width"><style>*{margin:0}iframe{display:block;border:0;width:100vw;height:100vh}</style>
    <iframe sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" src="${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/host`);
  const screen = page.frameLocator("iframe").first();
  if (options.isMobile) await screen.locator(".show-bar").click();
  await chooseWorkspace(screen, "Repo");
  if (options.isMobile) await screen.locator(".show-bar").click();
  await screen.getByRole("button", { name: /^Sessions/ }).click();
  await screen.locator(".session-row .session").first().click();
  await screen.getByText("The drawings are ready:").waitFor();
  return { page, screen, repo, asked, failures, viewer: screen.locator(".file-viewer"), reply: screen.locator(".agent .markdown", { hasText: "The drawings are ready:" }),
    link: (name: string) => screen.locator(".conversation").getByRole("button", { name, exact: true }), files: () => asked.filter((url) => /\/file\?|\/api\/files\//.test(url)) };
}

for (const [device, options] of [["a computer", DESKTOP], ["a phone", PHONE]] as const) test(`on ${device}, a link to a file in a reply opens it over the chat, and Close returns there`, { timeout: 90_000 }, async (t) => {
  const { page, screen, repo, viewer, reply, link, files, asked, failures } = await chat(t, options), box = screen.locator(".conversation");
  const press = (name: string) => options === PHONE ? link(name).tap() : link(name).click();
  const close = async () => { await viewer.getByRole("button", { name: "Close" }).click(); await viewer.waitFor({ state: "detached" }); };
  assert.deepEqual([files(), asked.filter((url) => /chart|private/.test(url))], [[], []], "nothing of a file is asked for before a press");
  await reply.evaluate((el) => el.scrollIntoView({ block: "center" }));
  assert.equal(await reply.locator("a").count(), 1);
  assert.equal(await reply.locator("img").count(), 0);
  assert.equal(await reply.locator(".file-link").count(), 8);
  for (const label of ["everything as a zip", "the app", "by its other name"]) assert.equal(await reply.getByText(label, { exact: false }).evaluate((el) => el.closest("a, .file-link")), null, label);
  assert.ok(await screen.locator("body").evaluate((el) => el.scrollWidth <= innerWidth));

  // Where the reader is when the press lands: the test's own click may scroll first.
  await box.evaluate((el) => el.addEventListener("click", () => { (window as any).place = el.scrollTop; }, true));
  const place = () => box.evaluate(() => (window as any).place), top = () => box.evaluate((el) => el.scrollTop);
  await press("Combined PDF");
  await viewer.locator(".sheet canvas").waitFor();
  assert.match(await viewer.locator("header").innerText(), /combined\.pdf[\s\S]*From .+ · private\/work\/drawings\/combined\.pdf/);
  await close();
  assert.equal(await top(), await place());
  assert.ok(await link("Combined PDF").evaluate((el) => el === document.activeElement));
  assert.equal(files().length, 1);

  await press("the first sheet with its long title, as the builder asked for it last week");
  await viewer.locator(".sheet img").waitFor();
  await close();
  await press("src/plan.ts:240");
  await viewer.locator(".cm-activeLine", { hasText: "line240 = 240" }).waitFor();
  assert.equal(await viewer.locator(".code-status").innerText(), "Select code to copy it.", "a file with Windows line ends is not taken for a changed one");
  assert.ok(await viewer.locator(".cm-activeLine", { hasText: "line240" }).evaluate((el) => { const { top, bottom } = el.getBoundingClientRect(); return top > 0 && bottom < innerHeight; }));
  assert.equal(await viewer.getByRole("button", { name: "Ask agent" }).count(), 0);
  await close();
  await press("NOTES.md");
  await viewer.getByRole("heading", { name: "Notes" }).waitFor();
  assert.equal(await viewer.locator(".file-text a, .file-text .file-link").count(), 0);
  await close();
  await press("still page");
  await viewer.frameLocator("iframe").getByRole("heading", { name: "Still" }).waitFor();
  assert.equal(await viewer.locator("iframe").getAttribute("sandbox"), "");
  await close();

  await reply.locator(".file-link code").evaluate((el) => el.scrollIntoView({ block: "center" }));
  await (options === PHONE ? reply.locator(".file-link code").tap() : reply.locator(".file-link code").click());
  await viewer.frameLocator("iframe").getByRole("heading", { name: "Still" }).waitFor();
  assert.ok(await screen.locator("body").evaluate((el) => el.scrollWidth <= innerWidth));
  await close();

  // Too much for the code view, so the page opens instead of the line.
  await press("a large page");
  await viewer.frameLocator("iframe").getByRole("heading", { name: "Large" }).waitFor();
  assert.equal(await viewer.locator(".cm-editor").count(), 0);
  await close();

  // A file that is not there says so, and opens once it is.
  await press("last week's");
  await viewer.getByText("There is no file here to open.").waitFor();
  writeFileSync(join(repo, "private/old.pdf"), PDF);
  await viewer.getByRole("button", { name: "Try again" }).click();
  await viewer.locator(".sheet canvas").waitFor();
  await close();
  assert.equal(await top(), await place());

  const [opened] = await Promise.all([page.context().waitForEvent("page"), reply.getByRole("link", { name: "the rule" }).click()]);
  assert.equal(opened.url(), "https://example.org/rule");
  assert.deepEqual(failures, []);
});

test("a file link works from the keyboard, and Escape closes the find field before the viewer", { timeout: 60_000 }, async (t) => {
  const { page, viewer, link, repo } = await chat(t, DESKTOP);
  for (const key of ["Enter", "Space"]) {
    await link("NOTES.md").press(key);
    await viewer.getByRole("heading", { name: "Notes" }).waitFor();
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "detached" });
  }
  await link("src/plan.ts:240").press("Enter");
  await viewer.getByRole("button", { name: "Find in file" }).click();
  await viewer.locator(".cm-search input").first().press("Escape");
  await viewer.locator(".cm-search").waitFor({ state: "detached" });
  assert.ok(await viewer.isVisible());
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });
  rmSync(join(repo, "NOTES.md"));
  await link("NOTES.md").press("Enter");
  await viewer.getByText("There is no file here to open.").waitFor();
});

test("the graph's chat and its card of what a session asks open a file the same way", { timeout: 90_000 }, async (t) => {
  const s = await graphScene(t), { page } = s, viewer = page.locator(".file-viewer");
  mkdirSync(join(s.dir, "repo/docs"), { recursive: true });
  writeFileSync(join(s.dir, "repo/docs/format.md"), "# The format");
  s.session("Pick the layout", join(s.dir, "repo"), 1, "idle", "Both are in [the format](docs/format.md) and [here](/api/sessions). Which one do you want?");
  await s.openGraph();
  await s.node("Pick the layout").click();
  const card = page.locator(".waiting-card", { hasText: "Which one do you want?" });
  await card.getByRole("button", { name: "the format" }).click();
  await viewer.getByRole("heading", { name: "The format" }).waitFor();
  await page.keyboard.press("Escape");
  await viewer.waitFor({ state: "detached" });
  assert.ok(await card.isVisible(), "Escape closes the file, not the panel under it");
  await page.getByRole("group", { name: "Session view" }).getByRole("button", { name: "Chat" }).click();
  const chat = page.locator(".overlay-chat .conversation");
  await chat.getByRole("button", { name: "the format" }).click();
  await viewer.getByRole("heading", { name: "The format" }).waitFor();
  await viewer.getByRole("button", { name: "Close" }).click();
  assert.equal(await page.locator(".agent .markdown a, .asks .markdown a").count(), 0);
});

// Files a session showed, opened inside a frame sandboxed as Relay's, from a synthetic mailbox. The files are hostile
// where that matters: what they try must neither run nor reach anything.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { BrowserContextOptions } from "playwright";
import { openLog } from "../../packages/coding-mailbox/src/message-log.ts";
import { chooseWorkspace, gitTarget, parent, said, setup, transcript } from "../fixture.ts";
import { graphScene } from "./graph-scene.ts";
import { servedPage } from "./served-page.ts";

const PHONE = { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3 };
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

const ASIAN = "<</Type/Font/Subtype/Type0/BaseFont/STSong-Light/Encoding/GBK-EUC-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/STSong-Light/CIDSystemInfo<</Registry(Adobe)/Ordering(GB1)/Supplement 2>>>>]>>";

/** A PDF of `pages` pages that each say their number, with `extra` entries in its catalog and `padding` bytes of ballast. */
function pdf({ pages = 1, box = "0 0 612 792", extra = "", annotations = "", padding = 0, trailer = "", content = "" } = {}) {
  const objects = [`<</Type/Catalog/Pages 2 0 R${extra}>>`, `<</Type/Pages/Count ${pages}/Kids[${Array.from({ length: pages }, (_, n) => `${4 + 2 * n} 0 R`).join(" ")}]>>`,
    "<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>"];
  for (let n = 1; n <= pages; n++) {
    const text = content || `BT /F1 40 Tf 60 700 Td (Page ${n}) Tj ET 1 0 0 rg 0 0 200 200 re f`;
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[${box}]/Contents ${objects.length + 2} 0 R/Resources<</Font<</F1 3 0 R/F2 ${ASIAN}>>>>${annotations}>>`, `<</Length ${text.length}>>stream\n${text}\nendstream`);
  }
  if (padding) objects.push(`<</Length ${padding}>>stream\n${"x".repeat(padding)}\nendstream`);
  return assembled(objects, trailer);
}

function assembled(objects: string[], trailer = "") {
  let out = "%PDF-1.7\n";
  const starts = objects.map((body, index) => { const start = out.length; out += `${index + 1} 0 obj${body}endobj\n`; return start; });
  const table = out.length;
  return Buffer.from(`${out}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${starts.map((start) => `${String(start).padStart(10, "0")} 00000 n \n`).join("")}trailer<</Size ${objects.length + 1}/Root 1 0 R${trailer}>>startxref\n${table}\n%%EOF`, "latin1");
}

/** A real server that a hostile file tries to reach, and what arrived there. The browser lists a request that a policy
 * blocked as well, so only arrivals count. */
async function outsider(t: TestContext) {
  const arrived: string[] = [], server = createServer((request, answer) => { arrived.push(request.url!); answer.setHeader("Access-Control-Allow-Origin", "*"); answer.end(); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  return { arrived, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

// One page that claims to be a hundred million. pdf.js corrects a false count at the top, but believes one below it.
const ENDLESS = assembled(["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Count 100000000/Kids[4 0 R 3 0 R]>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>",
  "<</Type/Pages/Parent 2 0 R/Count 99999999/Kids[5 0 R]>>", "<</Type/Page/Parent 4 0 R/MediaBox[0 0 612 792]>>"]);

async function chatWith(t: TestContext, files: { bytes: Buffer | string; type: string; title: string; gone?: string }[], options: BrowserContextOptions = { viewport: { width: 1200, height: 860 } }) {
  const { app, dir } = await setup(t, (dir) => [gitTarget(dir)]), db = openLog(join(dir, "mailbox"));
  t.after(() => db.close());
  const id = "66666666-6666-4666-8666-666666666666", folder = join(dir, "mailbox", "files"), start = Date.now() - 3_600_000;
  mkdirSync(folder, { mode: 0o700 });
  let minute = 0;
  const line = (text: string, role: "user" | "assistant" = "assistant") => ({ ...said(`m${++minute}`, 1, role, role === "user" ? text : [{ type: "text", text }]), timestamp: new Date(start + minute * 60_000).toISOString(), cwd: join(dir, "repo") });
  const show = ({ bytes, type, title, gone }: (typeof files)[number]) => {
    const file = randomUUID();
    if (!gone) writeFileSync(join(folder, file), bytes, { mode: 0o600 });
    db.prepare("INSERT INTO session_files VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)").run(file, `claude:${id}`, start + ++minute * 60_000, title, `file.${type}`, type, Buffer.byteLength(bytes), gone ? Date.now() : null, gone ?? null);
  };
  const lines = [line("Show me the report.", "user"), ...Array.from({ length: 12 }, (_, n) => line(`Working on part ${n + 1}.\n\nMore about it.`))];
  files.forEach(show);
  const at = transcript(dir, "claude", id, [...lines, line("The files are above.")]);
  // Chromium asks before a page of another host may frame a local one, as this test's stand-in for Relay does.
  const { browser, page, local } = await servedPage(t, app, { ...options, permissions: ["local-network-access"] });
  page.setDefaultTimeout(8_000);
  const asked: string[] = [], failures: string[] = [];
  page.context().on("request", (request) => { if (/^https?:/.test(request.url())) asked.push(request.url()); });
  page.on("pageerror", (error) => failures.push(error.message));
  page.on("dialog", (dialog) => { failures.push(`dialog ${dialog.message()}`); dialog.dismiss(); });
  await page.route(`${parent}/host`, (route) => route.fulfill({ contentType: "text/html", body: `<meta name="viewport" content="width=device-width"><style>*{margin:0}iframe{display:block;border:0;width:100vw;height:100vh}</style>
    <iframe sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" src="${local}/_relay/view?token=test&parentOrigin=${encodeURIComponent(parent)}"></iframe>` }));
  await page.goto(`${parent}/host`);
  const screen = page.frameLocator("iframe").first();
  if (options.isMobile) await screen.locator(".show-bar").click();
  await chooseWorkspace(screen, "Repo");
  if (options.isMobile) await screen.locator(".show-bar").click();
  await screen.getByRole("button", { name: /^Sessions/ }).click();
  await screen.locator(".session-row .session").first().click();
  await screen.getByText("The files are above.").waitFor();
  const frame = page.frames().find((frame) => frame.url().startsWith(local))!;
  return { browser, page, screen, frame, local, asked, failures, show, viewer: screen.locator(".file-viewer"),
    say: (text: string) => appendFileSync(at, JSON.stringify(line(text)) + "\n"),
    card: (title: string) => screen.locator(".shown-file", { hasText: title }) };
}

test("a card names the file before it opens, a gone one says why, and a new one arrives in the open chat", { timeout: 60_000 }, async (t) => {
  const { screen, card, viewer, show, say, frame, asked, failures } = await chatWith(t, [
    { bytes: "# Plan\n\n<img src=x onerror=alert(1)> **Bold**\n\n![Outside](https://outside.test/a.png)", type: "markdown", title: "The plan" },
    { bytes: "", type: "pdf", title: "Last week", gone: "expired" }, { bytes: "", type: "pdf", title: "Taken", gone: "removed" }, { bytes: "", type: "png", title: "First try", gone: "replaced" },
    { bytes: PNG, type: "png", title: "A picture" }, { bytes: "one <b>\n".repeat(400), type: "text", title: "The log" }]);
  assert.match(await card("The plan").innerText(), /Document · \d+ B · file\.markdown/);
  assert.match(await card("Last week").innerText(), /No longer kept/);
  assert.match(await card("Taken").innerText(), /took this file back/);
  assert.match(await card("First try").innerText(), /Replaced by a newer file/);
  assert.equal(await screen.locator("button.shown-file").count(), 3);
  assert.equal(asked.some((url) => /pdf-|\/api\/files\//.test(url)), false, "nothing of a file or the PDF library loads before a press");

  const chat = screen.locator(".conversation");
  await chat.evaluate((el) => { el.scrollTop -= 200; });
  await card("The plan").focus();
  const place = await chat.evaluate((el) => el.scrollTop);
  await card("The plan").press("Enter");
  await viewer.getByRole("heading", { name: "Plan" }).waitFor();
  assert.match(await viewer.locator("header").innerText(), /From .+ · Document/);
  assert.equal(await viewer.locator("img").count(), 0);
  // The chat below goes on while the file is open.
  say("Meanwhile.");
  await chat.getByText("Meanwhile.").waitFor({ state: "attached" });
  assert.ok(await viewer.isVisible());
  await viewer.press("Escape");
  await viewer.waitFor({ state: "detached" });
  assert.equal(await chat.evaluate((el) => el.scrollTop), place);
  assert.ok(await card("The plan").evaluate((el) => el === document.activeElement));

  await card("The log").click();
  assert.equal(await viewer.locator("pre").innerText(), "one <b>\n".repeat(400));
  await viewer.getByRole("button", { name: "Close" }).click();
  await card("A picture").click();
  await viewer.locator(".sheet img").waitFor();
  assert.equal(await viewer.locator(".sheet img").evaluate((el: HTMLImageElement) => el.naturalWidth), 1);
  await viewer.getByRole("button", { name: "Close" }).click();

  show({ bytes: "New", type: "text", title: "A new one" });
  say("One more file.");
  await card("A new one").waitFor();
  assert.ok(await frame.evaluate(() => { const rows = [...document.querySelectorAll(".conversation [data-id]")].map((el) => el.textContent!); return rows.findIndex((row) => row.includes("A new one")) === rows.findIndex((row) => row.includes("One more file.")) - 1; }));
  assert.deepEqual(failures, []);
});

test("a failed read says so and can be tried again", { timeout: 60_000 }, async (t) => {
  const { page, card, viewer } = await chatWith(t, [{ bytes: "Hello", type: "text", title: "Notes" }]);
  await page.route("**/api/files/*", (route) => route.abort(), { times: 1 });
  await card("Notes").click();
  await viewer.getByText("The coding app did not answer.").waitFor();
  await viewer.getByRole("button", { name: "Try again" }).click();
  await viewer.getByText("Hello").waitFor();
});

test("a file closed while the PDF viewer still loads starts no reading", { timeout: 60_000 }, async (t) => {
  const { page, card, viewer, asked, failures } = await chatWith(t, [{ bytes: pdf(), type: "pdf", title: "Report" }]);
  let release = () => {}, waiting = () => {};
  const held = new Promise<void>((done) => { release = done; }), asks = new Promise<void>((done) => { waiting = done; });
  await page.route("**/view/pdf-pages-*.js", async (route) => { waiting(); await held; await route.continue(); });
  await card("Report").click();
  await asks;
  await viewer.getByRole("button", { name: "Close" }).click();
  release();
  await page.waitForTimeout(700);
  const workers = () => asked.filter((url) => url.endsWith("/worker.js")).length;
  assert.equal(workers(), 0);
  await card("Report").click();
  await viewer.locator(".sheet canvas").waitFor();
  assert.deepEqual([workers(), failures], [1, []]);
});

test("a hostile page is still: no script, form, link, redirect, or anything from outside", { timeout: 60_000 }, async (t) => {
  const { arrived, url } = await outsider(t), hostile = `<title>x</title><style>@import url(https://outside.test/a.css);@font-face{font-family:o;src:url(https://outside.test/f.woff)}h1{font-family:o;background:url(https://outside.test/b.png)}</style>
      <h1>Still page</h1><script>top.postMessage('ran','*');document.title='ran';fetch('https://outside.test/s')</script><img src="https://outside.test/i.png" onerror="alert(1)"><svg onload="alert(2)"></svg><body onload="alert(3)">
      <form action="https://outside.test/form"><button id="send">Send</button></form><a id="top" href="https://outside.test/top" target="_top">Top</a><a id="blank" href="https://outside.test/blank" target="_blank">New</a>
      <a id="self" href="https://outside.test/self">Self</a><iframe src="https://outside.test/frame"></iframe><link rel="prefetch" href="https://outside.test/p">`.replaceAll("https://outside.test", url);
  const { browser, page, card, viewer, failures } = await chatWith(t, [{ type: "html", title: "Hostile", bytes: hostile },
    { type: "html", title: "Refresh", bytes: `<meta http-equiv="refresh" content="0;url=${url}/r"><p>Bye</p>` }]);
  await card("Hostile").click();
  const inside = viewer.frameLocator("iframe");
  await inside.getByRole("heading", { name: "Still page" }).waitFor();
  assert.equal(await viewer.locator("iframe").getAttribute("sandbox"), "");
  for (const id of ["send", "top", "blank"]) await inside.locator(`#${id}`).click();
  await page.waitForTimeout(500);
  assert.equal(page.context().pages().length, 1);
  assert.ok(await inside.getByRole("heading", { name: "Still page" }).isVisible());
  assert.deepEqual([arrived, failures], [[], []]);
  await inside.locator("#self").click();
  await page.waitForTimeout(500);
  assert.deepEqual([arrived, failures], [[], []], "a plain link in the page");
  await viewer.getByRole("button", { name: "Close" }).click();
  await card("Refresh").click();
  await viewer.getByText("sends the reader on to another one").waitFor();
  assert.deepEqual([arrived, failures], [[], []]);
  // The same page without the viewer's frame does reach the server, so an empty list above means something.
  const control = await browser.newPage();
  control.on("dialog", (dialog) => dialog.dismiss());
  await control.setContent(hostile);
  await control.waitForTimeout(500);
  assert.ok(["/a.css", "/s", "/i.png", "/frame"].every((path) => arrived.includes(path)), arrived.join(" "));
});

const PAGE = `<!doctype html><title>Gear</title><meta name="viewport" content="width=device-width"><h1>Gear page</h1><a id="jump" href="#end">End</a> <a id="near" href="notes.md">Notes</a> <a id="far" href="https://outside.test/far">Far</a>
  <input id="teeth" value="20"><output id="ratio"></output><a id="dxf" download="disc.dxf">DXF</a><button id="pdf">PDF</button><a id="late" href="#" download="sizes.csv">CSV</a><button id="both">Both</button>
  <a id="script" href="javascript:void(document.getElementById('ratio').textContent = 'By address')">Ratio</a><form id="sum"><input id="least" type="number" min="5" value="7"><button>Add</button></form><output id="added"></output>
  <dialog id="help"><form method="dialog"><button value="read">Done</button></form></dialog><output id="worker"></output><output id="kept"></output><form id="one"><input id="only" value="3"></form><form id="nobody" action="https://outside.test/form"><input name="typed" value="mine"><button>Send</button></form>
  <div onclick="event.stopPropagation()"><a id="boxed" href="https://outside.test/boxed">Out</a><a id="boxed-file" href="data:text/plain,from a box" download="box.txt">File</a><form id="boxed-form"><button>In a box</button></form></div>
  <a><label><input id="tick" type="checkbox">Tick</label></a><a id="percent" href="javascript:void(document.getElementById('added').textContent = 'Rest ' + 7 % 2 + '%20ok')">Rest</a><button id="asks">Asks</button><p id="end" style="margin-top:3000px">The end</p>
  <script>const first = localStorage.getItem('theme') ?? 'light'; sessionStorage.setItem('a', 1); const $ = (id) => document.getElementById(id), show = () => { $('ratio').textContent = 'Ratio ' + $('teeth').value * 2; }; show(); $('teeth').oninput = show;
  $('dxf').href = URL.createObjectURL(new Blob(['a drawing']));
  $('pdf').onclick = () => { const link = document.createElement('a'); link.href = URL.createObjectURL(new Blob(['%PDF-1.7 x'], { type: 'application/pdf' })); link.download = 'sheet 1.pdf'; link.click(); URL.revokeObjectURL(link.href); };
  let pressed = 0; $('late').onclick = () => { $('late').href = URL.createObjectURL(new Blob(['press ' + ++pressed])); };
  $('both').onclick = () => { for (const name of ['one.pdf', 'two.pdf']) { const link = document.createElement('a'); link.href = 'data:text/plain,' + name; link.download = name; link.dispatchEvent(new MouseEvent('click')); } };
  $('sum').addEventListener('submit', (event) => { event.preventDefault(); $('added').textContent = 'Added ' + (Number($('least').value) + 1); });
  $('help').onclose = () => { $('added').textContent = $('help').returnValue; };
  for (const id of ['one', 'boxed-form']) $(id).onsubmit = (event) => { event.preventDefault(); $('added').textContent = 'Sent ' + id + (event.submitter ? ' by its button' : ''); };
  $('asks').onclick = () => { $('added').textContent = ''; $('one').requestSubmit(); };
  new Worker(URL.createObjectURL(new Blob(['postMessage(6 * 7)']))).onmessage = ({ data }) => { $('worker').textContent = 'Worker ' + data; };
  localStorage.x = 1; $('kept').textContent = [first, localStorage.getItem('x'), localStorage.length, sessionStorage.a].join(' ');</script>`;

for (const [device, options] of [["a computer", undefined], ["a phone", PHONE]] as const) test(`on ${device}, Run page runs a page's own scripts over the chat, and a file it makes can be saved`, { timeout: 60_000 }, async (t) => {
  const { page, card, viewer, failures, local } = await chatWith(t, [{ type: "html", title: "Gear", bytes: PAGE }, { type: "text", title: "Notes", bytes: "Hi" }], options);
  const inside = viewer.frameLocator("iframe"), button = (name: string) => viewer.locator("header").getByRole("button", { name, exact: true });
  await card("Notes").click();
  await viewer.getByText("Hi", { exact: true }).waitFor();
  assert.equal(await button("Run page").count(), 0);
  await button("Close").click();
  await card("Gear").click();
  await inside.getByRole("heading", { name: "Gear page" }).waitFor();
  assert.equal(await inside.locator("#ratio").textContent(), "");
  await button("Run page").click();
  await inside.getByText("Ratio 40").waitFor();
  await inside.locator("#teeth").fill("30");
  await inside.getByText("Ratio 60").waitFor();
  await inside.getByText("Worker 42").waitFor();
  assert.equal(await inside.locator("#kept").textContent(), "light 1 1 1");
  // A link to a place in the page goes there; any other leaves the page as it is.
  for (const id of ["near", "far", "boxed"]) await inside.locator(`#${id}`).click();
  await page.waitForTimeout(300);
  assert.equal(await inside.locator("#teeth").inputValue(), "30");
  await inside.locator("#jump").click();
  await page.waitForTimeout(100);
  assert.ok(await inside.locator("#end").evaluate((el) => el.getBoundingClientRect().top < innerHeight));
  assert.equal(page.context().pages().length, 1);
  for (const [id, name, contents] of [["dxf", "disc.dxf", "a drawing"], ["pdf", "sheet 1.pdf", "%PDF-1.7 x"]] as const) {
    await inside.locator(`#${id}`).click();
    const link = viewer.getByRole("link", { name: `Save ${name}` });
    await link.waitFor();
    const [tab] = await Promise.all([page.context().waitForEvent("page", { timeout: 5_000 }), options ? link.tap() : link.click()]);
    const download = await tab.waitForEvent("download", { timeout: 5_000 });
    assert.deepEqual([download.suggestedFilename(), readFileSync(await download.path(), "utf8")], [name, contents]);
    assert.equal(await tab.getByRole("heading").innerText(), name);
    await tab.close();
  }
  // The page names its file only as the link is pressed, and the press after it saves the new one.
  let csv = "";
  for (const press of [1, 2]) {
    await inside.locator("#late").click();
    const link = viewer.locator(`.page-made a[href]:not([href="${csv}"])`, { hasText: "Save sizes.csv" });
    await link.waitFor();
    csv = (await link.getAttribute("href"))!;
    assert.equal(await (await page.request.get(`${local + csv}/file`)).text(), `press ${press}`);
  }
  // Two files from one press, as libraries that make PDFs offer them.
  await inside.locator("#both").click();
  for (const name of ["one.pdf", "two.pdf"]) await viewer.getByRole("link", { name: `Save ${name}` }).waitFor();
  await inside.locator("#script").click();
  await inside.getByText("By address").waitFor();
  // A form gives the page its submit event, by the button and by Enter, once its fields are right.
  await inside.getByRole("button", { name: "Add" }).click();
  await inside.getByText("Added 8").waitFor();
  await inside.locator("#least").fill("9");
  await inside.locator("#least").press("Enter");
  await inside.getByText("Added 10").waitFor();
  await inside.locator("#least").fill("2");
  await inside.getByRole("button", { name: "Add" }).click();
  await page.waitForTimeout(100);
  assert.equal(await inside.locator("#added").textContent(), "Added 10");
  await inside.locator("#help").evaluate((el: HTMLDialogElement) => el.showModal());
  await inside.getByRole("button", { name: "Done" }).click();
  await inside.getByText("read", { exact: true }).waitFor();
  // Enter in a form without a button, the page's own request, and a box that stops the press.
  await inside.locator("#only").press("Enter");
  await inside.getByText("Sent one", { exact: true }).waitFor();
  await inside.locator("#asks").click();
  await inside.getByText("Sent one", { exact: true }).waitFor();
  await inside.getByRole("button", { name: "In a box" }).click();
  await inside.getByText("Sent boxed-form by its button").waitFor();
  await viewer.getByRole("link", { name: "Save two.pdf" }).evaluate((link) => { link.addEventListener("click", (event) => event.preventDefault(), { once: true }); (link as HTMLElement).click(); });
  await inside.locator("#boxed-file").click();
  await viewer.getByRole("link", { name: "Save box.txt" }).waitFor();
  await inside.locator("#tick").click();
  assert.ok(await inside.locator("#tick").isChecked());
  await inside.locator("#percent").click();
  await inside.getByText("Rest 1 ok").waitFor();
  // A form that the page leaves to the browser goes nowhere, and what was typed stays.
  await inside.getByRole("button", { name: "Send" }).click();
  await inside.locator("#only").fill("still here");
  await page.waitForTimeout(300);
  assert.equal(await inside.locator("#only").inputValue(), "still here");
  assert.equal(page.context().pages().length, 1);
  // A page that reloads itself starts again, and Stop page shows it still.
  await inside.locator("#end").evaluate(() => location.reload());
  await inside.getByText("Ratio 40").waitFor();
  await button("Stop page").click();
  await inside.getByRole("heading", { name: "Gear page" }).waitFor();
  assert.equal(await inside.locator("#ratio").textContent(), "");
  assert.equal(await viewer.locator("iframe").getAttribute("sandbox"), "");
  assert.deepEqual(failures, []);
});

test("a hostile page that runs reaches nothing of this app and nothing outside", { timeout: 60_000 }, async (t) => {
  const { arrived, url } = await outsider(t), hostile = `<h1>Hostile</h1><p id="said"></p><a id="self" href="${url}/self">Self</a><link rel="prefetch" href="${url}/prefetch"><link rel="stylesheet" href="${url}/a.css"><script src="${url}/a.js"></script><iframe src="${url}/frame"></iframe>
    <iframe srcdoc="<script>fetch('${url}/nested').catch(() => {}); location = '${url}/nested-away'</script>"></iframe>
    <script>const said = [], tell = (what) => { said.push(what); document.getElementById('said').textContent = said.join(' '); }, tries = (what, act) => { try { act(); tell(what); } catch { tell('no-' + what); } };
    tries('parent', () => parent.document.title); tries('cookie', () => document.cookie); tries('storage', () => indexedDB.open('x')); tries('top', () => { top.location = '${url}/top'; }); tries('popup', () => window.open('${url}/popup').name);
    alert(1); navigator.sendBeacon('${url}/beacon'); new Image().src = '${url}/img'; fetch('${url}/fetch').catch(() => tell('no-fetch')); fetch('LOCAL/api/sessions').catch(() => tell('no-api')); import('${url}/module.js').catch(() => tell('no-module'));
    try { new WebSocket('${url}/socket'.replace('http', 'ws')); } catch {} try { new EventSource('${url}/events'); } catch {}
    new Worker(URL.createObjectURL(new Blob(["fetch('${url}/worker').catch(() => postMessage(1)); try { importScripts('${url}/import.js') } catch {}"]))).onmessage = () => tell('no-worker-fetch');
    parent.postMessage({ name: 5, file: 'x' }, '*'); parent.postMessage({ page: 'x' }, '*');
    const form = document.createElement('form'); form.action = '${url}/form'; document.body.append(form); form.submit();
    </script>`;
  const { browser, page, card, viewer, failures, local, screen } = await chatWith(t, [{ type: "html", title: "Hostile", bytes: hostile }]);
  await card("Hostile").click();
  const inside = viewer.frameLocator("iframe"), run = viewer.getByRole("button", { name: "Run page" });
  await run.click();
  for (const word of ["no-parent", "no-cookie", "no-storage", "no-top", "no-popup", "no-fetch", "no-api", "no-module", "no-worker-fetch"]) await inside.locator("#said", { hasText: word }).waitFor();
  await page.waitForTimeout(500);
  assert.deepEqual([arrived, page.context().pages().length, await viewer.locator(".page-made").count()], [[], 1, 0]);
  // It may leave its frame for nothing but an address of this app, which then shows in the same empty origin.
  for (const address of [`${url}/away?secret`, `data:text/html,<script>parent.postMessage('ready','*')</script>`, `${local}/`]) {
    const frame = page.frames().find((frame) => frame.parentFrame()?.url().startsWith(local))!;
    await frame.evaluate((address) => { location.href = address; }, address).catch(() => {});
    await page.waitForTimeout(400);
    assert.deepEqual(arrived, [], address);
    assert.equal(await viewer.locator("iframe").evaluate((el: HTMLIFrameElement) => el.contentDocument), null);
    await viewer.getByRole("button", { name: "Stop page" }).click();
    await run.click();
    await inside.locator("#said", { hasText: "no-fetch" }).waitFor();
  }
  // Ways out that a script writes later, each from a fresh start. A request that a policy stops gets no answer.
  const answered: string[] = [];
  page.context().on("response", (response) => { if (response.url().includes("/api/hostile")) answered.push(response.url()); });
  const link = (rel: string) => `document.head.insertAdjacentHTML('beforeend', '<link rel="${rel}" href="${url}/${rel}">')`;
  const form = (action: string, more = "") => `const form = document.createElement('form'); form.action = '${action}'; form.innerHTML = '<input name="secret" value="1">'; ${more} document.body.append(form); form.submit()`;
  for (const act of [link("prefetch"), link("prerender"), link("modulepreload"), link("stylesheet"),
    `document.head.insertAdjacentHTML('beforeend', '<meta http-equiv="refresh" content="0;url=${url}/refresh">')`,
    `const rules = document.createElement('script'); rules.type = 'speculationrules'; rules.text = JSON.stringify({ prefetch: [{ source: 'list', urls: ['${url}/spec'] }], prerender: [{ source: 'list', urls: ['${url}/spec2'] }] }); document.head.append(rules)`,
    form(`${url}/form`), form(`${url}/form`, "form.method = 'post';"), form(`${url}/form`, "form.target = '_top';"), form(`${url}/form`, "form.target = '_blank';"),
    form(`${local}/api/hostile`, "form.method = 'post';"), `fetch('${local}/api/hostile', { method: 'POST', mode: 'no-cors', body: '{}' }).catch(() => {})`, `history.go(-1)`]) {
    await page.frames().find((frame) => frame.parentFrame()?.url().startsWith(local))!.evaluate((act) => { (0, eval)(`{${act}}`); }, act).catch(() => {});
    await page.waitForTimeout(250);
    assert.deepEqual([arrived, answered, page.context().pages().length], [[], [], 1], act);
    await viewer.getByRole("button", { name: "Stop page" }).click();
    await run.click();
    await inside.locator("#said", { hasText: "no-fetch" }).waitFor();
  }
  await viewer.getByRole("button", { name: "Close" }).click();
  assert.ok(await screen.getByText("The files are above.").isVisible());
  assert.deepEqual(failures, []);
  // The same page without the frame does reach the server.
  const control = await browser.newPage();
  control.on("dialog", (dialog) => dialog.dismiss());
  await control.setContent(hostile.replace(/tries\('top'.*?\}\); /, ""));
  await control.waitForTimeout(500);
  assert.ok(["/a.css", "/a.js", "/fetch", "/img", "/frame"].every((path) => arrived.includes(path)), arrived.join(" "));
});

test("a page that offers files without end, or one too large, is stopped at the screen", { timeout: 60_000 }, async (t) => {
  const { page, card, viewer, failures, asked } = await chatWith(t, [{ type: "html", title: "Flood", bytes: `<p>Flood</p><output id="pages"></output><button id="more">More</button><script>
    let pages = 0; addEventListener('message', ({ data }) => { if (data?.page) document.getElementById('pages').textContent = ++pages; });
    setInterval(() => parent.postMessage('ready', '*'), 5);
    const offer = (name, parts) => parent.postMessage({ name, file: new Blob(parts) }, '*');
    offer('huge.bin', Array(1000).fill(new Blob([new Uint8Array(1 << 20)])));
    document.getElementById('more').onclick = () => { for (let n = 1; n <= 30; n++) offer('file ' + n + '.txt', ['x']); };</script>` }]);
  const inside = viewer.frameLocator("iframe"), sent = () => asked.filter((url) => url.endsWith("/api/made")).length;
  await card("Flood").click();
  await viewer.getByRole("button", { name: "Run page" }).click();
  await viewer.getByText("It is larger than 32 MiB.").waitFor();
  assert.equal(sent(), 0);
  await inside.locator("#more").click();
  await viewer.getByText("The page made more than 4 files.").waitFor();
  await viewer.getByRole("link", { name: "Save file 4.txt" }).waitFor();
  await inside.locator("#more").click();
  await page.waitForTimeout(2_500);
  assert.deepEqual([sent(), await viewer.locator(".page-made a").count()], [4, 4]);
  assert.ok(Number(await inside.locator("#pages").textContent()) <= 6, "the page is sent at most once a second");
  // Save makes room for more.
  const [tab] = await Promise.all([page.context().waitForEvent("page"), viewer.getByRole("link", { name: "Save file 1.txt" }).click()]);
  await tab.close();
  await inside.locator("#more").click();
  await viewer.getByText("The page made more than 4 files.").waitFor();
  await page.waitForTimeout(500);
  assert.equal(sent(), 8);
  assert.deepEqual(failures, []);
});

test("a hostile PDF only draws: no script, link, form or outside file, and a huge or broken one is contained", { timeout: 60_000 }, async (t) => {
  const { arrived, url } = await outsider(t);
  const js = `/OpenAction<</S/JavaScript/JS(app.alert\\('ran'\\);app.launchURL\\('${url}/js'\\))>>`;
  const annotations = `/Annots[<</Type/Annot/Subtype/Link/Rect[0 0 612 792]/A<</S/URI/URI(${url}/link)>>>>]`;
  const { page, card, viewer, failures, frame, local, asked } = await chatWith(t, [{ bytes: pdf({ extra: js, annotations }), type: "pdf", title: "Hostile" },
    { bytes: pdf({ box: "0 0 200000 200000" }), type: "pdf", title: "Huge" }, { bytes: pdf({ box: "0 0 20 900000" }), type: "pdf", title: "Tall" },
    { bytes: ENDLESS, type: "pdf", title: "Endless" },
    { bytes: Buffer.from(pdf({ pages: 3 }).toString("latin1").replace("6 0 obj<</Type/Page/", "6 0 obj<</Type/Nope/").replace("6 0 R 8 0 R", "999 0 R 8 0 R"), "latin1"), type: "pdf", title: "Partly" },
    { bytes: pdf({ annotations: `/UserUnit 1${"0".repeat(308)}` }), type: "pdf", title: "Infinite" },
    { bytes: Buffer.from("%PDF-1.7\nnothing that a PDF holds"), type: "pdf", title: "Broken" }]);
  await card("Hostile").click();
  await viewer.locator(".sheet canvas").waitFor();
  await viewer.locator(".sheet").click();
  assert.equal(await viewer.locator("a, input, iframe, .sheet-drawing :not(canvas)").count(), 0);
  await viewer.getByRole("button", { name: "Close" }).click();
  for (const title of ["Huge", "Tall"]) {
    await card(title).click();
    await viewer.locator(".sheet canvas").waitFor();
    const sizes = await frame.evaluate(() => Array.from(document.querySelectorAll<HTMLCanvasElement>(".sheet canvas"), (el) => [el.width, el.height]));
    for (const [width, height] of sizes) assert.ok(width * height <= 16_000_000 && Math.max(width, height) <= 16_384, `${title}: ${width}x${height}`);
    await viewer.getByRole("button", { name: "Close" }).click();
  }
  await card("Endless").click();
  await viewer.getByText("more than 2,000 pages").waitFor();
  await viewer.getByRole("button", { name: "Close" }).click();
  // A broken page says so in its place, and the others open.
  await card("Partly").click();
  await viewer.getByText("Page 2 could not be drawn.").waitFor();
  await viewer.locator(".sheet canvas").first().waitFor();
  await viewer.getByRole("button", { name: "Close" }).click();
  await card("Infinite").click();
  await viewer.getByText("This PDF could not be read.").waitFor();
  await viewer.getByRole("button", { name: "Close" }).click();
  await card("Broken").click();
  await viewer.getByText("This PDF could not be read.").waitFor();
  await page.waitForTimeout(300);
  assert.deepEqual([arrived, failures], [[], []]);
  // The worker's own policy, which it takes from its file.
  const worker = asked.find((url) => /pdf-[^/]+\/worker\.js$/.test(url))!;
  assert.ok(worker.startsWith(local));
  assert.equal((await page.request.get(worker)).headers()["content-security-policy"], "default-src 'none'; script-src 'self'");
});

test("a long PDF on a phone holds canvases for the pages near the view only, and zooms by two fingers and buttons", { timeout: 90_000 }, async (t) => {
  const { page, card, viewer, frame, failures } = await chatWith(t, [{ bytes: pdf({ pages: 99, padding: 16_000_000 }), type: "pdf", title: "Report" }], PHONE);
  await card("Report").tap();
  await viewer.locator(".sheet canvas").first().waitFor();
  assert.equal(await viewer.locator(".sheet").count(), 99);
  await viewer.getByText("Page 1 of 99").waitFor();
  const held = () => frame.evaluate(() => { const all = [...document.querySelectorAll<HTMLCanvasElement>(".sheet canvas")]; return { count: all.length, pixels: all.reduce((sum, el) => sum + el.width * el.height, 0) }; });
  let most = { count: 0, pixels: 0 };
  for (const part of [.2, .4, .6, .8, 1, .5]) {
    await viewer.locator(".pages-area").evaluate((el, part) => { el.scrollTop = el.scrollHeight * part; }, part);
    await page.waitForTimeout(350);
    const now = await held();
    if (now.count > most.count) most = now;
    assert.ok(now.count >= 1 && now.count <= 6, `${now.count} canvases at ${part}`);
  }
  t.diagnostic(`At most ${most.count} canvases of 99 pages, ${Math.round(most.pixels * 4 / 1e6)} MB`);

  const area = viewer.locator(".pages-area"), width = () => viewer.locator(".sheet").first().evaluate((el) => el.getBoundingClientRect().width);
  const fitted = await width();
  assert.ok(fitted <= 390 && fitted > 340);
  // Two fingers move apart around a point, which stays under them.
  const under = () => frame.evaluate(() => { const el = document.elementFromPoint(195, 400)!.closest(".sheet")!, box = el.getBoundingClientRect();
    return { page: [...el.parentElement!.children].indexOf(el), y: (400 - box.top) / box.height }; });
  const before = await under(), fingers = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", apart?: number) => fingers.send("Input.dispatchTouchEvent", { type, touchPoints: apart === undefined ? [] : [{ x: 195 - apart, y: 400, id: 0 }, { x: 195 + apart, y: 400, id: 1 }] });
  await touch("touchStart", 40);
  for (const apart of [50, 60, 70, 80]) await touch("touchMove", apart);
  await touch("touchEnd");
  assert.ok(Math.abs(await width() / fitted - 2) < .1, `zoomed ${await width() / fitted}`);
  const after = await under();
  assert.equal(after.page, before.page);
  assert.ok(Math.abs(after.y - before.y) < .02, `${before.y} -> ${after.y}`);
  await page.waitForTimeout(500);
  assert.ok((await held()).pixels <= 6 * 16_000_000);
  await viewer.getByRole("button", { name: "Fit" }).tap();
  assert.equal(await width(), fitted);
  await viewer.getByRole("button", { name: "Zoom in" }).tap();
  assert.ok(await width() > fitted);
  await viewer.getByRole("button", { name: "Fit" }).tap();
  // Turned on its side, the phone still shows the page that was being read.
  await area.evaluate((el) => { const sheet = el.children[49]!; el.scrollTop += sheet.getBoundingClientRect().top - el.getBoundingClientRect().top + 40; });
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(300);
  assert.equal(await area.evaluate((el) => { const top = el.getBoundingClientRect().top + 1; return [...el.children].findIndex((sheet) => sheet.getBoundingClientRect().bottom > top); }), 49);
  await viewer.getByRole("button", { name: "Close" }).tap();
  await viewer.waitFor({ state: "detached" });
  assert.deepEqual(failures, []);
});

test("Asian text without its font and a fax-coded scan are drawn, a password is named, and the wheel scrolls", { timeout: 60_000 }, async (t) => {
  // The scan is 8 by 8 pixels of CCITT G4, all black.
  const scan = "q 612 0 0 792 0 0 cm BI /W 8 /H 8 /BPC 1 /CS /G /F /CCF /DP <</K -1 /Columns 8 /Rows 8 /BlackIs1 true>> ID \xff\x00\x10\x01 EI Q";
  const { page, card, viewer, frame } = await chatWith(t, [{ bytes: pdf({ content: "BT /F2 200 Tf 60 400 Td <C4E3BAC3> Tj ET" }), type: "pdf", title: "Asian" }, { bytes: pdf({ content: scan }), type: "pdf", title: "Scan" },
    { bytes: pdf({ trailer: `/ID[<${"00".repeat(16)}><${"00".repeat(16)}>]/Encrypt<</Filter/Standard/V 1/R 2/O<${"11".repeat(32)}>/U<${"22".repeat(32)}>/P -4>>` }), type: "pdf", title: "Locked" },
    { bytes: pdf({ pages: 5 }), type: "pdf", title: "Long" }]);
  const ink = () => frame.evaluate(() => { const canvas = document.querySelector<HTMLCanvasElement>(".sheet canvas")!, { data } = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height);
    let dark = 0; for (let at = 0; at < data.length; at += 4) if (data[at]! < 100) dark++; return dark / (data.length / 4); });
  for (const [title, least] of [["Asian", .01], ["Scan", .9]] as const) {
    await card(title).click();
    await viewer.locator(".sheet canvas").waitFor();
    assert.ok(await ink() > least, `${title}: ${await ink()}`);
    await viewer.getByRole("button", { name: "Close" }).click();
  }
  await card("Locked").click();
  await viewer.getByText("This PDF needs a password").waitFor();
  await viewer.getByRole("button", { name: "Close" }).click();

  await card("Long").click();
  await viewer.locator(".sheet canvas").first().waitFor();
  const at = () => viewer.locator(".pages-area").evaluate((el) => ({ top: el.scrollTop, width: el.firstElementChild!.getBoundingClientRect().width }));
  const before = await at();
  await page.mouse.move(600, 500);
  await page.mouse.wheel(0, 300);
  await page.waitForTimeout(300);
  const scrolled = await at();
  assert.ok(scrolled.top > before.top && scrolled.width === before.width);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0, -100);
  await page.keyboard.up("Control");
  await page.waitForTimeout(300);
  assert.ok((await at()).width > before.width);
});

for (const [name, options] of Object.entries({ computer: { viewport: { width: 1440, height: 900 } }, phone: PHONE }))
  test(`a question's file opens from its card in the graph, and closing keeps the answer begun (${name})`, { timeout: 60_000 }, async (t) => {
    const s = await graphScene(t, options), { page } = s, folder = join(s.dir, "mailbox", "files"), file = randomUUID();
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, file), "# Two formats", { mode: 0o600 });
    s.db.prepare("INSERT INTO session_files VALUES (?, ?, ?, ?, 'Both formats', 'formats.md', 'markdown', 13, NULL, NULL)").run(file, s.sides.asks, s.question, Date.now());
    await s.openGraph();
    await s.node("Read the new export format").click();
    const card = page.locator(".waiting-card", { hasText: "Should a file without a version" }), viewer = page.locator(".file-viewer");
    await card.getByRole("button", { name: "Other answer" }).click();
    await card.getByRole("textbox", { name: "Your answer" }).fill("Refuse it, because");
    await card.locator(".shown-file", { hasText: "Both formats" }).click();
    await viewer.getByRole("heading", { name: "Two formats" }).waitFor();
    assert.match(await viewer.locator("header").innerText(), /From Read the new export format/);
    await page.keyboard.press("Escape");
    await viewer.waitFor({ state: "detached" });
    assert.equal(await card.getByRole("textbox", { name: "Your answer" }).inputValue(), "Refuse it, because");
    // A newer file moves the buttons below it, so a press on its way to Send answer lands on nothing for a moment.
    const list = page.locator(".waiting-list", { has: card }), resting = () => list.evaluate((el) => (el as HTMLElement).style.pointerEvents);
    assert.equal(await resting(), "");
    const newer = randomUUID();
    writeFileSync(join(folder, newer), "# Three formats", { mode: 0o600 });
    s.db.prepare("INSERT INTO session_files VALUES (?, ?, ?, ?, 'A third format', 'third.md', 'markdown', 15, NULL, NULL)").run(newer, s.sides.asks, s.question, Date.now());
    await page.evaluate(() => { new MutationObserver((_, observer) => { if (document.querySelectorAll(".waiting-card .shown-file").length < 2) return; observer.disconnect();
      setTimeout(() => { (window as any).rested = document.querySelector<HTMLElement>(".waiting-list:has(.shown-file)")!.style.pointerEvents; }, 50); }).observe(document.body, { childList: true, subtree: true }); });
    await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
    await card.locator(".shown-file", { hasText: "A third format" }).waitFor({ timeout: 15_000 });
    await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => (window as any).rested), "none");
    assert.equal(await card.getByRole("textbox", { name: "Your answer" }).inputValue(), "Refuse it, because");
    assert.deepEqual(s.failures, []);
  });

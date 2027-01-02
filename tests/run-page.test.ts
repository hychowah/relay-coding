// The document a page runs in, and the files it makes. What the browser lets a running page do is in tests/browser/file-viewer.test.ts.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { pageFileName, pageFiles } from "../src/run-page.ts";
import { parent, setup } from "./fixture.ts";

test("the run document has an origin of its own, loads nothing, and only the screen and Relay may frame it", async (t) => {
  const { request } = await setup(t), answer = await request("/run"), policy = answer.headers.get("Content-Security-Policy")!;
  const rules = Object.fromEntries(policy.split("; ").map((rule) => [rule.split(" ")[0], rule.split(" ").slice(1).join(" ")]));
  assert.equal(rules.sandbox, "allow-scripts");
  assert.equal(rules["default-src"], "'none'");
  assert.equal(rules["frame-ancestors"], `'self' ${parent}`);
  for (const [name, sources] of Object.entries(rules)) if (name.endsWith("-src")) assert.match(sources, /^(?:'none'|(?:'unsafe-(?:inline|eval)' )*data: blob:)$/, name);
  assert.match(answer.headers.get("Content-Type")!, /^text\/html/);
});

test("a file a page made is saved by its id as an attachment, and only the last four are kept", async (t) => {
  const { request, post } = await setup(t);
  const keep = (filename: unknown, content: unknown = Buffer.from("<script>1</script>").toString("base64")) => post("/api/made", { files: [{ filename, content }] });
  const first = await (await keep("../it's <b>\u202e(1) é.html")).json();
  assert.equal(first.name, "it's b(1) é.html");
  // Relay opens the tab by itself.
  const tab = await request(`/made/${first.id}`, { headers: { "Sec-Fetch-Site": "none" } }), shown = await tab.text();
  assert.match(tab.headers.get("Content-Security-Policy")!, /^default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'/);
  assert.match(shown, /<h1>it&#39;s b\(1\) é\.html<\/h1>/);
  assert.ok(shown.includes(`content="0;url=/made/${first.id}/file"`));
  const answer = await request(`/made/${first.id}/file`, { headers: { "Sec-Fetch-Site": "none" } });
  assert.deepEqual([answer.status, ...["Content-Type", "Content-Disposition", "Content-Security-Policy", "X-Content-Type-Options", "Cache-Control"].map((name) => answer.headers.get(name))],
    [200, "application/octet-stream", "attachment; filename*=UTF-8''it%27s%20b%281%29%20%C3%A9.html", "default-src 'none'; sandbox", "nosniff", "no-store"]);
  assert.equal(await answer.text(), "<script>1</script>");
  for (let n = 0; n < 4; n++) assert.equal((await keep(`${n}.pdf`)).status, 200);
  for (const path of ["", "/file"]) assert.equal((await request(`/made/${first.id}${path}`)).status, 404);
  assert.equal((await request(`/made/${randomUUID()}`)).status, 404);
  assert.equal((await keep(1)).status, 400);
  assert.equal((await post("/api/made", {})).status, 400);
  assert.equal((await keep("big.pdf", Buffer.alloc(32 * 1024 * 1024 + 1).toString("base64"))).status, 413);
  assert.equal((await request("/api/made", { method: "POST", headers: { "Content-Type": "application/json", "Sec-Fetch-Site": "cross-site" }, body: "{}" })).status, 403);
});

test("a file a page made goes after ten minutes", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const files = pageFiles(), id = files.keep("a.pdf", Buffer.from("x"));
  t.mock.timers.tick(10 * 60_000 - 1);
  assert.equal(files.get(id)?.name, "a.pdf");
  t.mock.timers.tick(1);
  assert.equal(files.get(id), undefined);
});

test("a name from a page is one plain file name", () => {
  for (const [given, name] of [["a/b\\c.dxf", "c.dxf"], ["", "file"], ["..", "file"], [".bashrc", "bashrc"], ["a\r\nb.pdf", "ab.pdf"], ["x\ud800.pdf", "x.pdf"]] as const) assert.equal(pageFileName(given), name);
  const long = pageFileName("😀".repeat(500) + ".pdf");
  assert.ok(long.endsWith("😀.pdf") && [...long].length === 120);
  encodeURIComponent(long);
});

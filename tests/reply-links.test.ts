// What a link in a drawn reply becomes: a web link, a file's control, or its label. Nothing leads to this app itself.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

// The screen's own modules, with a stand-in for Preact that hands back what a component draws.
const { outputFiles } = await build({ stdin: { contents: "export { Markdown } from './src/view/ui.js'; export { pathIn } from './src/view/reply.js';", resolveDir: resolve(".") },
  bundle: true, write: false, format: "esm", logLevel: "silent", define: { "history.state": "null" },
  plugins: [{ name: "screen", setup(plugin) {
    plugin.onResolve({ filter: /file-viewer\.js$/ }, () => ({ path: "./file-viewer.js", external: true }));
    plugin.onResolve({ filter: /markdown-it\.js$/ }, () => ({ path: resolve("node_modules/markdown-it/index.mjs") }));
    plugin.onResolve({ filter: /preact\.js$/ }, () => ({ path: "preact", namespace: "drawn" }));
    plugin.onLoad({ filter: /.*/, namespace: "drawn" }, () => ({ contents: "const no = () => {}; export const html = (_, ...values) => values, useMemo = (make) => make(), render = no, useState = no, useEffect = no, useLayoutEffect = no, useRef = no;" }));
  } }] });
Object.assign(globalThis, { location: { host: "coding.example.test" }, document: { querySelector: () => ({ content: "127.0.0.1:3263 localhost:3263 coding.example.test" }) } });
const { Markdown, pathIn } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0]!.text).toString("base64")}`);
const FOLDER = "/srv/example/my repo", files = { at: (href: string) => pathIn(FOLDER, href), open() {} };
const drawn = (text: string, given: object | null = files): string => Markdown({ text, files: given ?? undefined }).at(-1).__html.trim().replace(/^<p>|<\/p>$/g, "");

test("an address names a file of the session's folder, as agents write it, or nothing", () => {
  const cases: [string, string, number?][] = [["private/x.pdf", "private/x.pdf"], ["./a.md", "a.md"], ["docs/../a.md", "a.md"], ["a%20b/%C3%A9%23.pdf", "a b/é#.pdf"], ["Makefile", "Makefile"], [".env.example", ".env.example"],
    ["/srv/example/my%20repo/src/a.ts", "src/a.ts"], ["file:///srv/example/my%20repo/src/a.ts#L7", "src/a.ts", 7], ["../my%20repo/a.ts", "a.ts"],
    ["src/a.ts:42", "src/a.ts", 42], ["a.ts:42", "a.ts", 42], ["src/a.ts:42:7", "src/a.ts", 42], ["src/a.ts:42-50", "src/a.ts", 42], ["src/a.ts#L42", "src/a.ts", 42], ["src/a.ts#L42-L50", "src/a.ts", 42], ["docs/a.md#section", "docs/a.md"],
    ["src/Makefile:3", "src/Makefile", 3], ["100%25.md", "100%.md"], ["constructor", "constructor"]];
  for (const [href, path, line] of cases) assert.deepEqual(pathIn(FOLDER, href), line ? { path, line } : { path }, href);
  for (const href of ["", "#top", "?a=1", "a.md?raw=1", "//host/a.md", "/", ".", "..", "../a.md", "src/../../a.md", "%2e%2e/a.md", "/etc/passwd", "/srv/example/my%20repo", "/srv/example/my%20repository/a.md", "/api/sessions", "/_relay/view", "file:///etc/passwd",
    "file://host/srv/example/my%20repo/a.md", "src/", "~/a.md", "a%5Cb.md", "a%00.md", "100%.md", "tel:5551234", "localhost:3000", "vscode://file/a.ts:3", "javascript:alert(1)", "C:/a.md", ".git/config", "private/.GIT/config", "a.zip", "out/report.XLSX", "clip.mp4"])
    assert.equal(pathIn(FOLDER, href), undefined, href);
  assert.deepEqual(pathIn("/", "/srv/a.md"), { path: "srv/a.md" });
});

test("web and mail links stay links, a file is a control, and anything else is its label", () => {
  for (const href of ["https://example.org/a?b#c", "http://localhost:3000/x", "HTTP://EXAMPLE.org/", "mailto:a@example.org"])
    assert.match(drawn(`[label](${href})`), /^<a href="[^"]+" target="_blank" rel="noopener noreferrer">label<\/a>$/, href);
  assert.match(drawn("See https://example.org/x."), /<a href="https:\/\/example\.org\/x" target="_blank"/);
  assert.equal(drawn("[The **plan**](docs/plan.md:3)"), '<span role="button" tabindex="0" class="file-link" title="docs/plan.md" data-path="docs/plan.md" data-line="3">The <strong>plan</strong></span>');
  assert.equal(drawn("[x](a%20%22b%22%20%3Ci%3E&.md)"), '<span role="button" tabindex="0" class="file-link" title="a &quot;b&quot; &lt;i&gt;&amp;.md" data-path="a &quot;b&quot; &lt;i&gt;&amp;.md" data-line="">x</span>');
  for (const address of ["<my drawings/plan 1.pdf>", "my%20drawings/plan%201.pdf", "my drawings/plan 1.pdf"])
    assert.match(drawn(`See [the **plan**](${address}).`), /^See <span [^>]*data-path="my drawings\/plan 1\.pdf"[^>]*>the <strong>plan<\/strong><\/span>\.$/, address);
  for (const text of ["[1](see the notes)", "[1](../other notes.txt)", "[1](see x.zip)"]) assert.equal(drawn(text), text);
  assert.equal(drawn("[docs/plan.md](docs/plan.md)", null), "docs/plan.md", "a document, or a session with no folder here");
  for (const [address, path] of [["my report (1).pdf", "my report (1).pdf"], ["my drawing #1.pdf", "my drawing #1.pdf"], ["my notes.md#part", "my notes.md"]])
    assert.ok(drawn(`[x](${address})`).includes(` data-path="${path}" `), address);
  for (const text of ["src/a.ts:42 and private/x.pdf", "`src/a.ts`"]) assert.doesNotMatch(drawn(text), /file-link|<a/, text);
});

test("an address inside a label is part of that label, and every link closes", () => {
  const file = (path: string, label: string) => `<span role="button" tabindex="0" class="file-link" title="${path}" data-path="${path}" data-line="">${label}</span>`;
  assert.equal(drawn("[<https://example.org/a>](https://example.org/b) rest"), '<a href="https://example.org/b" target="_blank" rel="noopener noreferrer">https://example.org/a</a> rest');
  assert.equal(drawn("[see <https://example.org/a> here](a.md) rest"), `${file("a.md", "see https://example.org/a here")} rest`);
  assert.equal(drawn("[see <https://example.org/a> here](my a.md) rest"), `${file("my a.md", "see https://example.org/a here")} rest`);
  assert.equal(drawn("[see <https://example.org/a> here](x.zip) rest"), 'see <a href="https://example.org/a" target="_blank" rel="noopener noreferrer">https://example.org/a</a> here rest');
  assert.equal(drawn("[a [b](x.zip) d](my file.pdf) [c](a.md)"), `[a b d](my file.pdf) ${file("a.md", "c")}`);
});

test("a hostile address does not hold the screen", () => {
  const start = performance.now();
  for (const run of [".", ":", ":1", "/", "#", "(", "()", "a "]) drawn(`[x](${run.repeat(100_000 / run.length)}) [y](${run.repeat(900 / run.length)} b.md)`);
  assert.ok(performance.now() - start < 2_000);
});

test("nothing drawn leads to this app's own address or loads anything", () => {
  const addresses = ["//coding.example.test/api/sessions", "//host/x", "?token=1", "#top", "/api/sessions", "/_relay/view?token=1", "/view/main.js", "https:api/sessions", "http:/api/sessions", "http:\\\\coding.example.test/x", "https://coding.example.test/_relay/private/x.pdf",
    "http://localhost:3263/_relay/private/x.pdf", "http://127.0.0.1:3263/", "http://user@127.0.0.1:3263/", "http://LOCALHOST:3263/", "https://coding.example.test:443/", "http://", "ftp://coding.example.test/x", "relay:x", "blob:https://coding.example.test/x", "about:blank", "javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "../../x", "x.zip"];
  for (const address of addresses) {
    for (const text of [`[label](${address})`, `[label](<${address}>)`, `[label][r]\n\n[r]: ${address}`, `<${address}>`, `${address}`, `![label](${address})`, `[![label](${address})](${address})`])
      for (const given of [files, null]) assert.doesNotMatch(drawn(text, given), /<(?!\/?p>)/, text);
  }
  assert.equal(drawn("![Chart](out/chart.png) ![Badge](https://example.org/b.png)"), "Chart Badge");
});

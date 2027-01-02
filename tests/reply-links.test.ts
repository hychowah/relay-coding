// What a link in a drawn reply becomes: a web link, a file's control, or its label. Nothing leads to this app itself.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { test } from "node:test";
import { build } from "esbuild";

// The screen's own modules, with a stand-in for Preact that hands back what a component draws.
const { outputFiles } = await build({ stdin: { contents: "export { Markdown } from './src/view/ui.js'; export { linkedFile, writtenFile } from './src/view/reply.js';", resolveDir: resolve(".") },
  bundle: true, write: false, format: "esm", logLevel: "silent", define: { "history.state": "null" },
  plugins: [{ name: "screen", setup(plugin) {
    plugin.onResolve({ filter: /file-viewer\.js$/ }, () => ({ path: "./file-viewer.js", external: true }));
    plugin.onResolve({ filter: /markdown-it\.js$/ }, () => ({ path: resolve("node_modules/markdown-it/index.mjs") }));
    plugin.onResolve({ filter: /preact\.js$/ }, () => ({ path: "preact", namespace: "drawn" }));
    plugin.onLoad({ filter: /.*/, namespace: "drawn" }, () => ({ contents: "const no = () => {}; export const html = (_, ...values) => values, useMemo = (make) => make(), render = no, useState = no, useEffect = no, useLayoutEffect = no, useRef = no;" }));
  } }] });
Object.assign(globalThis, { location: { host: "coding.example.test" }, document: { querySelector: () => ({ content: "127.0.0.1:3263 localhost:3263 coding.example.test" }) } });
const { Markdown, linkedFile, writtenFile } = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0]!.text).toString("base64")}`);
const FOLDER = "/srv/example/my repo", files = { linked: (href: string) => linkedFile(FOLDER, href), written: (text: string) => writtenFile(FOLDER, text), open() {} };
const drawn = (text: string, given: object | null = files): string => Markdown({ text, files: given ?? undefined }).at(-1).__html.trim().replace(/^<p>|<\/p>$/g, "");

test("an address names a file of the session's folder, as agents write it, or nothing", () => {
  const cases: [string, string, number?][] = [["private/x.pdf", "private/x.pdf"], ["./a.md", "a.md"], ["docs/../a.md", "a.md"], ["a%20b/%C3%A9%23.pdf", "a b/é#.pdf"], ["Makefile", "Makefile"], [".env.example", ".env.example"],
    ["/srv/example/my%20repo/src/a.ts", "src/a.ts"], ["file:///srv/example/my%20repo/src/a.ts#L7", "src/a.ts", 7], ["../my%20repo/a.ts", "a.ts"],
    ["src/a.ts:42", "src/a.ts", 42], ["a.ts:42", "a.ts", 42], ["src/a.ts:42:7", "src/a.ts", 42], ["src/a.ts:42-50", "src/a.ts", 42], ["src/a.ts#L42", "src/a.ts", 42], ["src/a.ts#L42-L50", "src/a.ts", 42], ["docs/a.md#section", "docs/a.md"],
    ["src/Makefile:3", "src/Makefile", 3], ["100%25.md", "100%.md"], ["constructor", "constructor"],
    ["%5Cwsl.localhost%5CUbuntu%5Csrv%5Cexample%5Cmy%20repo%5Csrc%5Ca.ts:42", "src/a.ts", 42], ["file://wsl.localhost/Ubuntu/srv/example/my%20repo/a.md#L7", "a.md", 7], ["file://wsl$/Debian/srv/example/my%20repo/a.md", "a.md"], ["//wsl.localhost/Ubuntu/srv/example/my%20repo/a.md", "a.md"]];
  for (const [href, path, line] of cases) assert.deepEqual(linkedFile(FOLDER, href), line ? { path, line } : { path }, href);
  for (const href of ["", "#top", "?a=1", "a.md?raw=1", "//host/a.md", "/", ".", "..", "../a.md", "src/../../a.md", "%2e%2e/a.md", "/etc/passwd", "/srv/example/my%20repo", "/srv/example/my%20repository/a.md", "/api/sessions", "/_relay/view", "file:///etc/passwd",
    "file://host/srv/example/my%20repo/a.md", "src/", "~/a.md", "a%5Cb.md", "a%00.md", "100%.md", "tel:5551234", "localhost:3000", "vscode://file/a.ts:3", "javascript:alert(1)", "C:/a.md", ".git/config", "private/.GIT/config", "a.zip", "out/report.XLSX", "clip.mp4",
    "%5C%5Cwsl.localhost%5CUbuntu%5Cetc%5Cpasswd", "file://wsl.localhost/Ubuntu/srv/example/my%20repo/../a.md", "//wsl.localhost/Ubuntu", "file://wsl.localhost.example.org/Ubuntu/srv/example/my%20repo/a.md"])
    assert.equal(linkedFile(FOLDER, href), undefined, href);
  assert.deepEqual(linkedFile("/", "/srv/a.md"), { path: "srv/a.md" });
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
});

const control = (path: string, label: string, line = "") => `<span role="button" tabindex="0" class="file-link" title="${path}" data-path="${path}" data-line="${line}">${label}</span>`;

test("a path that is no link is a control when it plainly names a file of the folder", () => {
  const WINDOWS = String.raw`\\wsl.localhost\Ubuntu\srv\example\my repo\private\_old.v2\.kept\Gear-Page.html`;
  assert.equal(drawn(`Open this:\n\n\`${WINDOWS}\``), `<p>Open this:</p>\n<p>${control("private/_old.v2/.kept/Gear-Page.html", `<code>${WINDOWS}</code>`)}`.slice(3));
  for (const [text, path, line] of [["src/a.ts", "src/a.ts"], ["./src/a.ts:42", "src/a.ts", 42], ["src/a.ts:42-50", "src/a.ts", 42], ["/srv/example/my repo/my drawing (1).pdf", "my drawing (1).pdf"], ["100%/a%20b.md", "100%/a%20b.md"], ["/srv/example/my repo/Report - final.pdf", "Report - final.pdf"],
    [String.raw`\\wsl$\Debian\srv\example\my repo\a.md`, "a.md"], ["//wsl.localhost/Ubuntu/srv/example/my repo/a.md", "a.md"]] as [string, string, number?][])
    assert.deepEqual(writtenFile(FOLDER, text), line ? { path, line } : { path }, text);
  for (const text of ["npm test", "state.design", "foo.md", "origin/main", "src/", "src/**/*.ts", "src/<name>.ts", "src/{a,b}.ts", "node src/a.ts", "and/or", "a=b/c.ts", "/srv/example/my repo/a.sh /srv/example/my repo/b.md", "/srv/example/my repo/build.sh --out a.md", "/srv/example/my repo/build.sh -o a.md", "cat src/a.ts | wc", "https://example.org/a.html",
    "/etc/hosts.conf", "../a.md", ".git/a.md", "out/x.zip", "1/2.5", String.raw`\\wsl.localhost\Ubuntu\etc\a.md`, String.raw`C:\srv\a.md`, `a/${"b".repeat(5000)}.md`])
    assert.equal(writtenFile(FOLDER, text), undefined, text);
});

test("in a sentence only an absolute path is a control, without what ends the sentence, and a label stays one control", () => {
  const folder = "/srv/repo", files = { linked: (href: string) => linkedFile(folder, href), written: (text: string) => writtenFile(folder, text), open() {} };
  assert.equal(drawn("See src/a.ts:42 and private/x.pdf", files), "See src/a.ts:42 and private/x.pdf");
  assert.equal(drawn("It is in (/srv/repo/a_b/c.md:3), <b>.", files), `It is in (${control("a_b/c.md", "/srv/repo/a_b/c.md:3", "3")}), &lt;b&gt;.`);
  const shown = String.raw`\\wsl.localhost\Ubuntu\srv\repo\.out\_a_\x.html`;
  assert.equal(drawn(`Open ${shown}.`, files), `Open ${control(".out/_a_/x.html", shown)}.`);
  for (const name of ["NOTES.md", "src\\run.py"]) {
    const path = String.raw`\\wsl.localhost\Ubuntu\srv\repo` + "\\" + name;
    assert.equal(drawn(`Open ${path} now`, files), `Open ${control(name.replace("\\", "/"), path)} now`, "a name that looks like a web address");
    assert.equal(drawn(`Open ${path.replaceAll("\\", "\\\\")} now`, files), `Open ${control(name.replace("\\", "/"), path)} now`, "escaped for Markdown");
  }
  assert.equal(drawn("Open /srv/repo/NOTES.md now", files), `Open ${control("NOTES.md", "/srv/repo/NOTES.md")} now`);
  assert.equal(drawn("```\n/srv/repo/a.md\n```", files), control("a.md", "<pre><code>/srv/repo/a.md\n</code></pre>\n"));
  assert.doesNotMatch(drawn("```\ncat /srv/repo/a.md\n```", files), /file-link/);
  assert.equal(drawn("[`src/a.ts` or /srv/repo/b.md](c.md)", files), control("c.md", "<code>src/a.ts</code> or /srv/repo/b.md"));
  assert.doesNotMatch(drawn("[`src/a.ts`](../elsewhere.md)", files), /file-link/, "a link out of the folder opens nothing in it");
  assert.doesNotMatch(drawn("`src/a.ts` /srv/repo/a.md", null), /file-link/);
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
  for (const run of [".", ":", ":1", "/", "#", "(", "()", "a "]) drawn(`[x](${run.repeat(100_000 / run.length)}) [y](${run.repeat(900 / run.length)} b.md) \`${run.repeat(100_000 / run.length)}.md\``);
  for (const run of ["/", "/.", "/)", "\\\\wsl", "(/a.b) ", "\\\\wsl$\\a\\ "]) drawn(run.repeat(100_000 / run.length));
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

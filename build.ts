// Bundles the screen into the ignored build/view; rebuild after screen changes.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const out = resolve(here, "build");

/**
 * build/view is the screen as the browser loads it. File names carry a hash of their contents, so browsers may keep
 * them forever. Code reached through `import()` loads only when that part of the screen is shown. manifest.json
 * `{entry, preload, stylesheets, frameScriptHash}` names what /_relay/view loads, and its hash is the screen's version. A screen
 * module imports a library by a local name, such as `./preact.js`, which resolves through LIBRARIES; `./code-library.js`
 * is the read-only code view's CodeMirror, with no remote scripts or editor services.
 */
const view = resolve(out, "view");
// HTML normalizes line endings. Feed one literal to the bundle and its CSP hash to both policies.
const frameScript = readFileSync(resolve(here, "src/view/design-frame.js"), "utf8").replace(/\r\n?/g, "\n");
if (/<\/script|<!--/i.test(frameScript)) throw new Error("The design frame script contains unsafe inline script markup.");
const frameScriptHash = "sha256-" + createHash("sha256").update(frameScript).digest("base64");
const LIBRARIES: Record<string, string> = {
  "preact": "htm/preact/standalone.module.js",
  "markdown-it": "markdown-it/index.mjs",
  "xterm": "@xterm/xterm/lib/xterm.mjs",
  "addon-fit": "@xterm/addon-fit/lib/addon-fit.mjs",
  "pdfjs": "pdfjs-dist/legacy/build/pdf.min.mjs",
};
// What pdf.js asks for by name while it reads a PDF: its worker, the maps that Asian text needs when its font is not in
// the file, and the decoders of scanned pages, as JavaScript, because the screen's policy runs no WebAssembly. They sit
// in one folder named by a hash of them all. Without a map or a decoder, pdf.js leaves that text or picture out.
// Its standard fonts are not here: the policy loads no font, and the device's own stand in.
const pdfPackage = resolve(here, "node_modules/pdfjs-dist");
const pdfFiles: [name: string, from: string][] = [["worker.js", "legacy/build/pdf.worker.min.mjs"],
  ...["jbig2_nowasm_fallback.js", "openjpeg_nowasm_fallback.js"].map((name): [string, string] => [name, `wasm/${name}`]),
  ...readdirSync(resolve(pdfPackage, "cmaps")).filter((name) => name.endsWith(".bcmap")).sort().map((name): [string, string] => [name, `cmaps/${name}`])];
const pdfHash = createHash("sha256");
for (const [name, from] of pdfFiles) pdfHash.update(name).update(readFileSync(resolve(pdfPackage, from)));
const pdfFolder = `pdf-${pdfHash.digest("hex").slice(0, 12)}`;
const CODE_LIBRARY = `
  export { EditorState } from '@codemirror/state';
  export { EditorView, keymap, lineNumbers, highlightActiveLine, highlightActiveLineGutter } from '@codemirror/view';
  export { syntaxHighlighting, HighlightStyle } from '@codemirror/language';
  export { standardKeymap } from '@codemirror/commands';
  export { tags } from '@lezer/highlight';
  export { search, searchKeymap, openSearchPanel } from '@codemirror/search';
  export { javascript } from '@codemirror/lang-javascript';
  export { json } from '@codemirror/lang-json';
  export { python } from '@codemirror/lang-python';
  export { html } from '@codemirror/lang-html';
  export { css } from '@codemirror/lang-css';
  export { markdown } from '@codemirror/lang-markdown';
  export { rust } from '@codemirror/lang-rust';
`;
// In the order the page applies them.
const stylesheets = { xterm: "node_modules/@xterm/xterm/css/xterm.css", view: "src/view/view.css", code: "src/view/code.css", graph: "src/view/graph.css", away: "src/view/away.css", catchUp: "src/view/catch-up.css", note: "src/view/graph-note.css", assistant: "src/view/assistant.css", talk: "src/view/talk.css", newSession: "src/view/new-session.css", files: "src/view/files.css" };
rmSync(view, { recursive: true, force: true });
const { metafile } = await build({
  entryPoints: { main: resolve(here, "src/view/main.js"),
    ...Object.fromEntries(Object.entries(stylesheets).map(([name, path]) => [name, resolve(here, path)])) },
  define: { "import.meta.designFrame": JSON.stringify({ source: frameScript, hash: frameScriptHash }),
    "import.meta.pdfFolder": JSON.stringify(`/view/${pdfFolder}/`) },
  bundle: true, splitting: true, format: "esm", platform: "browser", target: "es2022", minify: true, sourcemap: "linked",
  outdir: view, entryNames: "[name]-[hash]", chunkNames: "[name]-[hash]", metafile: true, logLevel: "warning",
  plugins: [{ name: "screen-libraries", setup: (build) => {
    build.onResolve({ filter: new RegExp(`^\\./(?:${[...Object.keys(LIBRARIES), "code-library"].join("|")})\\.js$`) }, ({ path }) => {
      const name = path.slice(2, -3);
      return name === "code-library" ? { path: name, namespace: "code-library" } : { path: resolve(here, "node_modules", LIBRARIES[name]) };
    });
    build.onLoad({ filter: /.*/, namespace: "code-library" }, () => ({ contents: CODE_LIBRARY, resolveDir: here, loader: "js" }));
  } }],
});
mkdirSync(resolve(view, pdfFolder));
for (const [name, from] of pdfFiles) copyFileSync(resolve(pdfPackage, from), resolve(view, pdfFolder, name));
const outputs = Object.entries(metafile.outputs).map(([path, output]) => ({ ...output, name: basename(path) }));
// An entry point's output is named for its key in `entryPoints`.
const entryOf = (key: string, extension: string) =>
  outputs.find((output) => output.entryPoint && new RegExp(`^${key}-[A-Z0-9]+\\.${extension}$`).test(output.name))!.name;
const entry = entryOf("main", "js");
// What the entry needs before it runs: its static imports, transitively, so the page can ask for them all at once.
const preload: string[] = [];
const visit = (name: string) => {
  for (const { path, kind } of outputs.find((output) => output.name === name)!.imports)
    if (kind === "import-statement" && !preload.includes(basename(path))) { preload.push(basename(path)); visit(basename(path)); }
};
visit(entry);
writeFileSync(resolve(view, "manifest.json"), JSON.stringify({ entry, preload, frameScriptHash, stylesheets: Object.keys(stylesheets).map((key) => entryOf(key, "css")) }) + "\n");

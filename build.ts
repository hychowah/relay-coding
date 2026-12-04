// Bundles hapi's own code and the screen into the ignored build/, following the hapi checkout in HAPI_SOURCE_DIR;
// rebuild after hapi or screen changes. build/hapi-chat.js: hapi web's chat normalizer and reducer, with hapi's mode,
// effort and model lists, so conversation.ts reads hapi's messages exactly as hapi's web app does. build/hapi-cli.js:
// the CLI's Claude Code line schema and Codex rollout converter, so transcripts.ts reads a transcript as hapi's
// reader does. build/view: the screen, below, built first so that a hapi build failure cannot leave it stale.
import { build } from "esbuild";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const hapi = resolve(here, process.env.HAPI_SOURCE_DIR ?? "../hapi");
const out = resolve(here, "build");

/**
 * build/view is the screen as the browser loads it. File names carry a hash of their contents, so browsers may keep
 * them forever. Code reached through `import()` loads only when that part of the screen is shown. manifest.json
 * `{entry, preload, stylesheets}` names what /_relay/view loads, and its hash is the screen's version. A screen
 * module imports a library by a local name, such as `./preact.js`, which resolves through LIBRARIES; `./code-library.js`
 * is the read-only code view's CodeMirror, with no remote scripts or editor services.
 */
const view = resolve(out, "view");
const LIBRARIES: Record<string, string> = {
  "preact": "htm/preact/standalone.module.js",
  "markdown-it": "markdown-it/index.mjs",
  "xterm": "@xterm/xterm/lib/xterm.mjs",
  "addon-fit": "@xterm/addon-fit/lib/addon-fit.mjs",
};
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
const stylesheets = { xterm: "node_modules/@xterm/xterm/css/xterm.css", view: "src/view/view.css", code: "src/view/code.css" };
rmSync(view, { recursive: true, force: true });
const { metafile } = await build({
  entryPoints: { main: resolve(here, "src/view/main.js"),
    ...Object.fromEntries(Object.entries(stylesheets).map(([name, path]) => [name, resolve(here, path)])) },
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
writeFileSync(resolve(view, "manifest.json"), JSON.stringify({ entry, preload, stylesheets: Object.keys(stylesheets).map((key) => entryOf(key, "css")) }) + "\n");

const bundles = {
  "hapi-chat": { "@": "web/src", exports: {
    "@/chat/normalize": ["normalizeDecryptedMessage"],
    "@/chat/reducer": ["reduceChatBlocks"],
    "@/chat/presentation": ["renderEventLabel"],
    "@/chat/modelConfig": ["getContextBudgetTokens"],
    "@hapi/protocol": ["hasUnreadMessageContent", "computePendingRequestKinds", "getPermissionModesForFlavor", "PERMISSION_MODE_LABELS", "CLAUDE_MODEL_PRESETS", "CLAUDE_EFFORT_LEVELS"],
  } },
  "hapi-cli": { "@": "cli/src", exports: {
    "@/claude/types": ["RawJSONLinesSchema", "unwrapClaudePastedText"],
    "@/codex/utils/codexEventConverter": ["createCodexEventConverter"],
  } },
};

mkdirSync(out, { recursive: true });
for (const [name, { "@": source, exports }] of Object.entries(bundles)) {
  await build({
    stdin: {
      contents: Object.entries(exports).map(([from, names]) => `export { ${names.join(", ")} } from "${from}";`).join("\n"),
      resolveDir: here, loader: "ts",
    },
    bundle: true, platform: "node", format: "esm", target: "node24", outfile: resolve(out, `${name}.js`), logLevel: "warning",
    alias: { "@": resolve(hapi, source), "@hapi/protocol": resolve(hapi, "shared/src") },
    // The Codex converter's debug log would write into hapi's own home; this app keeps it silent.
    plugins: [{ name: "quiet", setup: (build) => {
      build.onResolve({ filter: /^@\/ui\/logger$/ }, ({ path }) => ({ path, namespace: "quiet" }));
      build.onLoad({ filter: /.*/, namespace: "quiet" }, () => ({ contents: "export const logger = { debug() {} };", loader: "js" }));
    } }],
  });
  // hapi's types stay in hapi; the modules that use these check the shapes they read.
  writeFileSync(resolve(out, `${name}.d.ts`), Object.values(exports).flat().map((name) => `export declare const ${name}: any;`).join("\n") + "\n");
}

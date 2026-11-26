// Bundles hapi's own code into the ignored build/, following the hapi checkout in HAPI_SOURCE_DIR; rebuild after
// hapi changes. build/hapi-chat.js: hapi web's chat normalizer and reducer, with hapi's mode, effort and model
// lists, so conversation.ts reads hapi's messages exactly as hapi's web app does. build/hapi-cli.js: the CLI's
// Claude Code line schema and Codex rollout converter, so transcripts.ts reads a transcript as hapi's reader does.
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const hapi = resolve(here, process.env.HAPI_SOURCE_DIR ?? "../hapi");
const out = resolve(here, "build");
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

// Read-only code surface: serve one local browser bundle; no remote scripts or editor services.
await build({
  stdin: { contents: `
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
  `, resolveDir: here },
  bundle: true, platform: 'browser', format: 'esm', target: 'es2022', minify: true,
  outfile: resolve(out, 'code-library.js'), logLevel: 'warning',
});

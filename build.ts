// Bundles hapi web's own chat normalizer and reducer, with hapi's mode, effort and model lists, into
// build/hapi-chat.js, so conversation.ts reads hapi's messages exactly as hapi's web app does.
// Rebuild after hapi changes: the bundle follows the hapi checkout in HAPI_SOURCE_DIR.
import { build } from "esbuild";
import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
const hapi = resolve(here, process.env.HAPI_SOURCE_DIR ?? "../hapi");
const out = resolve(here, "build");
const exports = {
  "@/chat/normalize": ["normalizeDecryptedMessage"],
  "@/chat/reducer": ["reduceChatBlocks"],
  "@/chat/presentation": ["renderEventLabel"],
  "@/chat/modelConfig": ["getContextBudgetTokens"],
  "@hapi/protocol": ["getPermissionModesForFlavor", "PERMISSION_MODE_LABELS", "CLAUDE_MODEL_PRESETS", "CLAUDE_EFFORT_LEVELS"],
};

mkdirSync(out, { recursive: true });
await build({
  stdin: {
    contents: Object.entries(exports).map(([from, names]) => `export { ${names.join(", ")} } from "${from}";`).join("\n"),
    resolveDir: here, loader: "ts",
  },
  bundle: true, platform: "node", format: "esm", target: "node24", outfile: resolve(out, "hapi-chat.js"), logLevel: "warning",
  alias: { "@": resolve(hapi, "web/src"), "@hapi/protocol": resolve(hapi, "shared/src") },
});
// hapi's types stay in hapi; conversation.ts checks the shapes it reads.
writeFileSync(resolve(out, "hapi-chat.d.ts"), Object.values(exports).flat().map((name) => `export declare const ${name}: any;`).join("\n") + "\n");

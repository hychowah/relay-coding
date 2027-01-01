// The screen that build.ts wrote to build/view, read and gzipped once at startup; a missing build fails here. Also the
// fingerprint of a whole build, the server's code included.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, sep } from "node:path";
import { gzipSync } from "node:zlib";

/** One file of the screen as the browser asked for it. */
export interface ScreenFile { body: Uint8Array<ArrayBuffer>; type: string; gzip: boolean }

export interface ScreenFiles {
  /** Changes exactly when a file the browser loads changes. */
  version: string;
  /** CSP source for the design canvas’s inline frame script bundled into this build. */
  frameScriptHash: string;
  /** The stylesheet, preload and module script tags for the standalone and embedded screen. */
  head: string;
  /** One of this build's files, gzipped when the browser accepts that; nothing for any other name. */
  file(name: string, acceptsGzip: boolean): ScreenFile | undefined;
}

// build.ts empties build/view before each build, so every script, stylesheet and source map there is this build's.
const TYPES: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".map": "application/json",
  ".bcmap": "application/octet-stream" };

const folder = new URL("../build/view/", import.meta.url);
const versionOf = (manifestText: string) => createHash("sha256").update(manifestText).digest("hex");

/** The fingerprint of this build: the screen's files and the server's own code. Open screens reload when it changes. A
    restart of the same build keeps its version. */
export function buildVersion() {
  const hash = createHash("sha256").update(versionOf(readFileSync(new URL("manifest.json", folder), "utf8"))).update("\0");
  const serverFiles = readdirSync(new URL(".", import.meta.url), { encoding: "utf8", recursive: true }).filter((file) => file.endsWith(".ts")).sort();
  for (const file of [...serverFiles, "../package-lock.json"]) {
    hash.update(file).update("\0").update(readFileSync(new URL(file, import.meta.url))).update("\0");
  }
  return hash.digest("hex");
}

export function readScreenFiles(): ScreenFiles {
  const manifestText = readFileSync(new URL("manifest.json", folder), "utf8");
  const { entry, preload, stylesheets, frameScriptHash } = JSON.parse(manifestText) as { entry: string; frameScriptHash: string; preload: string[]; stylesheets: string[] };
  const files = new Map<string, { plain: Uint8Array<ArrayBuffer>; gzipped?: Uint8Array<ArrayBuffer>; type: string }>();
  for (const path of readdirSync(folder, { recursive: true, encoding: "utf8" })) {
    const name = path.replaceAll(sep, "/"), type = TYPES[extname(name)];
    if (!type) continue;
    const plain = readFileSync(new URL(name, folder));
    // Only developer tools ask for a source map, so the maps, most of the bytes, skip the startup gzip. pdf.js's
    // character maps are packed already.
    files.set(name, { plain, gzipped: type === TYPES[".js"] || type === TYPES[".css"] ? gzipSync(plain) : undefined, type });
  }
  for (const name of [entry, ...preload, ...stylesheets]) if (!files.has(name)) throw new Error(`build/view lacks ${name}. Run node build.ts.`);
  return {
    version: versionOf(manifestText),
    frameScriptHash,
    head: [...stylesheets.map((name) => `<link rel="stylesheet" href="/view/${name}">`),
      ...preload.map((name) => `<link rel="modulepreload" href="/view/${name}">`),
      `<script type="module" src="/view/${entry}"></script>`].join("\n"),
    file(name, acceptsGzip) {
      const found = files.get(name);
      if (!found) return undefined;
      const gzipped = acceptsGzip ? found.gzipped : undefined;
      return { body: gzipped ?? found.plain, type: found.type, gzip: gzipped !== undefined };
    },
  };
}

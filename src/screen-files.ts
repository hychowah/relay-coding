// The screen that build.ts wrote to build/view, read and gzipped once at startup; a missing build fails here.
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
  /** The stylesheet, preload and module script tags that /_relay/view puts in its document. */
  head: string;
  /** One of this build's files, gzipped when the browser accepts that; nothing for any other name. */
  file(name: string, acceptsGzip: boolean): ScreenFile | undefined;
}

// build.ts empties build/view before each build, so every script, stylesheet and source map there is this build's.
const TYPES: Record<string, string> = { ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".map": "application/json",
  ".bcmap": "application/octet-stream" };

export function readScreenFiles(): ScreenFiles {
  const folder = new URL("../build/view/", import.meta.url);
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
    version: createHash("sha256").update(manifestText).digest("hex"),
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

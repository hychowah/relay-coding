// Reading JSON lines files by byte range: Claude Code's and Antigravity's transcripts and Codex's rollouts are appended one record
// per line, and the screen pages them from the end by byte offset.
import { open, type FileHandle } from "node:fs/promises";

/** One line and the byte offset where it starts. */
export interface Line { at: number; text: string }

const BATCH = 256 * 1024; // bytes decoded at a time, so a long read holds one batch and the page it keeps, not all its lines
/** Bytes read from an end of a file for its folder, title or turn, and for the first read of its newest page. */
export const WINDOW = 256 * 1024;

/**
 * The nonblank lines in bytes [start, end), each with its byte offset, read BATCH bytes at a time. A nonzero `start`
 * drops everything through the first newline, even a line that begins at `start`; a last line without a newline is
 * kept. A line that spans batches is joined as bytes before it is decoded, so a character split between them survives.
 */
export async function* lineBatches(handle: FileHandle, start: number, end: number): AsyncGenerator<Line[]> {
  const buffer = Buffer.allocUnsafe(Math.max(0, Math.min(BATCH, end - start)));
  const partial: Buffer[] = [];
  let skipping = start > 0, at = start;
  for (let pos = start; pos < end;) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - pos), pos);
    if (!bytesRead) break;
    const bytes = buffer.subarray(0, bytesRead), batch: Line[] = [];
    for (let from = 0; from < bytesRead;) {
      const newline = bytes.indexOf(10, from);
      if (newline < 0) {
        if (!skipping) partial.push(Buffer.from(bytes.subarray(from)));
        break;
      }
      if (!skipping && pos + newline > at)
        batch.push({ at, text: partial.length ? Buffer.concat([...partial, bytes.subarray(from, newline)]).toString() : bytes.toString("utf8", from, newline) });
      skipping = false;
      partial.length = 0;
      from = newline + 1;
      at = pos + from;
    }
    pos += bytesRead;
    if (batch.length) yield batch;
  }
  if (partial.length) yield [{ at, text: Buffer.concat(partial).toString() }];
}

/** All of `lineBatches` at once, for the bounded windows read for a title or a turn. */
export async function lines(path: string, start: number, end: number) {
  const handle = await open(path, "r");
  try {
    const found: Line[] = [];
    for await (const batch of lineBatches(handle, start, end)) for (const line of batch) found.push(line);
    return found;
  } finally { await handle.close(); }
}

/** One line's record, or undefined when it is not JSON. */
export const parse = (text: string): any => { try { return JSON.parse(text); } catch { return undefined; } };

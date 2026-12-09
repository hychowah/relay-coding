// Claude Code's PermissionRequest hook command: `node claude-permission-hook.ts <socket>`, set up by hand in Claude
// Code's settings (docs/setup.md). It passes the request on stdin to this app's socket, as its length in bytes, a
// newline and the request, and prints the app's answer; `claude-permissions.ts` alone decides what to hold. It keeps
// the connection open while it waits, so the app sees at once when Claude Code ends it. On any failure it prints
// nothing, and with no answer Claude Code's own prompt decides. It always exits 0: exit code 2 is not a decision on
// this event. It imports only Node's own modules, since it runs inside every Claude Code session on this machine,
// also while this app is not running.
import { createConnection } from "node:net";

const socketPath = process.argv[2];
const done = (answer = "") => process.stdout.write(answer, () => process.exit(0));
const input: Buffer[] = [];
process.stdin.on("data", (chunk: Buffer) => input.push(chunk));
process.stdin.on("error", () => done());
process.stdin.on("end", () => {
  if (!socketPath) return done();
  const request = Buffer.concat(input), answer: Buffer[] = [];
  const connection = createConnection(socketPath, () => connection.write(Buffer.concat([Buffer.from(`${request.length}\n`), request])));
  connection.on("data", (chunk: Buffer) => answer.push(chunk));
  connection.on("error", () => done());
  connection.on("close", (hadError) => done(hadError ? "" : Buffer.concat(answer).toString("utf8")));
});

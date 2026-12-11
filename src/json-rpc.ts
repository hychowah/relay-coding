// A JSON-RPC 2.0 peer over a text link that carries one message per frame or line: this app's requests with ids of
// their own and the answers matched to them, the other side's requests and notifications passed to `handlers`, and
// this side's answers and notifications. It knows no method, handshake or agent.
//
// The rule every caller relies on: a request written and not answered is unconfirmed, because the peer may have acted
// on it. A request ends in exactly one of three ways besides its answer:
// - RpcUnavailable: nothing was written, because the link was already closed;
// - RpcRefused: the peer answered with an error of its own;
// - RpcUnconfirmed: it was written and no answer came, because the link closed or the wait ran out.
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type RequestId = string | number;

/** Nothing was written: the link is closed, or the connection to the peer did not open. */
export class RpcUnavailable extends Error {}
/** The peer answered with an error. The message is the peer's own, at most 300 characters, shown as text. */
export class RpcRefused extends Error {
  readonly code?: number;
  constructor(message: string, code?: number) { super(message); this.code = code; }
}
/** The request was written, but no answer came: the link closed, or the peer took too long. */
export class RpcUnconfirmed extends Error {}

/** A text connection carrying one JSON-RPC message per frame or line. */
export interface Link {
  open(): boolean;
  send(text: string): void;
  onText(listener: (text: string) => void): void;
  closed: Promise<void>;
  close(): void;
  terminate(): void;
}

export interface Handlers {
  onNotification(method: string, params: any): void;
  /** A request of the peer's to this connection. Answer with `respond` or `respondError`, or leave it. */
  onRequest(id: RequestId, method: string, params: any): void;
}

export interface Peer {
  /** `wait` is how long an answer may take, in ms: the peer's own wait when absent, and no limit when null. */
  request<T = any>(method: string, params: object, options?: { wait?: number | null }): Promise<T>;
  notify(method: string, params?: object): void;
  respond(id: RequestId, result: object): void;
  respondError(id: RequestId, code: number, message: string): void;
  close(): void;
  /** Settles once the link has closed, for whatever reason, after every request still waiting is unconfirmed. */
  closed: Promise<void>;
}

/** A peer over `link`. `name` names the other side in the outcomes' messages; `wait` is a request's default wait in ms. */
export function openPeer(link: Link, handlers: Handlers, { wait, name }: { wait: number; name: string }): Peer {
  const pending = new Map<number, { answered: (value: any) => void; failed: (error: Error) => void; timer?: NodeJS.Timeout }>();
  let next = 1;
  const send = (message: object) => link.send(JSON.stringify({ jsonrpc: "2.0", ...message }));
  const closed = link.closed.then(() => {
    for (const [, waiting] of pending) { clearTimeout(waiting.timer); waiting.failed(new RpcUnconfirmed(`the connection to ${name} closed`)); }
    pending.clear();
  });
  link.onText((text) => {
    let message: any;
    try { message = JSON.parse(text); } catch { return; }
    if (typeof message?.method === "string") {
      if (message.id !== undefined && message.id !== null) handlers.onRequest(message.id, message.method, message.params ?? {});
      else handlers.onNotification(message.method, message.params ?? {});
      return;
    }
    const waiting = pending.get(message?.id);
    if (!waiting) return;
    pending.delete(message.id);
    clearTimeout(waiting.timer);
    if (message.error) waiting.failed(new RpcRefused(String(message.error.message ?? "no reason given").slice(0, 300), message.error.code));
    else waiting.answered(message.result);
  });

  return {
    request: (method, params, options = {}) => new Promise((answered, failed) => {
      if (!link.open()) return failed(new RpcUnavailable(`the connection to ${name} is closed`));
      const id = next++, limit = options.wait === undefined ? wait : options.wait;
      const timer = limit === null ? undefined
        : setTimeout(() => { pending.delete(id); failed(new RpcUnconfirmed(`${name} did not answer in time`)); }, limit);
      pending.set(id, { answered, failed, timer });
      send({ id, method, params });
    }),
    notify: (method, params) => { if (link.open()) send({ method, params }); },
    respond: (id, result) => { if (link.open()) send({ id, result }); },
    respondError: (id, code, message) => { if (link.open()) send({ id, error: { code, message } }); },
    close: () => link.close(),
    closed,
  };
}

/** A link over a child process's standard input and output, one message a line. Closing it ends the child's input. */
export function childLink(child: ChildProcess): Link {
  const lines = createInterface({ input: child.stdout! });
  child.stdin!.on("error", () => {}); // It may exit before it reads a request.
  let ended = false;
  const closed = new Promise<void>((done) => {
    const end = () => { if (ended) return; ended = true; lines.close(); done(); };
    child.once("close", end);
    child.once("error", end); // A command that cannot start emits no close.
  });
  return {
    open: () => !ended && child.stdin!.writable,
    send: (text) => { child.stdin!.write(text + "\n"); },
    onText: (listener) => { lines.on("line", listener); },
    closed,
    close: () => { child.stdin!.end(); },
    terminate: () => { child.kill("SIGKILL"); },
  };
}

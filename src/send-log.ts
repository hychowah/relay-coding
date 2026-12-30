export interface SendReceipt {
  method: "none" | "socket" | "codex" | "antigravity" | "opencode";
  resultingSessionId: string | null;
  outcome: "refused" | "unconfirmed" | "sent" | "queued";
}

/** Record one checked send, after its outcome is known. The receipt has no field for text, credentials or error details. */
export async function withSendLog<T>(targetSessionId: string, deliver: (receipt: SendReceipt) => Promise<T>) {
  const receipt: SendReceipt = { method: "none", resultingSessionId: null, outcome: "refused" };
  try { return await deliver(receipt); }
  finally { console.info(JSON.stringify({ event: "session-send", at: new Date().toISOString(), targetSessionId, ...receipt })); }
}

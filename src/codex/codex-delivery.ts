// One message into a Codex conversation for the coding mailbox: Codex's shared app-server at the socket the mailbox
// names, checked as the app checks its own (`openCodexSocket`), and the send sequence the app shares (`sendOnce`). The
// app's screen sends through codex.ts's client instead, which also follows the conversation and holds its approvals.
// This never starts the daemon, and leaves every request of Codex's unanswered. A conversation that runs on another
// device (codex-remote.ts) is refused, because the shared app-server would run it here, and so is an old one
// of the page assistant, which would get tools there.
import { RpcUnavailable } from "../json-rpc.ts";
import { sendOnce } from "./codex.ts";
import { ranPrivately, recordedPolicy } from "./codex-conversations.ts";
import { openCodexSocket, type CodexChannel } from "./codex-rpc.ts";

// The failure a caller tells apart: Codex may have the message. Any other failure sent nothing.
export { RpcUnconfirmed } from "../json-rpc.ts";

/**
 * Starts a turn with `text` in the conversation `id`, checked by the caller, and answers the turn's id. A conversation
 * a Codex program has loaded keeps its own settings. With `resume`, one no Codex program has loaded is loaded first in
 * the policy its rollout last recorded, mapped as the screen maps it; where the screen would load it in another
 * policy (its workspace's mode, or Default, when the rollout records none) or have the user choose a mode first,
 * nothing is sent. `messageId` is Codex's client message id for the turn. Throws RpcUnconfirmed when Codex may have
 * the message; it is never sent again.
 */
export async function deliverToCodex(socket: string, id: string, { text, messageId, resume }: { text: string; messageId: string; resume: boolean }) {
  // The shared app-server would run it on this computer, with the user's tools; the screen's own Codex client sends to a device's.
  const own = await ranPrivately(id);
  if (own === "assistant") throw new RpcUnavailable("This is an old conversation of the page assistant, which Relay Coding no longer has. It takes no messages");
  if (own === "device") throw new RpcUnavailable("This conversation runs on another device. Send to it from the coding sessions screen");
  const rpc = await withinConnectWait(openCodexSocket(socket, { onNotification() {}, onRequest() {} }));
  try {
    return await sendOnce(rpc, id, { text, messageId }, resume ? () => recordedLoad(id) : undefined);
  } finally { rpc.close(); }
}

const CONNECT_WAIT = 15_000; // ms; a daemon that takes the connection but never answers it would hold the agent's call

/** The connection, or RpcUnavailable after CONNECT_WAIT (nothing was sent); one that opens later is closed. */
function withinConnectWait(opening: Promise<CodexChannel>) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, failed) => {
    timer = setTimeout(() => {
      failed(new RpcUnavailable("Codex's shared app-server did not answer the connection"));
      opening.then((rpc) => rpc.close(), () => {});
    }, CONNECT_WAIT);
  });
  return Promise.race([opening, late]).finally(() => clearTimeout(timer));
}

async function recordedLoad(id: string) {
  const recorded = await recordedPolicy(id);
  if ("load" in recorded) return recorded.load;
  if ("refused" in recorded) throw new RpcUnavailable(recorded.refused);
  throw new RpcUnavailable(recorded.folder === undefined ? "No saved Codex conversation was found for this session ID"
    : "Codex recorded no permission policy for this conversation. Choose a permission mode for it on the screen first");
}

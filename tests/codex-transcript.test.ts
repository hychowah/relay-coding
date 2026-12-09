import assert from "node:assert/strict";
import { test } from "node:test";
import { pageBlocks, type Request } from "../src/blocks.ts";
import { decoder } from "../src/codex-transcript.ts";
import { hapiRequests } from "../src/conversation.ts";
import { at, codexItem } from "./fixture.ts";

/** Decode records as one read would, in order, each at a byte offset of its own. */
function decode(records: object[]) {
  const decode = decoder();
  return records.flatMap((record, index) => decode({ at: (index + 1) * 100, text: JSON.stringify(record) }) ?? []);
}
const item = (second: number, type: string, payload: object) => ({ timestamp: at(second), type, payload });
const call = (second: number, id: string, name: string, args: string) => item(second, "response_item", { type: "function_call", call_id: id, name, arguments: args });
const output = (second: number, id: string, text: string) => item(second, "response_item", { type: "function_call_output", call_id: id, output: text });

test("a rollout reads as typed text, replies and one step per tool call; the model's own copy of a reply is not read", () => {
  const entries = decode([
    item(1, "session_meta", { id: "x", cwd: "/repo" }),
    codexItem(1, "UserMessage", "  List the files.  "),
    item(2, "response_item", { type: "reasoning", summary: [] }),
    call(2, "c1", "shell_command", '{"command":"ls"}'),
    item(3, "response_item", { type: "custom_tool_call", call_id: "c2", name: "exec", input: "free-form code" }),
    output(5, "c1", "a.ts\nb.ts"),
    item(6, "response_item", { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Two files." }] }),
    codexItem(6, "AgentMessage", "Two files.\n<proposed_plan>\n1. Add c.ts\n</proposed_plan>"),
    codexItem(7, "Plan", "1. Add c.ts"),
    item(8, "response_item", { type: "web_search_call", status: "failed", action: { query: "codex" } }),
  ]);
  assert.deepEqual(pageBlocks(entries, "/repo").blocks.map(({ at: _, ...block }) => block), [
    { kind: "user", id: "200", text: "List the files." },
    { kind: "step", id: "c1", title: "Run", detail: "ls", state: "completed", durationMs: 3000, output: "a.ts\nb.ts" },
    { kind: "step", id: "c2", title: "exec", detail: "", state: "running" },
    { kind: "agent", id: "800", text: "Two files." },
    { kind: "step", id: "codex-proposed-plan:900", title: "Plan proposal", detail: "", state: "completed", durationMs: 0 },
    { kind: "step", id: "web-search:1000", title: "Search the web", detail: "codex", state: "error", durationMs: 0 },
  ]);
  assert.deepEqual(entries.filter((entry) => entry.unread).length, 1);
});

test("the latest token count gives the context used, of the window it names or Codex's default", () => {
  const count = (info: object) => item(1, "event_msg", { type: "token_count", info });
  const used = (records: object[]) => pageBlocks(decode(records), "").contextUsed;
  assert.equal(used([count({ last_token_usage: { input_tokens: 124_200, output_tokens: 10 } })]), 0.5);
  assert.equal(used([count({ last_token_usage: { input_tokens: 9, output_tokens: 1 }, model_context_window: 100 })]), 0.09);
  assert.equal(used([count({ last_token_usage: { input_tokens: 50, output_tokens: 1 }, model_context_window: 100 }), count({})]), 0.5);
  assert.equal(used([]), undefined);
});

test("hapi's requests mark their steps, name a result whose call is on an earlier page, and add a pending one last", () => {
  const requests = hapiRequests({
    completedRequests: { r1: { tool: "shell_command", arguments: { command: "rm x" }, status: "denied", toolCallId: "c1", createdAt: 1 },
      r2: { tool: "apply_patch", arguments: {}, status: "approved", toolCallId: "c0", createdAt: 1 } },
    requests: { r3: { tool: "shell_command", arguments: { command: "git push" }, toolCallId: "c9", createdAt: 9 },
      "codex-async-question:q": { tool: "request_user_input", createdAt: 10,
        arguments: { isBlocking: false, questions: [{ id: "q1", question: "Ship it?", options: [{ label: "Yes" }] }] } } },
  });
  const entries = decode([output(1, "c0", "patched"), call(2, "c1", "shell_command", '{"command":"rm x"}')]);
  const blocks = pageBlocks(entries, "", requests).blocks.map((block) => block.kind === "step"
    ? [block.id, block.title, block.state, block.approval?.requestId, block.approval?.state, block.approval?.followUp?.text] : block.id);
  assert.deepEqual(blocks, [
    ["c0", "apply_patch", "completed", "r2", "approved", undefined],
    ["c1", "Run", "error", "r1", "denied", undefined],
    ["c9", "Run", "pending", "r3", "pending", undefined],
    ["codex-async-question:q", "Question", "pending", "codex-async-question:q", "pending", "Ship it?"],
  ]);
  assert.deepEqual(pageBlocks(entries, "", new Map<string, Request>()).blocks.map((block) => block.kind === "step" && block.title), ["Tool", "Run"]);
});

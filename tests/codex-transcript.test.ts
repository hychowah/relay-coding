import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pageBlocks, type Request } from "../src/blocks.ts";
import { decoder, followUpReply, latest } from "../src/codex-transcript.ts";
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

test("requests mark their steps, name a result whose call is on an earlier page, and add a pending one last", () => {
  const requests = new Map<string, Request>([
    ["c1", { requestId: "r1", state: "denied", tool: "shell_command", input: { command: "rm x" }, at: 1 }],
    ["c0", { requestId: "r2", state: "approved", tool: "apply_patch", input: {}, at: 1 }],
    ["c9", { requestId: "r3", state: "pending", tool: "shell_command", input: { command: "git push" }, at: 9 }],
    ["codex-async-question:q", { requestId: "codex-async-question:q", state: "pending", tool: "request_user_input", input: {}, at: 10,
      followUp: { id: "q1", text: "Ship it?", options: [{ label: "Yes" }] } }],
  ]);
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

test("the newest records give the settings as a permission mode, the turn's start, and the follow-up questions still open", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-latest-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "rollout.jsonl");
  const asked = (second: number, id: string, questions: object[]) =>
    item(second, "event_msg", { type: "item_completed", item: { type: "AgentMessage", id, delivery: "async", phase: "commentary", questions, content: [] } });
  const records = [
    item(1, "turn_context", { model: "gpt-a", effort: "low", approval_policy: "never", approvals_reviewer: "user", sandbox_policy: { type: "danger-full-access" } }),
    item(2, "event_msg", { type: "task_started", turn_id: "turn-1" }),
    asked(3, "m1", [{ title: "Keep the old API?", options: ["Yes", "No"] }, { title: "  " }]),
    asked(4, "m2", [{ title: "Which name?", options: null }]),
    item(5, "event_msg", { type: "thread_settings_applied", thread_settings: { model: "gpt-b", reasoning_effort: "high", approval_policy: "on-request",
      approvals_reviewer: "auto_review", permission_profile: { type: "managed" } } }),
  ];
  const write = (extra: object[] = []) => { writeFileSync(file, [...records, ...extra].map((record) => JSON.stringify(record)).join("\n") + "\n"); return statSync(file).size; };
  const now = await latest(file, write());
  const first = JSON.stringify(["request_user_input_async", "m1", 0]), second = JSON.stringify(["request_user_input_async", "m2", 0]);
  assert.deepEqual(now, { model: "gpt-b", effort: "high", permissionMode: "autoReview", turnStartedAt: Date.parse(at(2)), followUps: [
    { id: first, text: "Keep the old API?", options: ["Yes", "No"], at: Date.parse(at(3)) },
    { id: second, text: "Which name?", options: [], at: Date.parse(at(4)) },
  ] });
  // A reply in Codex's own form answers its question, and reads as the answer.
  const reply = followUpReply(now.followUps[0], "No");
  const after = await latest(file, write([codexItem(6, "UserMessage", reply)]));
  assert.deepEqual(after.followUps.map((question) => question.id), [second]);
  assert.deepEqual(decode([codexItem(6, "UserMessage", reply)]).map((entry) => entry.parts), [[{ type: "user", id: "100", text: "No" }]]);

  // One long turn: its settings and start lie further back than the newest window, and are still found there.
  const long = Array.from({ length: 400 }, (_, index) => codexItem(7, "AgentMessage", `${index} ${"x".repeat(1024)}`));
  const later = await latest(file, write([codexItem(6, "UserMessage", reply), ...long]));
  assert.deepEqual([later.model, later.effort, later.permissionMode, later.turnStartedAt, later.followUps], ["gpt-b", "high", "autoReview", Date.parse(at(2)), []]);
});

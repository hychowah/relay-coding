import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cardOf, CHANGES_UNSHOWN, pageBlocks, type Asks, type Request } from "../src/blocks.ts";
import { fromPatch, fromStrings } from "../src/diff.ts";
import { decoder, followUpReply, latest } from "../src/codex/codex-transcript.ts";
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
    { kind: "step", id: "codex-proposed-plan:900", title: "Plan proposal", detail: "", state: "completed", durationMs: 0, proposal: "1. Add c.ts" },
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
    ["c1", { requestId: "r1", state: "denied", at: 1, asks: { command: "rm x" } }],
    ["c0", { requestId: "r2", state: "approved", at: 1 }],
    ["c9", { requestId: "r3", state: "pending", at: 9, asks: { command: "git push" }, card: { asks: "git push" } }],
    ["codex-async-question:q", { requestId: "codex-async-question:q", state: "pending", at: 10,
      followUp: { id: "q1", text: "Ship it?", options: [{ label: "Yes" }] } }],
  ]);
  const entries = decode([output(1, "c0", "patched"), call(2, "c1", "shell_command", '{"command":"rm x"}')]);
  const blocks = pageBlocks(entries, "", requests).blocks.map((block) => block.kind === "step"
    ? [block.id, block.title, block.state, block.approval?.requestId, block.approval?.state, block.approval?.followUp?.text] : block.id);
  assert.deepEqual(blocks, [
    ["c0", "Tool", "completed", "r2", "approved", undefined],
    ["c1", "Run", "error", "r1", "denied", undefined],
    ["c9", "Run", "pending", "r3", "pending", undefined],
    ["codex-async-question:q", "Question", "pending", "codex-async-question:q", "pending", "Ship it?"],
  ]);
  assert.deepEqual(pageBlocks(entries, "", new Map<string, Request>()).blocks.map((block) => block.kind === "step" && block.title), ["Tool", "Run"]);
});

test("the newest records give the settings as the policy Codex recorded, the turn's start, and the follow-up questions still open", async (t) => {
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
      approvals_reviewer: "auto_review", permission_profile: { type: "managed", file_system: { type: "restricted", entries: [
        { path: { type: "special", value: { kind: "root" } }, access: "read" }, { path: { type: "special", value: { kind: "project_roots" } }, access: "write" }] } } } }),
  ];
  const write = (extra: object[] = []) => { writeFileSync(file, [...records, ...extra].map((record) => JSON.stringify(record)).join("\n") + "\n"); return statSync(file).size; };
  const now = await latest(file, write());
  const first = JSON.stringify(["request_user_input_async", "m1", 0]), second = JSON.stringify(["request_user_input_async", "m2", 0]);
  // A settings record gives its permission profile, described.
  const policy = { approval: "on-request", sandbox: { profile: "managed", readsAll: true }, reviewer: "auto_review" };
  assert.deepEqual(now, { model: "gpt-b", effort: "high", policy, turnStartedAt: Date.parse(at(2)), followUps: [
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
  assert.deepEqual([later.model, later.effort, later.policy, later.turnStartedAt, later.followUps], ["gpt-b", "high", policy, Date.parse(at(2)), []]);
});

test("a sandbox policy reads as its type, a profile as its type and whether it reads everything, and no settings give no policy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "codex-policy-"));
  t.after(() => rmSync(dir, { recursive: true }));
  const file = join(dir, "rollout.jsonl");
  const policyOf = async (records: object[]) => {
    writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
    return (await latest(file, statSync(file).size)).policy;
  };
  const applied = (profile: object) => item(2, "event_msg", { type: "thread_settings_applied", thread_settings: { approval_policy: "never", permission_profile: profile } });
  const context = item(1, "turn_context", { approval_policy: "on-request", approvals_reviewer: "user", sandbox_policy: { type: "workspace-write", network_access: true } });
  assert.deepEqual(await policyOf([context]), { approval: "on-request", sandbox: { policy: "workspace-write", options: { network_access: true } }, reviewer: "user" });
  assert.deepEqual(await policyOf([context, applied({ type: "disabled" })]), { approval: "never", sandbox: { profile: "disabled", readsAll: false }, reviewer: "user" });
  assert.deepEqual(await policyOf([context, applied({ type: "managed", file_system: { type: "restricted", entries: [
    { path: { type: "special", value: { kind: "project_roots" } }, access: "write" }] } })]), { approval: "never", sandbox: { profile: "managed", readsAll: false }, reviewer: "user" });
  // A root it may read, with a path it may not, does not read everything.
  assert.deepEqual((await policyOf([context, applied({ type: "managed", file_system: { type: "restricted", entries: [
    { path: { type: "special", value: { kind: "root" } }, access: "read" }, { path: { type: "path", value: "/home/u/.ssh" }, access: "deny" }] } })]))?.sandbox,
    { profile: "managed", readsAll: false });
  assert.equal(await policyOf([item(1, "event_msg", { type: "task_started", turn_id: "turn-1" })]), undefined);
});

test("an approval card shows what its host decided it asks, whole, or why it cannot, and never an undecided one", () => {
  const held = (requestId: string, asks: Asks): [string, Request] => [requestId, { requestId, state: "pending", at: 1, asks, card: cardOf(asks) }];
  const approvalOf = (entries: ReturnType<typeof decode>, requests: [string, Request][]) =>
    pageBlocks(entries, "/repo", new Map(requests)).blocks.flatMap((block) => block.kind === "step" && block.approval ? [block.approval] : []);
  const long = `echo ${"x".repeat(3900)}`;
  // A request whose step the page does not have yet shows on its own: a long command whole, with its folder.
  assert.deepEqual(approvalOf([], [held("c1", { command: long, folder: "/repo" })]), [{ requestId: "c1", state: "pending", asks: `${long}\n\nin /repo` }]);
  const unreadable = (asks: Asks) => approvalOf([], [held("c", asks)])[0].unreadable;
  assert.equal(unreadable({ command: `echo ${"x".repeat(4000)}` }), "What it asks is longer than the 4,000 characters shown here.");
  assert.equal(unreadable({ command: "" }), "It does not say here what it asks to do.");
  assert.equal(unreadable({ input: {} }), "It does not say here what it asks to do.");
  assert.equal(unreadable({ unknown: CHANGES_UNSHOWN }), CHANGES_UNSHOWN);
  const network = { command: "curl example.org", networkApprovalContext: { host: "example.org", protocol: "https" } };
  assert.deepEqual(approvalOf([], [held("c3", { input: network })]).map((approval) => approval.asks), [JSON.stringify(network, null, 2)]);
  // File changes show on the step, whether or not its call is on the page; a change too large to compare has no lines.
  const diffs = fromPatch("@@ -1 +1 @@\n-old\n+new\n").map((diff) => ({ ...diff, file: "/repo/a.ts" }));
  const step = decode([item(1, "response_item", { type: "custom_tool_call", call_id: "c6", name: "apply_patch", input: "*** Begin Patch\n*** End Patch" })]);
  for (const entries of [[], step]) {
    const [shown] = pageBlocks(entries, "/repo", new Map([held("c6", { diffs })])).blocks;
    assert.ok(shown.kind === "step");
    assert.deepEqual([shown.diffs?.map((diff) => diff.file), shown.detail, shown.approval], [["a.ts"], entries.length ? "" : "a.ts", { requestId: "c6", state: "pending" }]);
  }
  assert.equal(unreadable({ diffs: [fromStrings("/repo/b.ts", "", "")] }), CHANGES_UNSHOWN);
  assert.equal(unreadable({ diffs: [] }), CHANGES_UNSHOWN);
  // A pending request no host decided on cannot be approved.
  assert.equal(approvalOf([], [["c7", { requestId: "c7", state: "pending", at: 1 }]])[0].unreadable, "It does not say here what it asks to do.");
});

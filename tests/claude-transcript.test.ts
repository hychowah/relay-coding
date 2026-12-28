import assert from "node:assert/strict";
import { test } from "node:test";
import { pageBlocks } from "../src/blocks.ts";
import { decoder, questionTurn } from "../src/claude/claude-transcript.ts";
import { at, said } from "./fixture.ts";

/** Decode lines as one read would, in order, each at a byte offset of its own. */
function decode(lines: object[]) {
  const decode = decoder();
  return lines.flatMap((line, index) => decode({ at: index * 100, text: JSON.stringify(line) }) ?? []);
}
const user = (uuid: string, second: number, content: unknown, parentUuid: string | null = null) =>
  ({ type: "user", uuid, parentUuid, timestamp: at(second), message: { role: "user", content } });
const reply = (uuid: string, second: number, content: unknown, model = "claude-opus-5-5", usage?: object, parentUuid: string | null = null) =>
  ({ type: "assistant", uuid, parentUuid, timestamp: at(second), message: { role: "assistant", model, content, ...(usage ? { usage } : {}) } });
const result = (uuid: string, second: number, callId: string, content: unknown, fields: object = {}) =>
  ({ ...user(uuid, second, [{ type: "tool_result", tool_use_id: callId, content }]), ...fields });

test("a Claude Code transcript reads as the screen's blocks: typed text, thinking, replies and one step per tool call", () => {
  const entries = decode([
    said("u1", 1, "user", "Run the tests"),
    reply("a1", 2, [{ type: "thinking", thinking: "" }]),
    reply("a2", 3, [{ type: "thinking", thinking: "Which command?" }]),
    reply("a3", 4, [{ type: "tool_use", id: "call-1", name: "Bash", input: { command: "npm test" } }]),
    result("r1", 9, "call-1", "raw text the model read", { toolUseResult: { stdout: "pass 3", stderr: "" } }),
    reply("a4", 10, [{ type: "text", text: "All **3** pass." }]),
    reply("a5", 11, [{ type: "tool_use", id: "call-2", name: "Read", input: { file_path: "/work/repo/src/a.ts" } }]),
  ]);
  assert.deepEqual(pageBlocks(entries, "/work/repo").blocks, [
    { kind: "user", id: "u1", at: Date.parse(at(1)), text: "Run the tests" },
    { kind: "note", id: "a2:0", at: Date.parse(at(3)), type: "thinking", text: "Which command?" },
    { kind: "step", id: "call-1", at: Date.parse(at(4)), title: "Run", detail: "npm test", state: "completed", durationMs: 5000, output: "pass 3" },
    { kind: "agent", id: "a4:0", at: Date.parse(at(10)), text: "All **3** pass.", model: "claude-opus-5-5" },
    { kind: "step", id: "call-2", at: Date.parse(at(11)), title: "Read", detail: "src/a.ts", state: "running" },
  ]);
  assert.deepEqual(entries.map((entry) => entry.unread), [false, false, false, false, false, true, false]);
});

test("a result whose call is on an earlier page shows as an unnamed tool's finished step", () => {
  const entries = decode([result("r1", 5, "call-0", [{ type: "text", text: "done" }], { toolUseResult: null })]);
  assert.deepEqual(pageBlocks(entries, "").blocks,
    [{ kind: "step", id: "call-0", at: Date.parse(at(5)), title: "Tool", detail: "", state: "completed", durationMs: 0, output: "done" }]);
  const failed = decode([reply("a1", 1, [{ type: "tool_use", id: "c", name: "Bash", input: { command: "false" } }]),
    { ...result("r2", 2, "c", "exit 1"), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "c", content: "exit 1", is_error: true }] } }]);
  const [step] = pageBlocks(failed, "").blocks;
  assert.equal(step.kind === "step" && step.state, "error");
});

test("a plan proposal's step shows the plan the user approved, once, and any other answer as it was given", () => {
  const plan = "# Plan\n\n1. Add a test", steps = (answer: string, fields: object = {}) => pageBlocks(decode([
    reply("a1", 1, [{ type: "tool_use", id: "p", name: "ExitPlanMode", input: { plan } }]),
    // Claude Code's own result repeats the plan as data.
    { ...user("r1", 2, [{ type: "tool_result", tool_use_id: "p", content: answer, ...fields }]), toolUseResult: { plan, filePath: "/plans/a.md" } }]), "").blocks;
  const step = { kind: "step", id: "p", at: Date.parse(at(1)), title: "Plan proposal", detail: "", state: "completed", durationMs: 1000, proposal: plan };
  const approved = "User has approved your plan. You can now start coding.\n\nYour plan has been saved to: /plans/a.md\n\n";
  assert.deepEqual(steps(`${approved}## Approved Plan:\n${plan}`), [step]);
  // Longer than a step's output may be: the plan is not cut.
  const edited = `# Plan\n\n1. Reproduce it first\n${"More to do. ".repeat(500)}End`;
  assert.deepEqual(steps(`${approved}## Approved Plan (edited by user):\n${edited}`), [{ ...step, proposal: edited }]);
  assert.deepEqual(steps("The plan, in words not known here."), [{ ...step, output: "The plan, in words not known here." }]);
  assert.deepEqual(steps("Start with the bug.", { is_error: true }), [{ ...step, state: "error", output: "Start with the bug." }]);
});

test("text Claude Code injects is left out, and so is its answer that no response was requested", () => {
  const entries = decode([
    user("i1", 1, "<task-notification><summary>Build finished</summary></task-notification>", "x"),
    reply("a1", 2, [{ type: "text", text: "No response requested." }], "<synthetic>", undefined, "i1"),
    reply("a2", 3, [{ type: "tool_use", id: "c", name: "Bash", input: { command: "ls" } }]),
    result("r1", 4, "c", "a b"),
    // The same words after a tool's result are a reply of their own.
    reply("a3", 5, [{ type: "text", text: "No response requested." }], "<synthetic>", undefined, "r1"),
  ]);
  assert.equal(entries.length, 5, "every root line counts toward a page");
  const { blocks } = pageBlocks(entries, "");
  assert.deepEqual(blocks.map((block) => block.id), ["c", "a3:0"]);
  assert.deepEqual(entries.map((entry) => entry.unread), [false, false, false, false, true]);
  // A result on a line with injected text still finishes its step.
  const beside = pageBlocks(decode([reply("a1", 1, [{ type: "tool_use", id: "c", name: "Bash", input: { command: "ls" } }]),
    user("r1", 2, [{ type: "tool_result", tool_use_id: "c", content: "a b" }, { type: "text", text: "<system-reminder>Note</system-reminder>" }])]), "");
  assert.deepEqual(beside.blocks.map((block) => block.kind === "step" && [block.state, block.output]), [["completed", "a b"]]);
});

test("a slash command's output is an event, a failed request an error shown once, and hapi's title tool the title it set", () => {
  const entries = decode([
    said("u1", 1, "user", "<local-command-stdout>Set model to Haiku</local-command-stdout>"),
    { ...reply("e1", 2, [{ type: "text", text: "API Error: Overloaded" }], "<synthetic>"), error: "unknown" },
    { ...reply("e2", 3, [{ type: "text", text: "API Error: Overloaded" }], "<synthetic>"), error: "unknown" },
    reply("a1", 4, [{ type: "text", text: "Retrying." }, { type: "tool_use", id: "t", name: "mcp__hapi__change_title", input: { title: " New title " } }]),
    result("r1", 5, "t", "ok"),
  ]);
  assert.deepEqual(pageBlocks(entries, "").blocks.map(({ id, kind, ...rest }) => [id, kind, "type" in rest ? rest.type : undefined, "text" in rest ? rest.text : undefined]), [
    ["u1", "note", "event", "<local-command-stdout>Set model to Haiku</local-command-stdout>"],
    ["e1", "note", "error", "API Error: Overloaded"],
    ["a1:0", "agent", undefined, "Retrying."],
    ["a1:1", "note", "event", 'Title changed to "New title"'],
  ]);
  assert.deepEqual(entries.map((entry) => entry.unread), [false, true, true, true, false]);
});

test("the latest usage gives the context used, and a made-up model names no model", () => {
  const usage = (input: number) => ({ input_tokens: input, cache_read_input_tokens: 9_000, cache_creation_input_tokens: 1_000, output_tokens: 5 });
  const page = (model: string, extra: object[] = []) => pageBlocks(decode([reply("a1", 1, [{ type: "text", text: "hi" }], model, usage(85_000)), ...extra]), "");
  assert.deepEqual(page("claude-opus-5-5"), { blocks: page("claude-opus-5-5").blocks, lastUsedModel: "claude-opus-5-5", contextUsed: 0.5 });
  assert.equal(page("claude-fable-5").contextUsed, 0.1);
  assert.equal(page("opus").contextUsed, 0.1);
  assert.equal(page("gpt-5").contextUsed, undefined);
  const synthetic = page("claude-opus-5-5", [reply("a2", 2, [{ type: "text", text: "Out of credits" }], "<synthetic>")]);
  assert.equal(synthetic.lastUsedModel, "claude-opus-5-5");
  assert.equal(synthetic.blocks[1].kind === "agent" && synthetic.blocks[1].model, undefined);
});

test("a pasted text and a prompt queued during a turn read as typed text", () => {
  const entries = decode([
    said("u1", 1, "user", '<pasted_content id="p1">\nline one\nline two\n</pasted_content id="p1">'),
    { type: "attachment", uuid: "q0", timestamp: at(2), attachment: { type: "queued_command", origin: { kind: "human" }, commandMode: "prompt",
      humanTurn: true, prompt: "and then this", source_uuid: "q1" } },
  ]);
  assert.deepEqual(pageBlocks(entries, "").blocks.map((block) => [block.id, block.kind, "text" in block && block.text]),
    [["u1", "user", "line one\nline two"], ["q1", "user", "and then this"]]);
});

test("a reply answers the latest turn's question call, else its latest assistant line", () => {
  const ask = (uuid: string, id: string) => reply(uuid, 1, [{ type: "tool_use", id, name: "AskUserQuestion", input: { questions: [] } }]);
  const turn = (lines: object[]) => questionTurn(decode(lines));
  assert.equal(turn([ask("a1", "old"), said("u1", 2, "user", "next"), reply("a2", 3, [{ type: "text", text: "Done?" }])]), "a2");
  assert.equal(turn([said("u1", 1, "user", "go"), ask("a1", "q1"), result("r1", 2, "q1", "answer"), ask("a2", "q2")]), "q2");
  assert.equal(turn([said("u1", 1, "user", "go")]), undefined);
});

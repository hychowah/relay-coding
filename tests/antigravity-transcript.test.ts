// Antigravity's files, read from a synthetic store only (tests/fixture.ts `antigravityStore`).
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pageBlocks } from "../src/blocks.ts";
import { decoder, describe, summaries, transcriptPath, transcriptSize, typedSince } from "../src/antigravity/antigravity-transcript.ts";
import { agyLines, agyStep, antigravityStore, at } from "./fixture.ts";

const ID = "a9000001-0000-4000-8000-000000000001";

/** Decode steps as one read would, in order, each at a byte offset of its own. */
function decode(steps: (object | string)[]) {
  const decode = decoder("/srv/example/attachments");
  return steps.flatMap((step, index) => decode({ at: (index + 1) * 100, text: typeof step === "string" ? step : JSON.stringify(step) }) ?? []);
}
const shown = (steps: (object | string)[]) => pageBlocks(decode(steps), "/srv/example/notes").blocks.map(({ at: _, ...block }) => block);

function folder(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "agy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("attachment lookalikes stay visible as ordinary text", () => {
  const first = { filename: "one", path: "/srv/example/attachments/file-ABC123/attachment" };
  for (const labels of ["[invalid", JSON.stringify([{ ...first, path: "/elsewhere/file-ABC123/attachment" }]),
    JSON.stringify([first, { filename: "two", path: "/srv/example/attachments/file-DEF456/attachment-2" }])]) {
    const text = `Attached files: ${labels}\n\nCompare them.`;
    assert.deepEqual(shown([agyStep(0, 1, "USER_INPUT", { content: `<USER_REQUEST>${text}</USER_REQUEST>` })]),
      [{ kind: "user", id: "0", text }]);
  }
});

test("steps read as the typed request, thinking, replies and one step per tool call, its result the next step", () => {
  assert.deepEqual(shown(agyLines()), [
    { kind: "user", id: "0", text: "List the files." },
    { kind: "note", id: "1:thinking", type: "thinking", text: "Look first." },
    { kind: "step", id: "2", title: "Run", detail: "ls", state: "completed", durationMs: 1000, output: "a.ts\nb.ts" },
    { kind: "agent", id: "3", text: "Two **files**." },
  ]);
  assert.deepEqual(decode(agyLines()).filter((entry) => entry.unread).length, 1);
});

test("only the typed request shows; a file read and an unknown tool show as blocks.ts titles them, a background task as its content, a failure as an error", () => {
  assert.deepEqual(shown([
    agyStep(0, 1, "USER_INPUT", { content: "<USER_REQUEST>\nRead a.ts.\n</USER_REQUEST>\n<USER_SETTINGS_CHANGE>\nmode\n</USER_SETTINGS_CHANGE>" }),
    agyStep(1, 2, "PLANNER_RESPONSE", { tool_calls: [{ name: "read_file", args: { Path: "/srv/example/notes/a.ts" } }] }),
    agyStep(2, 3, "GENERIC", { content: "Created At: 2026-01-01 08:00:03\nexport {};" }),
    agyStep(3, 4, "PLANNER_RESPONSE", { tool_calls: [{ name: "run_command", args: { CommandLine: "npm test" } }] }),
    agyStep(4, 5, "GENERIC", { status: "RUNNING", content: "Created At: 2026-01-01 08:00:05\nTool is running as a background task with task id: x/task-1" }),
    agyStep(5, 6, "PLANNER_RESPONSE", { tool_calls: [{ name: "search_web", args: { query: "agy" } }] }),
    agyStep(6, 7, "GENERIC", { status: "ERROR", content: "Created At: 2026-01-01 08:00:07\nCompleted At: 2026-01-01 08:00:07\nNo network." }),
    agyStep(7, 8, "SYSTEM_MESSAGE", { content: "The conversation was compacted." }),
    "not json",
    agyStep(8, 9, "PLANNER_RESPONSE", { content: "  " }),
    agyStep(9, 10, "USER_INPUT", { content: "<USER_SETTINGS_CHANGE>\nmode\n</USER_SETTINGS_CHANGE>\nNo request tag." }),
  ]), [
    { kind: "user", id: "0", text: "Read a.ts." },
    { kind: "step", id: "2", title: "Read", detail: "a.ts", state: "completed", durationMs: 1000, output: "export {};" },
    { kind: "step", id: "4", title: "Run", detail: "npm test", state: "completed", durationMs: 1000,
      output: "Tool is running as a background task with task id: x/task-1" },
    { kind: "step", id: "6", title: "search_web", detail: "agy", state: "error", durationMs: 1000, output: "No network." },
    { kind: "note", id: "7", type: "event", text: "The conversation was compacted." },
  ]);
});

test("a transcript gives its start and the first typed request", async (t) => {
  const root = folder(t), file = antigravityStore(root).steps(ID, agyLines("  Fix the login check.  "));
  assert.equal(file, transcriptPath(root, ID));
  assert.deepEqual(await describe(file, statSync(file).size, "/srv/example/attachments"), { startedAt: Date.parse(at(1)), prompt: "Fix the login check." });
});

test("the list gives top-level conversations with a file: workspace, their title or preview, whether agy says they work, and whether they settled", (t) => {
  const root = folder(t), store = antigravityStore(root);
  const modified = Date.UTC(2026, 11, 11, 2, 22, 35, 153);
  store.conversation(ID, { title: "Agy's title", preview: "A preview", workspace: "/srv/example/notes/", working: true, modified });
  store.conversation("a9000002-0000-4000-8000-000000000002", { preview: "Only a preview", modified: Date.UTC(2026, 11, 11, 3),
    workspace: JSON.stringify(["https://example.org/", "file:///srv/example/planner"]) });
  store.conversation("a9000003-0000-4000-8000-000000000003", { title: "A child", parent: ID });
  store.conversation("a9000004-0000-4000-8000-000000000004", { title: "Remote", workspace: JSON.stringify(["vscode-remote://host/srv"]) });
  store.conversation("a9000005-0000-4000-8000-000000000005", { title: "Not a list", workspace: "file:///srv" });
  store.conversation("not-a-uuid", { title: "Odd id" });
  store.conversation("a9000006-0000-4000-8000-000000000006", { title: "Background", background: true, modified });
  const { summaries: found, unreadable } = summaries(root);
  assert.equal(unreadable, undefined);
  assert.deepEqual(found.sort((a, b) => a.id.localeCompare(b.id)), [
    { id: ID, title: "Agy's title", folder: "/srv/example/notes", working: true, settled: false, modifiedAt: modified },
    { id: "a9000002-0000-4000-8000-000000000002", title: "Only a preview", isPreview: true, folder: "/srv/example/planner", working: false, settled: true, modifiedAt: Date.UTC(2026, 11, 11, 3) },
    { id: "a9000006-0000-4000-8000-000000000006", title: "Background", folder: "/srv/example/notes", working: false, settled: false, modifiedAt: modified },
  ]);
});

test("a transcript's size marks where agy writes next, and a typed step after it is found by its text, or any", async (t) => {
  const root = folder(t), store = antigravityStore(root);
  assert.equal(await transcriptSize(root, ID), 0);
  assert.equal(await typedSince(root, ID, 0), false);
  store.steps(ID, agyLines("Earlier."));
  const baseline = await transcriptSize(root, ID);
  assert.equal(baseline, statSync(transcriptPath(root, ID)).size);
  assert.equal(await typedSince(root, ID, 0, "Earlier."), true);
  assert.equal(await typedSince(root, ID, baseline), false);
  store.typed(ID, "  Next one.  ");
  assert.equal(await typedSince(root, ID, baseline, "Next one."), true);
  assert.equal(await typedSince(root, ID, baseline, "Earlier."), false);
  assert.equal(await typedSince(root, ID, baseline + 1), false);
  // Any USER_INPUT step counts when no text is given, even one without a typed request.
  const after = await transcriptSize(root, ID);
  appendFileSync(transcriptPath(root, ID), JSON.stringify(agyStep(5, 6, "USER_INPUT", { content: "<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>" })) + "\n");
  assert.equal(await typedSince(root, ID, after), true);
});

test("a missing store lists nothing, and one that cannot be read lists nothing and says so", (t) => {
  const root = folder(t);
  assert.deepEqual(summaries(join(root, "absent")), { summaries: [] });
  mkdirSync(join(root, "garbage"));
  writeFileSync(join(root, "garbage", "conversation_summaries.db"), "not a database, but long enough to be read as one by SQLite here");
  assert.deepEqual(summaries(join(root, "garbage")), { summaries: [], unreadable: true });
  mkdirSync(join(root, "changed"));
  antigravityStore(join(root, "changed"));
  writeFileSync(join(root, "changed", "conversation_summaries.db"), "");
  assert.deepEqual(summaries(join(root, "changed")), { summaries: [], unreadable: true });
});

test("a complete subagent message gives a report with its Markdown intact, only on a system step", () => {
  const preamble = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.";
  const body = "## Investigation\n\n**Result**\n\n    content=example\n    </SYSTEM_MESSAGE> quoted";
  for (const separator of [" ", "\n"]) {
    const content = [preamble, "<SYSTEM_MESSAGE>", "[Message]", "timestamp=2026-01-01T00:00:00Z",
      `sender=${ID}`, "priority=MESSAGE_PRIORITY_HIGH", `content=${body}`, "</SYSTEM_MESSAGE>"].join(separator);
    assert.deepEqual(shown([agyStep(1, 1, "SYSTEM_MESSAGE", { content }),
      agyStep(2, 2, "USER_INPUT", { content: `<USER_REQUEST>${content}</USER_REQUEST>` })]), [
      { kind: "note", id: "1", type: "report", text: body },
      { kind: "user", id: "2", text: content },
    ]);
    const code = "    first\n    second";
    assert.deepEqual(shown([agyStep(3, 3, "SYSTEM_MESSAGE", { content: content.replace(body, "\n" + code) })]),
      [{ kind: "note", id: "3", type: "report", text: code }]);
    for (const notice of [content.slice(0, -1), content.replace(ID, "unknown"), content.replace(body, " "), "Notice " + content]) {
      assert.deepEqual(shown([agyStep(3, 3, "SYSTEM_MESSAGE", { content: notice })]),
        [{ kind: "note", id: "3", type: "event", text: notice }]);
    }
  }
});

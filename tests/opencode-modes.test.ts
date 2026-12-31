// OpenCode's permission modes (opencode-modes.ts), and the promise of Ask first: what the user denies stays denied, and
// nothing becomes looser than their own rules.
import assert from "node:assert/strict";
import { test } from "node:test";
import { ASK_FIRST_METADATA, askFirstRules, MAILBOX_TOOLS, matches, modeOf } from "../src/opencode/opencode-modes.ts";
import type { Rule } from "../src/opencode/opencode-server.ts";

type Action = Rule["action"];
const rule = (permission: string, pattern: string, action: Action): Rule => ({ permission, pattern, action });
/** As OpenCode decides (permission/index.ts at 1.18.32): the last rule that matches, else ask. */
const decide = (rules: Rule[], permission: string, pattern: string): Action =>
  rules.findLast((one) => matches(permission, one.permission) && matches(pattern, one.pattern))?.action ?? "ask";
const TOOLS = ["invalid", "question", "bash", "read", "glob", "grep", "edit", "write", "task", "webfetch", "todowrite", "websearch", "skill", "apply_patch"];
/** OpenCode's own rules for `build`, before the user's. */
const OWN = [rule("*", "*", "allow"), rule("doom_loop", "*", "ask"), rule("external_directory", "*", "ask"), rule("external_directory", "/tmp/opencode/*", "allow"), rule("question", "*", "deny"),
  rule("plan_enter", "*", "deny"), rule("plan_exit", "*", "deny"), rule("read", "*", "allow"), rule("read", "*.env", "ask"), rule("read", "*.env.*", "ask"), rule("read", "*.env.example", "allow"),
  rule("question", "*", "allow"), rule("plan_enter", "*", "allow")];

test("without rules of the user's, Ask first asks before what acts, and reads without asking", () => {
  const rules = [...OWN, ...askFirstRules(OWN, TOOLS)], of = (permission: string, pattern = "*") => decide(rules, permission, pattern);
  for (const [permission, pattern] of [["bash", "npm test"], ["edit", "src/a.ts"], ["webfetch", "https://example.test"], ["websearch", "cats"], ["github_create_issue", "*"], ["external_directory", "/etc/*"], ["read", ".env"], ["doom_loop", "bash"]])
    assert.equal(of(permission!, pattern), "ask", permission);
  for (const [permission, pattern] of [["read", "src/a.ts"], ["glob", "**"], ["grep", "x"], ["todowrite", "*"], ["skill", "notes"], ["question", "*"], ["external_directory", "/tmp/opencode/out"], ["read", "a.env.example"]])
    assert.equal(of(permission!, pattern), "allow", permission);
  for (const agent of ["general", "explore", "*"]) assert.equal(of("task", agent), "deny");
});

test("for every way to write the user's rules, a deny stays a deny and nothing becomes looser", () => {
  const strict: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };
  const users: Rule[][] = [
    [], [rule("*", "*", "deny")], [rule("*", "*", "ask")], [rule("bash", "*", "deny")], [rule("*", "secret*", "deny")],
    [rule("bash", "*", "deny"), rule("bash", "git *", "allow")], // a deny before a narrower allow
    [rule("bash", "*", "allow"), rule("bash", "git push *", "deny")], // and after a broader one
    [rule("bash", "git *", "allow"), rule("bash", "git push *", "deny"), rule("bash", "git push origin *", "ask")],
    [rule("read", "secrets/*", "deny"), rule("*", "*", "allow")], // the user opens it again themselves
    [rule("*", "*", "allow"), rule("read", "secrets/*", "deny"), rule("edit", "secrets/*", "deny")],
    [rule("r*", "*", "deny"), rule("read", "docs/*", "allow")], [rule("github_*", "*", "deny"), rule("github_read", "*", "allow")],
    [rule("external_directory", "/etc/*", "deny")], [rule("task", "*", "allow")], [rule("question", "*", "deny"), rule("skill", "private*", "deny")],
    [rule("edit", "*", "deny"), rule("edit", "docs/?.md", "allow")], [rule("bash", "rm (a|b)+ *", "deny")],
  ];
  const permissions = ["bash", "read", "edit", "glob", "grep", "list", "webfetch", "websearch", "todowrite", "question", "skill", "task", "external_directory", "github_read", "github_write", "doom_loop", "my_tool"];
  const patterns = ["*", "git status", "git push", "git push origin main", "ls", "secret", "secrets/key", "docs/a.md", "docs/ab.md", ".env", "/etc/passwd", "private-notes", "rm (a|b)+ x", "general"];
  let kept = 0;
  for (const user of users) for (const own of [OWN, []]) {
    const build = [...own, ...user], rules = [...build, ...askFirstRules(build, TOOLS)];
    for (const permission of permissions) for (const pattern of patterns) {
      const before = decide(build, permission, pattern), after = decide(rules, permission, pattern), where = JSON.stringify({ user, permission, pattern, before, after });
      assert.ok(strict[after] >= strict[before], where);
      if (before === "deny") kept++;
      if (after === "allow") assert.ok(["read", "glob", "grep", "list", "todowrite", "question", "skill", "external_directory"].includes(permission), where);
      if (before === "allow" && permission !== "task") assert.notEqual(after, "deny", where);
    }
  }
  assert.ok(kept > 500);
});

test("rules made again after the user's changed replace the earlier ones whole", () => {
  const first = askFirstRules(OWN, TOOLS), now = [...OWN, rule("bash", "curl *", "deny")], rules = [...now, ...first, ...askFirstRules(now, TOOLS)];
  assert.deepEqual([decide(rules, "bash", "curl example.test"), decide(rules, "bash", "ls"), decide([...now, ...first], "bash", "curl example.test")], ["deny", "ask", "ask"]);
});

test("a tool that is not OpenCode's own is off, also under the name of one that is", () => {
  const user = [...OWN, rule("deploy", "*", "allow")], of = (tools: string[], permission: string) => decide([...user, ...askFirstRules(user, tools)], permission, "x");
  assert.deepEqual([of([...TOOLS, "deploy"], "deploy"), of([...TOOLS, "bash"], "bash"), of([...TOOLS, "write"], "edit"), of([...TOOLS, "execute"], "execute")], ["deny", "deny", "deny", "deny"]);
  assert.deepEqual([of(TOOLS, "bash"), of(TOOLS, "edit")], ["ask", "ask"]);
});

test("the coding mailbox's tools run without a question where the user's own rules allow them, and only those", () => {
  const send = "coding-mailbox_send_to_session", start = "coding-mailbox_start_session", tools = [...TOOLS, ...MAILBOX_TOOLS, start];
  const of = (permission: string, user: Rule[] = [], listed = tools) => { const build = [...OWN, ...user]; return decide([...build, ...askFirstRules(build, listed)], permission, "*"); };
  assert.deepEqual(MAILBOX_TOOLS.map((name) => of(name)), MAILBOX_TOOLS.map(() => "allow"));
  // The user's own rules hold, by the name or by a pattern, and the last one counts.
  for (const name of [send, "coding-mailbox_*", "*"]) for (const action of ["ask", "deny"] as const) assert.equal(of(send, [rule(name, "*", action)]), action, `${name} ${action}`);
  assert.deepEqual([of(send, [rule("*", "*", "deny"), rule(send, "*", "allow")]), of(MAILBOX_TOOLS[1]!, [rule("*", "*", "deny"), rule(send, "*", "allow")])], ["allow", "deny"]);
  assert.equal(decide(askFirstRules([], tools), send, "*"), "ask");
  // Starting a worker asks, unless the user's rules deny it or another plugin took its name too.
  assert.deepEqual([of(start), of(start, [rule(start, "*", "deny")]), of(start, [], [...tools, start])], ["ask", "deny", "deny"]);
  // One whose name another plugin took too, and a name like theirs.
  assert.deepEqual([of(send, [], [...tools, send]), of("coding-mailbox_other", [], [...tools, "coding-mailbox_other"])], ["deny", "deny"]);
  assert.deepEqual([of("bash"), of("task")], ["ask", "deny"]);
  // A session that was in Ask first before the plugin came gets them with the next rules, over the earlier denies.
  assert.equal(decide([...OWN, ...askFirstRules(OWN, [...TOOLS, send, send]), ...askFirstRules(OWN, tools)], send, "*"), "allow");
});

test("a pattern matches as OpenCode matches it", () => {
  for (const [input, pattern, expected] of [["git", "git *", true], ["git push", "git *", true], ["gitk", "git *", false], ["a.b", "a?b", true], ["axb", "a.b", false], ["a\nb", "a*b", true], ["src\\a.ts", "src/*", true], ["READ", "read", false]] as const)
    assert.equal(matches(input, pattern), expected, `${input} ${pattern}`);
});

test("a session's mode comes from OpenCode's own data", () => {
  assert.deepEqual([{ metadata: ASK_FIRST_METADATA, agent: "plan", rules: askFirstRules([], []) }, { agent: "plan" }, { agent: "build" }, { metadata: null, agent: "reviewer" }, {}].map(modeOf), ["ask-first", "plan", "own-rules", "own-rules", "own-rules"]);
});

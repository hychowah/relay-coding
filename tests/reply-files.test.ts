// The files that links in a reply open: what the server gives for a conversation and a path, and refuses.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, linkSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { claudeAgents, claudeLines, codexLines, gitTarget, setup, transcript } from "./fixture.ts";

const MiB = 1024 * 1024;

async function sessions(t: TestContext) {
  const app = await setup(t, (dir) => [gitTarget(dir)]), { dir, request } = app, repo = join(dir, "repo");
  const sessionIn = (folder: string, agent: "claude" | "codex" = "claude") => {
    const id = randomUUID(), lines: Record<string, any>[] = agent === "claude" ? claudeLines.map((line) => ({ ...line, cwd: folder })) : codexLines(id);
    if (agent === "codex") lines[0]!.payload.cwd = folder;
    transcript(dir, agent, id, lines);
    return `/api/conversations/${agent}/${id}/file?`;
  };
  const own = sessionIn(repo);
  const get = (path: string, { session = own, headers = {} } = {}) => request(session + new URLSearchParams({ path }), { headers });
  /** Its status and reason; no refusal names a path or holds a secret. */
  const refused = async (path: string, options?: Parameters<typeof get>[1]) => {
    const answer = await get(path, options), text = await answer.text();
    assert.equal(answer.headers.get("X-File-Type"), null, path);
    assert.ok(!text.includes(dir) && !text.includes("secret-text"), text);
    return [answer.status, JSON.parse(text).error] as const;
  };
  const write = (path: string, bytes: Buffer | string, root = repo) => { mkdirSync(join(root, path, ".."), { recursive: true }); writeFileSync(join(root, path), bytes); };
  return { ...app, repo, sessionIn, get, refused, write };
}
const GONE = "There is no file here to open. It may have moved, or its path may go through a symbolic link.";
const OUTSIDE = "This is not a file in the session's folder.";

test("a file in the session's own worktree is served as bytes that no browser shows as a page of this app, with its type", async (t) => {
  const { dir, sessionIn, get, write, codex } = await sessions(t);
  claudeAgents.ran();
  const files: [string, Buffer | string, string][] = [["private/work/my drawing #1.PDF", "%PDF-1.7 x", "pdf"], ["a.png", Buffer.from("\x89PNG\r\n\x1a\nrest", "latin1"), "png"], ["b.jpeg", Buffer.from([0xff, 0xd8, 0xff, 0]), "jpeg"],
    ["page.html", "<script>alert(1)</script>", "html"], ["README.md", "# Hi", "markdown"], ["notes.txt", "é", "text"], ["src/a.ts", "let a;", "code"], ["Makefile", "all:", "code"], ["constructor", "x", "code"],
    ["drawing.svg", "<svg onload='alert(1)'/>", "code"], ["100%.md", "x", "markdown"]];
  for (const [path, bytes, type] of files) {
    write(path, bytes);
    const answer = await get(path);
    assert.deepEqual([answer.status, ...["X-File-Type", "Content-Type", "Content-Length", "Content-Disposition", "Content-Security-Policy", "X-Content-Type-Options", "Cache-Control"].map((name) => answer.headers.get(name))],
      [200, type, "application/octet-stream", String(Buffer.byteLength(bytes)), "attachment", "default-src 'none'; sandbox", "nosniff", "no-store"], path);
    assert.deepEqual(Buffer.from(await answer.arrayBuffer()), Buffer.from(bytes));
  }
  // Each session reads its own worktree, whatever another holds.
  const fix = sessionIn(join(dir, "repo-fix-x"), "codex");
  assert.equal((await get("README.md", { session: fix })).status, 404);
  write("README.md", "# Fix", join(dir, "repo-fix-x"));
  assert.equal(await (await get("README.md", { session: fix })).text(), "# Fix");
  assert.deepEqual(codex.calls, []);
});

test("a nested repository that the outer one ignores opens, and Git's own files stay closed in both", async (t) => {
  const { repo, get, refused, write } = await sessions(t);
  write(".gitignore", "private/\n");
  write("private/plan.pdf", "%PDF-1.7");
  execFileSync("git", ["init", "-q", join(repo, "private")]);
  assert.equal((await get("private/plan.pdf")).status, 200);
  assert.ok(existsSync(join(repo, "private/.git/config")));
  for (const path of [".git/config", "private/.git/config", "private/.GIT/config", ".git"]) assert.deepEqual(await refused(path), [400, OUTSIDE], path);
});

test("no path leads out of the folder, through a link, or to Claude Code's daemon key", async (t) => {
  const { dir, repo, sessionIn, refused, write, request } = await sessions(t), secret = join(dir, "secret.txt");
  writeFileSync(secret, "secret-text");
  write("notes.txt", "fine");
  symlinkSync(secret, join(repo, "link.txt"));
  symlinkSync(dir, join(repo, "up"));
  symlinkSync(join(repo, "notes.txt"), join(repo, "inside.txt"));
  for (const path of ["../secret.txt", "src/../../secret.txt", secret, join(repo, "notes.txt"), "./notes.txt", "a//b", "a\\b", "", "\0", "x".repeat(4097), `file://${secret}`])
    assert.deepEqual(await refused(path), [400, OUTSIDE], path);
  assert.equal((await request(sessionIn(repo) + "path=%2e%2e%2fsecret.txt")).status, 400);
  assert.equal((await request(sessionIn(repo) + "path=%252e%252e%252fsecret.txt")).status, 404);
  for (const path of ["link.txt", "up/secret.txt", "inside.txt", "missing.txt", "up"]) assert.deepEqual(await refused(path), [404, GONE], path);
  write("folder/a.txt", "x");
  assert.deepEqual(await refused("folder"), [404, GONE]);

  const previous = process.env.CLAUDE_CONFIG_DIR, session = sessionIn(repo, "codex");
  t.after(() => { process.env.CLAUDE_CONFIG_DIR = previous; });
  process.env.CLAUDE_CONFIG_DIR = join(repo, "local-claude");
  write("local-claude/daemon/control.key", "secret-text");
  linkSync(join(repo, "local-claude/daemon/control.key"), join(repo, "key.txt"));
  for (const path of ["local-claude/daemon/control.key", "key.txt"]) assert.deepEqual(await refused(path, { session }), [404, "This file is never shown."], path);
});

test("a file whose contents are not what its name says, that is empty or too large, is refused with the reason", async (t) => {
  const { refused, get, write } = await sessions(t);
  for (const [path, bytes, reason] of [["a.pdf", "<script>", "The file is named .pdf, but its contents are not a PDF."], ["a.png", "GIF89a", "The file is named .png, but its contents are not a PNG picture."],
    ["a.html", Buffer.from([0xff, 0xfe]), "The file is named .html, but its contents are not UTF-8 text."], ["a.zip", "PK\x03\x04\0", "This is not a text file, so it cannot be shown."],
    ["empty.txt", "", "The file is empty."], ["big.pdf", Buffer.concat([Buffer.from("%PDF-"), Buffer.alloc(32 * MiB)]), "The file is larger than 32 MiB."], ["big.html", "x".repeat(32 * MiB + 1), "The file is larger than 32 MiB."],
    ["big.md", "x".repeat(MiB / 2 + 1), "The file is larger than 512 KiB."], ["big.ts", "x".repeat(MiB / 2 + 1), "The file is larger than 512 KiB."]] as const) {
    write(path, bytes);
    assert.deepEqual(await refused(path), [404, reason], path);
  }
  write("full.html", "x".repeat(32 * MiB));
  assert.equal((await get("full.html")).status, 200);
});

test("only the screen itself reads one, for a conversation in a workspace that shows, whose worktree still stands", async (t) => {
  const { dir, repo, get, refused, write, sessionIn, post, request } = await sessions(t);
  write("notes.txt", "fine");
  for (const site of ["cross-site", "same-site", "none"]) assert.equal((await get("notes.txt", { headers: { "Sec-Fetch-Site": site } })).status, 403);
  const answer = await get("notes.txt", { headers: { Origin: "https://elsewhere.test" } });
  assert.equal(answer.headers.get("Access-Control-Allow-Origin"), null);
  assert.equal((await get("notes.txt", { session: `/api/conversations/claude/${randomUUID()}/file?` })).status, 404);
  assert.equal((await request("/api/conversations/claude/nope/file?path=notes.txt")).status, 404);
  assert.equal((await request(`/api/conversations/other/${randomUUID()}/file?path=notes.txt`)).status, 404);

  // Another folder, before and after the user adds it: only its own sessions read it.
  const added = join(dir, "added"), there = sessionIn(added);
  write("plan.txt", "secret-text", added);
  assert.equal((await refused("plan.txt", { session: there }))[0], 404);
  assert.equal((await post("/api/workspaces", { folder: added })).status, 200);
  assert.equal(await (await get("plan.txt", { session: there })).text(), "secret-text");
  for (const path of ["../added/plan.txt", join(added, "plan.txt")]) assert.deepEqual(await refused(path), [400, OUTSIDE]);

  // A worktree that is gone or replaced by a link, by a fresh listing.
  const fix = join(dir, "repo-fix-x"), session = sessionIn(fix);
  write("notes.txt", "fix", fix);
  assert.equal((await get("notes.txt", { session })).status, 200);
  renameSync(fix, join(dir, "moved"));
  symlinkSync(join(dir, "moved"), fix);
  assert.equal((await refused("notes.txt", { session }))[0], 404);
  rmSync(fix);
  renameSync(join(dir, "moved"), fix);
  execFileSync("git", ["-C", repo, "worktree", "remove", "--force", fix], { stdio: "pipe" });
  assert.equal((await refused("notes.txt", { session }))[0], 400);

  await post("/api/workspaces/repo/remove", {});
  assert.equal((await refused("notes.txt"))[0], 404);
});

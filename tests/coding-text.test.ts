// What may not leave in session text: folder paths, private addresses and recognisable keys. Every name, address and key
// here is invented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleaned } from "../src/coding-text.ts";

// Joined here, so that no secret scanner takes an invented key for a real one.
const k = (...parts: string[]) => parts.join("");

/** Each text with what of it must be gone, and what must stay. */
function check(rows: [text: string, gone: string[], stays?: string[]][]) {
  for (const [text, gone, stays = []] of rows) {
    const answer = cleaned(text);
    for (const part of gone) assert.ok(!answer.toLowerCase().includes(part.toLowerCase()), `${JSON.stringify(text)} still has ${part}: ${JSON.stringify(answer)}`);
    for (const part of stays) assert.ok(answer.includes(part), `${JSON.stringify(text)} lost ${part}: ${JSON.stringify(answer)}`);
    assert.equal(cleaned(answer), answer, `cleaning ${JSON.stringify(text)} twice changes it`);
  }
}

test("a folder path goes as a whole, in every form it is written in", () => check([
  ["See /home/robin/plans/secret.md, then go on.", ["robin", "plans", "secret"], ["See [path], then go on."]],
  ["/home", ["home"]],
  ["Look in ~/plans/x and ~robin/plans/y.", ["plans", "robin"], ["Look in [path] and [path]."]],
  ["`/srv/acme/app.ts:12:3` is wrong", ["acme", "app.ts"], ["is wrong"]],
  ["[the file](/srv/acme/a%20b/app.ts)", ["acme", "app.ts"], ["[the file]([path])"]],
  ["[the file](</srv/acme/My Files/app.ts>)", ["acme", "Files"]],
  ["open \"/srv/acme/My Project/notes\" now", ["acme", "Project", "notes"], ["open", "now"]],
  ["it says '/home/robin/My Proj", ["robin", "Proj"]],
  ["{\"cwd\":\"/srv/acme\",\"n\":1}", ["acme"], ["\"n\":1"]],
  ["{\\\"cwd\\\":\\\"/srv/acme/My Project\\\",\\\"n\\\":1}", ["acme", "Project"], ["n"]],
  ["first\\n/srv/acme/x\\n/srv/acme/y", ["acme"], ["first"]],
  ["PATH=/opt/acme/bin:/srv/acme/bin", ["acme"], ["PATH="]],
  ["cc -I/home/robin/include -L/Users/robin/lib", ["robin"], ["cc"]],
  ["//home/robin/x and //srv/acme/y", ["robin", "acme"]],
  ["/srv/acme/[id]/(group)/page.tsx and /srv/acme/<id>/page", ["acme", "group", "page"]],
  ["/srv/acme/a,b/c", ["acme", "b/c"]],
  ["/srv/acme/My\\ Project/x", ["acme", "Project"]],
  ["\\/home\\/robin\\/x", ["robin"]],
  ["file:///home/robin/x.html", ["robin", "x.html"]],
  ["$HOME/plans/x, ${HOME}/plans/y and %USERPROFILE%\\plans", ["plans"]],
  ["C:\\Users\\robin\\plans and C:/Users/robin/plans and D:\\\\work\\\\acme", ["robin", "plans", "acme"]],
  ["C:\\Program Files\\Acme Tool\\x.exe", ["Program", "Files", "Acme", "x.exe"]],
  ["\\\\wsl.localhost\\Ubuntu\\home\\robin and \\\\files\\share\\acme", ["robin", "share", "acme", "Ubuntu"]],
  ["?path=%2Fhome%2Frobin%2Fx and path%3D%2Fhome%2Frobin and %252Fhome%252Frobin and C%3A%5CUsers%5Crobin", ["robin"]],
  ["-home-robin-projects-x and .claude/projects/-Users-robin-x and C--Users-robin-x", ["robin"]],
  ["\u001b[32m/home/robin/x\u001b[0m", ["robin"]],
  ...["@", "@~", "-", "_", "~~", "]", "}", "$", "%", "+", "*", "#", "|", "→", "…", "done."].map((mark): [string, string[]] => [`see ${mark}${mark === "@~" ? "" : "/home"}/robin/x`, ["robin"]]),
  ["\"/usr/bin/env\" and orchestrator:/srv/acme/My", ["env", "acme"]],
]));

test("what only looks like a path stays", () => check([
  ["Run /deliver-change, and/or src/server.ts, ./x/y, ../x/y and @scope/name.", [], ["Run /deliver-change, and/or src/server.ts, ./x/y, ../x/y and @scope/name."]],
  ["1/2 of 24/7, </b>, a // note, <br/> and \"/deliver-change do it\"", [], ["1/2 of 24/7, </b>, a // note, <br/> and \"/deliver-change do it\""]],
  ["~~old~~ about ~5", [], ["~~old~~ about ~5"]],
]));

test("a private address goes, and a public link stays without its sign-in", () => check([
  ["http://localhost:3000/x?y=1 and localhost:8080 and api.localhost:80", ["3000", "8080", "localhost"], ["[address]"]],
  ["127.0.0.1, 10.1.2.3:80, 172.20.1.1, 192.168.4.5/admin, 169.254.1.1, 100.100.20.30, 0.0.0.0:3000", ["127.", "10.1", "172.", "192.", "169.", "100.", "3000", "admin"]],
  ["[::1]:3000, ::1, fd7a:115c:a1e0::1, fe80::1%eth0, ::ffff:10.0.0.1, http://[fd00::5]:80/x", ["::", "fd7a", "115c", "10.0"]],
  ["box.tail1a2b.ts.net, https://nas.local:5001/x, printer.lan and db.internal:5432", ["tail1a2b", "nas", "printer", "db.", "5432"]],
  ["http://devbox:3000/x and ssh robin@devbox and scp robin@devbox:x y", ["devbox", "robin"]],
  ["vscode-remote://wsl+ubuntu/home/robin/x and vscode://file/home/robin/x", ["ubuntu", "robin"]],
  ["postgres://robin:pw12@db.internal/x and postgres://robin:p@w@db.example.com/x", ["robin", "pw12", "p@w", "db.internal"], ["db.example.com/x"]],
  ["https://example.com/a/b?c=d#e and git@github.com:org/repo.git and 8.8.8.8", [], ["https://example.com/a/b?c=d#e", "git@github.com:org/repo.git", "8.8.8.8"]],
  ["https://example.com/?cwd=/home/robin/x&y=1", ["robin"], ["https://example.com/", "y=1"]],
  ["at http://localhost:4000. Or http://192.168.1.5, **http://10.0.0.7:80** and http://10.0.0.8!", ["4000", "localhost", "192.168", "10.0.0"], [". Or", "and"]],
  ["http://10.0.0.1\\nnext and https://example.com\\n/home/robin/x", ["10.0.0", "robin"], ["https://example.com"]],
  ["https://example.com,/home/robin/x https://example.com/a,/home/robin/x https://example.com/a:/home/robin/x https://example.com:/home/robin", ["robin"], ["https://example.com/a"]],
  ["postgres://robin:p/w9@db.example.com/x and editor://ms.remote/home/robin/x", ["robin", "w9"]],
  ["version 10.2.1, 172.1.2.3, config.local.json and .env.local", [], ["version 10.2.1, 172.1.2.3, config.local.json and .env.local"]],
]));

test("a recognisable key goes", () => {
  const body = "Ab3dEf6hIj9kLmN0pQrStUvWxYz12345";
  for (const key of [k("sk", "-proj-", body), k("sk", "-ant-", body), k("sk_", "live_", body), ..."pousr".split("").map((kind) => k("gh", kind, "_", body)), k("github", "_pat_", body), k("xo", "xb-1-", body),
    k("AK", "IAABCDEFGHIJKLMNOP"), k("AS", "IAABCDEFGHIJKLMNOP"), k("ts", "key-auth-", body), k("h", "f_", body), k("np", "m_", body), k("AI", "za", body), k("gl", "pat-", body), k("ey", "J", body, ".", "ey", "J", body, ".", body)])
    for (const text of [key, `the key ${key} here`, `"${key}"`, `x=${key}&y=1`, `https://example.com/?a=${key}`, `/srv/acme/${key}`, `**${key}**`]) check([[text, [key, body]]]);
  check([
    [`Authorization: Bearer ${body}`, [body]], [`-H 'Authorization: Basic cm9iaW46cHcxMg=='`, ["cm9iaW4"]], ["Bearer abcdefghijklmnopqrst", ["abcdefgh"]],
    ["password=hunter2 and PASSWD: hunter3", ["hunter2", "hunter3"], ["password=", "and"]],
    ["{\"password\": \"my pass word\", \"x\": 1}", ["my pass", "word\","], ["\"x\": 1"]],
    ["{\\\"api_key\\\":\\\"abc12\\\",\\\"x\\\":1}", ["abc12"], ["x"]],
    ["MY_API_KEY=abc DB_PASSWORD='d e f' client-secret: xyz1", ["abc", "d e f", "xyz1"]],
    ["login --password hunter2 --token abc12 -v", ["hunter2", "abc12"], ["-v"]],
    ["https://example.com/?token=abc12&x=1", ["abc12"], ["x=1"]],
    [`${k("-----BEGIN ", "PRIVATE KEY-----")}\nMIIabc\n${k("-----END ", "PRIVATE KEY-----")} after`, ["MIIabc"], ["after"]],
    [`${k("-----BEGIN RSA ", "PRIVATE KEY-----")} MIIabc MIIdef`, ["MIIabc", "MIIdef"]],
    ["maxTokens: 5000, task-list, the token: string, sk-learn is a library, see 8d26975", [], ["maxTokens: 5000, task-list, the token: string, sk-learn is a library, see 8d26975"]],
  ]);
});

test("a key, an address or a path counts after an escaped line break, a colour code and a percent sign's code too", () => {
  const key = k("sk", "-proj-Ab3dEf6hIj9kLmN0pQrStUvWxYz");
  for (const item of [key, k("gh", "p_Ab3dEf6hIj9kLmN0pQrStUv"), "10.9.8.7 nas", "192.168.1.20", "fd7a:115c::5", "localhost:3000", "box.tail1a2b.ts.net", "robin@devbox", "Cookie: session=Ab3dEf", "DB_PASSWORD=Ab3dEf", "/home/robin/x", "~/robin"]) {
    const gone = /Ab3dEf|9\.8|192|7a|3000|tail|devbox|robin/;
    for (const text of [JSON.stringify({ command: `cat <<E\n${item}\n\t${item}\nE` }, null, 2), JSON.stringify(JSON.stringify({ x: `a\n${item}` })), `\x1b[32m${item}\x1b[0m`, `\x1b[1;32m${item}`, `a%20${item}`]) assert.doesNotMatch(cleaned(text), gone, text);
  }
});

test("a secret with a name goes in Markdown, code, tables and env files", () => check([
  ...["**Password:** hunter2", "- **Token:** hunter2", "**Password**: hunter2", "__Password__: `hunter2`", "| password | hunter2 |", "`password`: hunter2", "password := \"hunter2\"", "password == \"hunter2\"", "'password' => 'hunter2'",
    "password: str = \"hunter2\"", "const token: string = \"hunter2\"", "token = f\"hunter2\"", "token = b'hunter2'", "PASSWORD=$'hunter2'", "password: |\n  hunter2", "{\"password\": \"ab\\\"hunter2\"}", "DB_PASS=hunter2", "SMTP_PASS: hunter2",
    "secretKey: \"hunter2\"", "tokenValue=hunter2", "password='it\\'s hunter2'", "password: abcd=hunter2"].map((text): [string, string[]] => [text, ["hunter2"]]),
  ["884 tests pass: 884, fail: 0, and the tokens used: 53,000", [], ["884 tests pass: 884, fail: 0, and the tokens used: 53,000"]],
]));

test("a private address inside a public link goes, and a link in a link is looked at", () => check([
  ["https://example.com/cb?redirect_uri=http://192.168.1.5:3000/callback&x=1", ["192.168", "3000"], ["https://example.com/cb", "x=1"]],
  ["https://example.com/cb?redirect_uri=http%3A%2F%2F192.168.1.5%3A3000 https://example.com/cb?u=http%3A%2F%2Fdevbox.tail1a2b.ts.net%3A3000%2Fcb https://example.com/cb?u=http%3A%2F%2Fdevbox%3A3000", ["192.168", "tail1a2b", "devbox"]],
  ["https://example.com/?host=10.0.0.5&x=box.tail1a2b.ts.net https://example.com/10.0.0.5/y#10.0.0.6", ["10.0.0", "tail1a2b"]],
  ["mongodb://a.example.com:27017,10.0.0.5:27017/x http://app.192.168.1.5.nip.io:3000/ http://192-168-1-5.nip.io/", ["10.0.0", "192"]],
  ["https://example.com/a?next=https://example.org/b", [], ["https://example.com/a?next=https://example.org/b"]],
]));

test("a sign-in on a machine goes, and a package's version stays", () => check([
  ["ssh -i key robin@devbox uptime; ssh -p 22 -i ~/.ssh/id robin@devbox; ssh robin@box.example.com", ["robin", "devbox", "box.example"], ["uptime"]],
  ["npm i foo@latest hono@4.13.18 and bob@example.com", [], ["npm i foo@latest hono@4.13.18 and bob@example.com"]],
  ["open http://nas.loc", ["nas"]],
]));

test("a path goes in quotes with other marks in it, after letters of other scripts, and as git or a relative climb writes it", () => check([
  ["\"/Users/robin/Robin's Files/secret/x\"", ["robin", "Files", "secret"]], ["\"file:///home/robin/My Files/a.html\"", ["robin", "Files"]], ["“/home/robin/My Files/plan.md” ok", ["robin", "Files"], ["ok"]], ["'--cwd=/srv/acme/My Files/x'", ["acme", "Files"]],
  ["路径是/home/robin/x 在~/plans/x 文件在C:\\Users\\robin\\x", ["robin", "plans"]],
  ["../../home/robin/plans and ln -s ../../../Users/robin/plans x", ["robin", "plans"]],
  ["diff --git a/home/robin/x b/home/robin/y", ["robin"]],
  ["../../data/x and ../src/y", [], ["../../data/x and ../src/y"]],
]));

test("what an earlier cut left of a key or an address at the end of a text goes too", () => check([
  [k("the key sk", "-pro"), ["sk-pro"]], [k("the key gh", "p_Ab3…"), ["Ab3"]], [k("key AK", "IAAB"), ["AB"]],
  ["open 192.168.4", ["192.168"]], ["open http://192.168", ["192.168"]], ["open 10.1.2.", ["10.1"]], ["at box.tail1a2b.ts.n", ["tail1a2b"]], ["at fd7a:115c", ["115c"]], ["password=hun", ["hun"]],
]));

test("every text in a value is cleaned, its other parts are as they were, and control characters go", () => {
  const value = { a: ["/home/robin/x", { b: { c: "10.1.2.3" } }], n: 5, yes: true, none: null, id: "claude:c1000001-0000-4000-8000-000000000001", "new field": "~/x/y" };
  assert.deepEqual(cleaned(value), { a: ["[path]", { b: { c: "[address]" } }], n: 5, yes: true, none: null, id: value.id, "new field": "[path]" });
  assert.equal(cleaned("a\u0000b\u202ec\tnew\nline \ud800"), "abc\tnew\nline \ufffd");
  assert.ok(!cleaned("/ho\u200bme/robin/x and 10.1\u0000.2.3").match(/robin|10\.1/), "what shows nothing cannot split a path or an address");
});

test("a long text is cleaned in a short time", () => {
  for (const part of ["a", "/", "a/", "-", "a.", "@", "%2F", "sk-", "password", "1.", ":", "\\", "\"/a/", "http://", "~", "(", "ey", "[", " ", "-1 ", "-1 -2 ", "-a ", "password_", "password ", "--token ", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----", "ssh ", "ssh a@", "\"password\": \"", "a@", "a.local", "https://a.b/?", "\\n", "../", "'/a/", "password: str ", "=", "|"]) {
    const began = performance.now();
    cleaned(part.repeat(Math.ceil(100_000 / part.length)));
    assert.ok(performance.now() - began < 2_000, `${JSON.stringify(part)} took ${Math.round(performance.now() - began)} ms`);
  }
});

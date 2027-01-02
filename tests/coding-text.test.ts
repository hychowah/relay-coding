// What may not leave in session text: folder paths, private addresses and recognisable keys. Every name, address and key
// here is invented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { cleaned } from "../src/coding-text.ts";

// Joined here, so that no secret scanner takes an invented key for a real one.
const k = (...parts: string[]) => parts.join("");

/** Each text with what of it must be gone, and what must stay. */
function check(rows: [text: string, gone: string[], stays?: string[]][], cameAs?: () => "line" | "cut") {
  for (const [text, gone, stays = []] of rows) {
    const answer = cleaned(text, cameAs);
    for (const part of gone) assert.ok(!answer.toLowerCase().includes(part.toLowerCase()), `${JSON.stringify(text)} still has ${part}: ${JSON.stringify(answer)}`);
    for (const part of stays) assert.ok(answer.includes(part), `${JSON.stringify(text)} lost ${part}: ${JSON.stringify(answer)}`);
    assert.equal(cleaned(answer, cameAs), answer, `cleaning ${JSON.stringify(text)} twice changes it`);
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
]));

test("a path goes in quotes with other marks in it, after letters of other scripts, and as git or a relative climb writes it", () => check([
  ["\"/Users/robin/Robin's Files/secret/x\"", ["robin", "Files", "secret"]], ["\"file:///home/robin/My Files/a.html\"", ["robin", "Files"]], ["“/home/robin/My Files/plan.md” ok", ["robin", "Files"], ["ok"]], ["'--cwd=/srv/acme/My Files/x'", ["acme", "Files"]],
  ["路径是/home/robin/x 在~/plans/x 文件在C:\\Users\\robin\\x", ["robin", "plans"]],
  ["../../home/robin/plans and ln -s ../../../Users/robin/plans x", ["robin", "plans"]],
  ["diff --git a/home/robin/x b/home/robin/y", ["robin"]],
  ["../../data/x and ../src/y", [], ["../../data/x and ../src/y"]],
]));

test("colour codes and typed escapes hide nothing, and what is left keeps its spelling", () => {
  const key = k("gh", "p_Ab3dEf6hIj9kLmN0pQrStUv"), gone = ["robin", "10.9", "hunter2", "Ab3d"];
  check([
    ...["\x1b[35m\x1b[K/home/robin/x.ts\x1b[m\x1b[K:3", "\x1b[K10.9.8.7 up", "\x1b[1mpassword\x1b[0m: hunter2", `${key.slice(0, 9)}\x1b[0m${key.slice(9)}`, "/home/\x1b[1m\x1b[31mrobin\x1b[0m/x", "/ho\x1b[1mme/robin/x", "a\x1b[32m/srv/robin", "\x1b(B/home/robin", "\x1b]8;;file:///home/robin/x\x07link\x1b]8;;\x07",
      "cat x \\u003e/home/robin/x", `a\\u0026${key}`, "\\u002210.9.8.7\\u0022", "password\\u003dhunter2", "host\\u003d10.9.8.7", ...["\\033", "\\x1b", "\\e", "\\u001b"].flatMap((esc) => [`${esc}[32m/home/robin/x`, `${esc}[32m${key}`, `${esc}[32m10.9.8.7`]),
      "&#47;home&#x2f;robin", "password%3Dhunter2", key.replace("_", "\\_"), "／home／robin／x", "１０.9.8.7", ...["\u034f", "\u061c", "\u180e", "\ufe0f"].map((mark) => `/ho${mark}me/robin and ${key.slice(0, 9)}${mark}${key.slice(9)}`)].map((text): [string, string[]] => [text, gone]),
    ["printf '\\033[32mok\\n' > /home/robin/x", gone, ["printf '\\033[32mok\\n' > [path]"]],
    ["grep '\\bfoo\\.ts\\b' a%20b \\u003c", [], ["grep '\\bfoo\\.ts\\b' a%20b \\u003c"]],
  ]);
});

test("JSON is cleaned by its values, and the next command stays", () => {
  const command = (text: string) => JSON.parse(cleaned(`Bash\n${JSON.stringify({ command: text }, null, 2)}`).slice(5)).command;
  assert.equal(command("cd /srv/acme\nrm -rf build"), "cd [path]\nrm -rf build");
  assert.equal(command("cat /srv/acme/x\ngit push --force origin main"), "cat [path]\ngit push --force origin main");
  assert.equal(command("export TOKEN=abc\nrm -rf build"), "export TOKEN=[key]\nrm -rf build");
  assert.equal(command("/srv/acme/run --all && rm -rf build"), "[path] --all && rm -rf build");
  assert.equal(command("bash -c \"/srv/acme/run.sh && rm -rf build\""), "bash -c \"[path] && rm -rf build\"");
  assert.equal(command("curl -d \"{\\\"password\\\":\\\"hunter2\\\"}\" https://example.com"), "curl -d \"{\\\"password\\\":\\\"[key]\\\"}\" https://example.com");
  // Cut off, it is no JSON any more.
  for (const [text, clean] of [["cd /srv/acme\nrm -rf build", "cd [path]\\nrm -rf build"], ["type C:\\Users\\robin\\x\nrm -rf build", "type [path]\\nrm -rf build"]] as const) assert.equal(cleaned(JSON.stringify({ command: text }).slice(0, -1)), `{"command":"${clean}"`);
  const value = { password: "hunter2", list: { tokens: ["hunter2"] }, env: [{ name: "DB_PASSWORD", value: "hunter2" }], deep: JSON.stringify({ a: JSON.stringify({ secret: "hunter2" }) }), cwd: "/srv/acme/My Files", "/home/robin": 1, n: 5, type: "string" };
  const answer = cleaned(JSON.stringify(value));
  assert.doesNotMatch(answer, /hunter2|acme|Files|robin/);
  assert.match(answer, /"n":5,"type":"string"/);
  const same = "{ \"a\":  [1, 2.0] }";
  assert.equal(cleaned(same), same);
});

test("more secrets with a name, options of commands, and keys by their beginning or their look", () => {
  const body = "Ab3dEf6hIj9kLmN0pQrStUvWxYz12345";
  check([
    ...["API key: hunter2", "| API key | hunter2 |", "| name | password |\n|---|---|\n| bob | hunter2 |", "AWS Secret Access Key: hunter2", "PASS=hunter2", "pass: hunter2", "password1=hunter2", "passwords: hunter2", "AUTH_KEY=hunter2", "ENCRYPTION_KEY=hunter2",
      "--db-password hunter2", "--client-secret hunter2", "--access-token hunter2", "curl -u robin:hunter2 https://example.com", "sshpass -p hunter2 ssh x", "mysql -u root -phunter2", "<password>hunter2</password>", "password: [\"hunter2\"]", "password = \"\"\"hunter2\"\"\"", "Cookie: a=\"hunter2\"; b=hunter2",
      "password%3Dhunter2", "- name: DB_PASSWORD\n  value: hunter2", "password: |\n  one\n  hunter2\nafter", "Authorization: hunter2", "Authorization: Token hunter2", "https://example.com/x?sig=hunter2&X-Amz-Signature=hunter2"].map((text): [string, string[]] => [text, ["hunter2"]]),
    ...[["GOC", "SPX-"], ["gs", "k_"], ["xa", "i-"], ["hv", "s."], ["fig", "d_"], ["lin_", "api_"], ["nt", "n_"], ["gl", "rt-"], ["AT", "ATT3x"], ["sb_", "secret_"], ["nv", "api-"], ["PM", "AK-"], ["https://hooks.slack.com/", "services/T0/B0/"], ["https://discord.com/", "api/webhooks/1/"], ["unknown", "_"]]
      .map((parts): [string, string[]] => [`x ${k(...parts, body)} y`, [body]]),
    ...["see 8d269751234567890abcdef1234567890abcdef1 and c1000001-0000-4000-8000-000000000001", `opencode:ses_0123456789ab${"Ab3dEf6hIj9kLm"}`, "createCodingHistoryForTwoProjects2And3Sessions4", "bug report 2026-12-29T08-05-40-918Z-2a654ca4"].map((text): [string, string[], string[]] => [text, [], [text]]),
  ]);
});

test("a secret goes with words between its name and its value, set in a shell, and whole with base64's marks", () => {
  const key = k("Ab3dEf6hIj9kLmN0", "+/", "Ab3dEf6hIj9kLm", "="), hex = "9f8e7d6c5b4a39281706f5e4d3c2b1a0";
  check([
    ...["DB password (staging): hunter2", "**Password** (admin): `hunter2`", "password for staging: hunter2", "password for the staging database = hunter2", "AWS Secret Access Key [None]: hunter2",
      "set -x API_KEY hunter2", "set -gx OPENAI_API_KEY 'hunter2'", "setx API_TOKEN hunter2", "curl -ubob:hunter2 https://example.com", "curl -s -ubob:hunter2 https://example.com"].map((text): [string, string[]] => [text, ["hunter2"]]),
    ...[`value ${key} end`, `VALUE=${key}`, `"${key}"`, `sha512-${key}`, k("qQv0w225822YCw5eRc6TjJxi", "/y1fEuPXYFrFbbwjups=")].map((text): [string, string[]] => [text, ["Ab3dEf", "Ij9k", "y1fEu", "="].filter((part) => part !== "=" || !text.startsWith("VALUE"))]),
    [`key: ${hex}`, [hex]], [`api key ${hex}`, [hex]], [k("ls", "v2_pt_", hex, "_9f8e7d6c5b"), [hex]],
    ...["src/components/Button2/Index3PageForTwo4Users", "feature/AB12-Fix3Login/Part2OfThe4Changes", "yes/no/maybe+perhaps/orSomethingElse=", "packages/Web2App/src/Main3View/Row4Cell", "Set the API key in the form", "set -e; npm test", "The password for staging is in the vault",
      "md5 9f8e7d6c5b4a39281706f5e4d3c2b1a0", "run tests (unit): all pass",
      "if 'password' in data:\n    save(data)", "if 'token' in config:\n    shutil.rmtree(config.root)", "if token in seen: continue", "getToken(id: string): Promise<string>", "verifyToken(req, res): void", "token[i] = next;", "hashPassword(input) === stored",
      "Unexpected token in config.json:12:5", "Unexpected token at line 5: expected a semicolon", "the token [12]: next", "Unexpected token (12:4): missing brace", "UI/V2/Tab3View/Row4CellView.cs"].map((text): [string, string[], string[]] => [text, [], [text]]),
  ]);
});

test("a path in a file's link, with backslashes and as Claude Code names it, and an address in any company", () => check([
  ["file:///home/robin/app/(group)/x.tsx cd ~\\robin $env:HOME\\robin .claude/projects/-data-robin-x/a.jsonl https://example.com/open/%2Fhome%2Frobin%2Facme https://example.com/x%2Fhome%2Frobin", ["robin", "group"], ["https://example.com/open/"]],
  ["_10.9.8.7_ _nas.local_ addr:fd7a:115c::5 ip-10-0-0-5 büro.local", ["10.9", "nas", "fd7a", "10-0", "büro"]],
  ["fix-box.tail1a2b.ts.net-timeout and fix-nas.local-backup, but localhost-only and config.local.json", ["tail1a2b", "fix-nas"], ["-timeout", "-backup", "localhost-only and config.local.json"]],
  ["docker-compose.local-dev.yml src/server.internal-routes.ts config.local-example.json", [], ["docker-compose.local-dev.yml src/server.internal-routes.ts config.local-example.json"]],
  ["version 10.0.0 in ./home/x and 192.168.1.x", [], ["version 10.0.0 in ./home/x and 192.168.1.x"]],
]));

test("an ordinary sentence keeps its words", () => check(["The cookie = session only. Shall I delete the production database?", "set-cookie: is missing. Shall I?", "Authorization: do you want roles or scopes?", "Authorization: see docs/auth.md, then decide.", "We now run npm 10.2.1.",
  "Which sign-in: password | token | passkey?", "Basic internationalization works", "a – b — c… and 50%de"].map((text): [string, string[], string[]] => [text, [], [text]])));

test("in a text that was cut, what is left of a key or an address at its end goes too", () => check([
  [k("the key sk", "-pro"), ["sk-pro"]], [k("the key gh", "p_Ab3…"), ["Ab3"]], [k("key AK", "IAAB"), ["AB"]],
  ["open 192.168.4", ["192.168"]], ["open http://192.168", ["192.168"]], ["open 10.1.2.", ["10.1"]], ["at box.tail1a2b.ts.n", ["tail1a2b"]], ["at box-x.ta", ["box"]], ["open https://box-x.tail1", ["box"]], [k("eyJhbGciOiJIUzI1NiIsInR5", ".eyJzdWIiOiIxMjM0NTY3ODkw.", "Ab3dEf6hIj9k"), ["Ab3dEf"]], ["at fd7a:115c", ["115c"]], ["password=hun", ["hun"]],
  ["open http://nas.loc", ["nas"]],
], () => "line"));

test("what is left of a random key at a cut end goes in a short text and over several lines too, and a name with a number stays", () => {
  const R = k("Ab3dEf6h", "Ij9kLmN0p", "QrStUv");
  check([[`The value: ${R}`, [R]], [`Which one?\nThis?\n${R}`, [R]], [`x ${k("Ab3dEf6h", "+/Ij9kLm")}`, ["Ab3dEf6h", "Ij9kLm"]], [`see docs/${R}`, [R], ["see docs/"]],
    ...["Support iPhone15Pro", "Move to ES2022Modules", "Fix Button2/Index3Page", "Fix PROJ-1234-login-redirect", "Merge Phase2-sidebar-refresh", "Fix A11y-I18n", "Update S3-EC2-sync", "Use Postgres16-with-pgvector", "Release2026Notes", "Web3-Frontend-Monorepo", "Call createSession2ForUsers"].map((text): [string, string[], string[]] => [text, [], [text]])], () => "cut");
  // Only what was made one line lost the line ends that end a form.
  const piped = "cat x | grep password | sort -u";
  assert.equal(cleaned(piped, () => "cut"), piped);
});

test("every text in a value is cleaned, its other parts are as they were, and control characters go", () => {
  const value = { a: ["/home/robin/x", { b: { c: "10.1.2.3" } }], n: 5, yes: true, none: null, id: "claude:c1000001-0000-4000-8000-000000000001", "new field": "~/x/y" };
  assert.deepEqual(cleaned(value), { a: ["[path]", { b: { c: "[address]" } }], n: 5, yes: true, none: null, id: value.id, "new field": "[path]" });
  assert.equal(cleaned("a\u0000b\u202ec\tnew\nline \ud800"), "abc\tnew\nline \ufffd");
  assert.ok(!cleaned("/ho\u200bme/robin/x and 10.1\u0000.2.3").match(/robin|10\.1/), "what shows nothing cannot split a path or an address");
});

test("a typed title of a terminal takes no words with it, and without its end only its beginning goes", () => {
  for (const text of [String.raw`printf '\033]0;build\007'; rm -rf build; git push --force`, String.raw`Add printf '\e]0;%s\a' to the prompt. Shall I drop the table?`, String.raw`the \x1b_ and \x1bP forms. Shall I?`, "Bash\n" + JSON.stringify({ command: String.raw`printf '\033]0;build\007'; rm -rf build` }, null, 2)]) assert.equal(cleaned(text), text);
  assert.equal(cleaned("a \x1b]0;title and more. Shall I?"), "a 0;title and more. Shall I?");
  assert.equal(cleaned("a \x1b]0;title\x07b \x1b[1mc\x1b[0m"), "a b c");
});

test("what is taken does not come back with its neighbours, whatever codes it was written in", () => {
  for (const [text, says] of [["https://example.com/?cwd=%2Fhome%2F%E5%BC%A0%E4%B8%89%26x%3D1", "https://example.com/?cwd=[path]%26x%3D1"], ["password%3Dhunter%21%40%23%26user%3Dx", "password%3D[key]%26user%3Dx"], ["Authorization%3A%20Bearer%20hunter2abc and", "Authorization%3A%20[key] and"]]) assert.equal(cleaned(text), says);
});

test("a path of Windows goes whole after a typed line break, tab or colour code", () => {
  for (const [text, says] of [[String.raw`it says {"out":"done\nC:\\Users\\robin\\notes\\x.txt"} ok`, String.raw`it says {"out":"done\n[path]"} ok`], [String.raw`echo "done\nC:\Users\robin\x"`, String.raw`echo "done\n[path]"`], [String.raw`{"a":"x\tD:\\work\\robin"} ok`, String.raw`{"a":"x\t[path]"} ok`],
    [String.raw`x\n~\\robin\\x ok`, String.raw`x\n[path] ok`], [String.raw`x\n\\\\nas\\robin\\x ok`, String.raw`x\n[path] ok`], [String.raw`\u001b[32mC:\\Users\\robin\\x ok`, String.raw`\u001b[32m[path] ok`]]) assert.equal(cleaned(text), says);
});

test("a secret set through a subscript or in a list of options goes", () => check([
  ["os.environ[\"API_KEY\"]=\"hunter2\"", ["hunter2"]], ["process.env['API_KEY'] = 'hunter2'; run()", ["hunter2"], ["; run()"]], ["config[\"password\"] = \"hunter2\"", ["hunter2"]], ["headers['Authorization'] = 'hunter2'", ["hunter2"]],
  ["CMD [\"run\", \"--password\", \"hunter2\", \"now\"]", ["hunter2"], ["now"]], ["[\"--token\",\"hunter2\",\"-v\"]", ["hunter2"], ["-v"]], ["docker login -u x -p hunter2 example.com", ["hunter2"], ["example.com"]], ["mysql --password hunter2 -e x", ["hunter2"], ["mysql --password [key] -e x"]],
]));

test("the name of a secret in Markdown takes nothing of the sentence after it", () => {
  for (const text of ["I left `API_KEY=` empty in .env. Shall I deploy to production?", "Rename `token:` to `accessToken:` and then drop the table. OK?", "- `password:` the user's word\n- `name:` the user's name\n\nShall I migrate?"]) assert.equal(cleaned(text), text);
  assert.equal(cleaned("grep for `-----BEGIN PRIVATE KEY-----` found none. Shall I go on?"), "grep for `[key]` found none. Shall I go on?");
  assert.equal(cleaned(`${k("-----BEGIN PRIV", "ATE KEY-----")}\nMIIEvQIBADANBgkqhkiG9w0BAQ\nAb3dEf+/x9\n\nShall I go on?`), "[key]\n\nShall I go on?");
});

test("JSON keeps all it does not take as it was written", () => {
  for (const [text, says] of [["{\"password\":123456}", "{\"password\":\"[key]\"}"], ["{\"password\":\"hunter2\",\"password\":\"\"}", "{\"password\":\"[key]\",\"password\":\"\"}"], ["{\"/home/a/x\":1,\"/home/b/x\":2}", "{\"[path]\":1,\"[path]\":2}"],
    ["{ \"id\":12345678901234567890, \"v\":1.10,\"cwd\":\"/home/robin\" }", "{ \"id\":12345678901234567890, \"v\":1.10,\"cwd\":\"[path]\" }"], ["[{\"value\":[\"hunter2\",{\"a\":7}],\"name\":\"DB_PASSWORD\"}]", "[{\"value\":[\"[key]\",{\"a\":\"[key]\"}],\"name\":\"DB_PASSWORD\"}]"]]) assert.equal(cleaned(text), says);
  const deep = `${"[".repeat(6000)}"/home/robin/x"${"]".repeat(6000)}`;
  assert.equal(cleaned(deep), deep.replace("/home/robin/x", "[path]"));
});

/** Whether `answer` is `text` with a mark for every part that is not there. Only what a terminal never shows may go without
    one, which is told here by forms of its own. */
function accounts(text: string, answer: string): boolean {
  const shown = text.replace(/\x1b\[[\d;]*m|\x1b\][^\x07\x1b\n]*\x07|\x1b\]|[\u200b\u00ad\x00]/g, ""), parts = answer.split(/(?:\\*["'`])?\[(?:path|address|key)\](?:\\*["'`])?/);
  if (parts.length === 1) return shown === answer;
  if (!shown.startsWith(parts[0]!)) return false;
  let at = parts[0]!.length;
  for (const part of parts.slice(1, -1)) { const next = shown.indexOf(part, at + 1); if (next < 0) return false; at = next + part.length; }
  return shown.endsWith(parts.at(-1)!) && shown.length - parts.at(-1)!.length > at;
}

test("no word goes without a mark in its place", () => {
  assert.ok(accounts("a /x/y b", "a [path] b") && !accounts("a b c", "a c") && !accounts("a /x/y b c", "a [path] c d") && !accounts("a b", "a [key]b"));
  const parts = ["/home/robin/x", "~/robin", "C:\\\\Users\\\\robin", "10.9.8.7", "http://nas:3000/x", "password=", "password: ", "`token:` ", "token='", "\"API_KEY\"", "]=", "--password ", "Authorization: ", "Bearer ", "cookie: a=b; ", k("-----BEGIN PRIV", "ATE KEY-----"), "https://a:b@example.com/", "ssh a@box",
    "\"", "'", "`", "[", "]", "{", "}", "(", ")", "<", ">", "|", ",", ":", "=", "&", "%20", "%2Fhome%2F", "%E5%BC%A0", "%26x%3D", "%FF", "&#47;", "\\n", "\\t", "\\a", "\\007", "\\\"", "\\\\", "\\e]0;", "\\033[1m", "\\u001b[0m", "\\u003e", "\x1b[1m", "\x1b]0;", "\x07", "\u200b", "\uff0c", "\uff1d", "\n", "\n\n", " ", " ", " ", "\t"];
  let seed = 11;
  // Mulberry32: the same texts in every run, and no short circle.
  const pick = (count: number) => { let n = Math.imul((seed = (seed + 0x6d2b79f5) | 0) ^ (seed >>> 15), seed | 1); n ^= n + Math.imul(n ^ (n >>> 7), n | 61); return ((n ^ (n >>> 14)) >>> 0) % count; };
  for (let round = 0; round < 40_000; round++) {
    let text = "";
    for (let index = 0, count = 3 + pick(14); index < count; index++) text += parts[pick(parts.length)]! + (pick(2) ? `word${index}` : "");
    if (text.includes("\x07")) text = text.replaceAll("\x07", text.includes("\x1b]") ? "\x07" : "");
    const answer = cleaned(text), bare = text.replace(/(\x1b\][^\x07\x1b\n]*\x07)|\x07/g, "$1");
    assert.ok(accounts(bare, answer), `${JSON.stringify(text)} became ${JSON.stringify(answer)}`);
    if (round % 4) continue;
    // The same as values of JSON, which a way of its own cleans.
    const inside = JSON.parse(cleaned(JSON.stringify({ first: bare, more: [bare, 7] })));
    assert.deepEqual([Object.keys(inside), inside.more.length, inside.more[1]], [["first", "more"], 2, 7]);
    for (const value of [inside.first, inside.more[0]]) assert.ok(accounts(bare, value), `in JSON, ${JSON.stringify(bare)} became ${JSON.stringify(value)}`);
  }
});

test("a long text is cleaned in a short time", () => {
  for (const part of ["a", "/", "a/", "-", "a.", "@", "%2F", "sk-", "password", "1.", ":", "\\", "\"/a/", "http://", "~", "(", "ey", "[", " ", "-1 ", "-1 -2 ", "-a ", "password_", "password ", "--token ", "-----BEGIN ", "-----BEGIN PRIVATE KEY-----", "ssh ", "ssh a@", "\"password\": \"", "a@", "a.local", "https://a.b/?", "\\n", "../", "'/a/", "password: str ", "=", "|", "http://a.b/", "1a.tail1a", "\\u003e", "\x1b[1m", "{\"a\":", "| a ", "password|"]) {
    const began = performance.now();
    cleaned(part.repeat(Math.ceil(100_000 / part.length)));
    assert.ok(performance.now() - began < 2_000, `${JSON.stringify(part)} took ${Math.round(performance.now() - began)} ms`);
  }
});

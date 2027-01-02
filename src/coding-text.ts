// The one cleaning step for session text that leaves for Relay's agent: folder paths, private addresses and recognisable
// keys. It knows texts only, and not which of them may leave (coding-history.ts).
//
// A text is looked at as what it says: JSON by its values, and other text with its colour codes gone and its typed escapes
// (`\n`, `\u003e`, `%2F`) read. What had nothing to take keeps its own spelling. It takes what it recognises and can miss
// the rest (docs/api.md). In doubt it takes too much. No word goes without a mark in its place:
// only characters that show nothing do, and what a terminal never shows, such as a colour code or a whole window title.
// Texts must come here whole,
// because a key that was shortened in the middle, or whose marks were removed, has no form left to recognise. One that the
// app or an agent's program may have cut at its end (`cameAs`) still counts by its beginning.

const PATH = "[path]", ADDRESS = "[address]", KEY = "[key]";
type Rule = [form: RegExp, instead: string | ((...match: string[]) => string)] | ((text: string) => string);
/** The end of a text that was cut, also where the app put "…". In a whole text nothing counts by its beginning alone. */
const endOf = (cut: boolean) => cut ? "(?=…?\\s*$)" : "(?!)";
/** Rules for a whole text and for one that was cut at its end. */
const both = (rules: (end: string) => Rule[]) => ({ whole: rules(endOf(false)), cut: rules(endOf(true)) });

// Stands, only while a text is cleaned, where a colour code was between two characters of words, and for a space written as
// `%20`. A word can begin there, or go on. `whole` takes it out of every text first.
const B = "\\u0001";

// ---- Keys ----
// What names a secret. `pass` alone counts only as a name of its own, because tests pass too.
const NAME = `(?:password|passwd|passphrase|passcode|(?:(?<=[_-])|(?<![\\w]|[A-Za-z] ))pass|pwd|secret|token|(?:api|access|private|secret|auth|encryption|signing|account)[ ._-]?key|credential)`;
// What may follow it in the same name.
const MORE = "s?(?:[_-]\\w{1,40}|key|value|\\d{1,3})?";
// What stands between a name and its value: a mark or several, a type, a YAML or XML form, with Markdown's marks around.
const TYPE = "(?:str|string|bytes|text|any|&str|SecretStr|Optional\\[str\\])(?:\\s?\\|\\s?None)?", MARKS = `[*_\`\\\\"'${B}]{0,12}`;
const IS = `${MARKS}\\]?[ \\t]{0,20}(?:,?\\s{0,20}["']?value["']?\\s{0,4}[:=]|\\??:\\s{0,4}${TYPE}\\s{0,4}=|:=|=>|={1,3}|:)[*_${B}]*\\s{0,20}(?:(?:\\$|[a-z]{1,2})(?=\\\\*["']))?(?=\\S)`;
// What may say more of the secret before that, with its value on the same line: words in brackets after a space, or after "for".
// A call, an index and a comparison in code are none of these.
const ABOUT = `(?:${MARKS}[ \\t]{1,3}(?:\\((?![\\d:]*\\))[^()\\n]{1,60}\\)|\\[(?![\\d:]*\\])[^\\[\\]\\n]{1,60}\\]|for(?:[ \\t]+[\\w.-]{1,30}){1,3})(?=[ \\t]{0,3}[*_]{0,3}[:=](?!=)[ \\t*_]*\\S))`;
// In quotes up to the same one, but not over an empty line; without the second one, to the end of the line.
const QUOTED_VALUE = `"""[^]*?(?:"""|$)|'''[^]*?(?:'''|$)|(?<slashes>\\\\+)(?<mark>["'])(?:(?!(?<!\\\\)\\k<slashes>\\k<mark>|\\n\\n)[^]){0,5000}(?:\\k<slashes>\\k<mark>|$)|${["\"", "'", "`"].map((mark) => `${mark}(?:\\\\[^]|(?!\\n\\n)[^${mark}\\\\]){0,5000}${mark}|${mark}[^${mark}\\n]*`).join("|")}`;
const VALUE = `\\[[^\\]\\[]{1,2000}(?:\\]|$)|${QUOTED_VALUE}|(?:&(?![\\w.-]+=)|[^\\s"'\`&<])+`;
// A type, a count, nothing at all or what was taken already is no secret.
const NO_SECRET = /^(?:(?:string|number|boolean|true|false|null|undefined|none|any|unknown)\W*|\[?(?:key|path|address)\]?|[\W_]*)$/i;
const isSecret = (name: string, word: string) => !NO_SECRET.test(word) && !(/token|pass$/i.test(name) && /^\d[\d,.]{0,8}$/.test(word));
/** The value of a name with the mark in its place, its quotes kept and what closes the sentence too. */
const hide = (name: string, value: string) => {
  const quote = /^(?:\\*["'`])?/.exec(value)![0], tail = quote ? "" : /(?<!\[(?:key|path|address))(?:\\["']?|[,;)}\]|*_])*$/.exec(value)![0];
  // One that was never closed stays so: what is added here was not in the text.
  const end = quote && value.endsWith(quote) && value.length > quote.length ? quote : tail;
  return isSecret(name, value.slice(quote.length, value.length - end.length)) ? quote + KEY + end : value;
};
/** A long word as nobody writes one: capitals, small letters and digits in turn, and no part that could be a word. */
const isRandom = (word: string): boolean => word.split(/[_-]/).some((part) => part !== word && part.length >= 24 && isRandom(part)) || /(?:[A-Z][^A-Z]*){3}/.test(word) && /(?:[a-z][^a-z]*){3}/.test(word) && (word.match(/\d+/g)?.length ?? 0) > 1 && !/[a-z]{7}/.test(word);

const isWord = (part: string) => /^[A-Z]?[a-z]{3,}\d*(?:[_-][A-Za-z]?[a-z]*\d*)*$/.test(part);
/** The same of a text with the marks of base64. A path, and words with slashes between them, have a part that is a word, and
    no long one that is random. */
const isBase64 = (text: string) => {
  const parts = text.split(/[+/=]+/);
  return /[+/=]/.test(text) && (parts.some((part) => part.length >= 24 && isRandom(part)) || (!parts.some(isWord) && isRandom(parts.join(""))));
};

const named = new RegExp(`^[*_\`"' ]*(?:[\\w.-]+[ _-]){0,3}?${NAME}s?\\d{0,3}[*_\`"':]*\\s*$`, "i");
/** A Markdown table, by its cells: what stands beside the name of a secret, or under it. */
function table(block: string): string {
  const rows = block.split("\n").map((line) => line.split("|")), isRule = (row?: string[]) => !!row && row.length > 1 && row.every((cell) => /^[\s:-]*$/.test(cell)) && row.join("").includes("-");
  const cell = (text: string) => text.trim() && isSecret("password", text.trim()) ? text.replace(/\S(?:.*\S)?/, KEY) : text;
  if (isRule(rows[1])) {
    const under = new Set(rows[0]!.flatMap((text, index) => named.test(text) ? [index] : []));
    return rows.map((row, line) => row.map((text, index) => line > 1 && (under.has(index) || (index > 0 && named.test(row[index - 1]!))) ? cell(text) : text).join("|")).join("\n");
  }
  return rows.map((row) => row.map((text, index) => index > 0 && named.test(row[index - 1]!) && !named.test(text) ? cell(text) : text).join("|")).join("\n");
}

const COOKIE = "[^\\s=;,\"'\\\\]{1,200}=(?:\\\\*\"[^\"\\n]*\"|[^;\\s\"'\\\\]*)";
const KEY_BLOCK = "[A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----";
const KEYS = both((end) => [
  // Without its last line, as far as it looks like key data: in an ordinary sentence nothing does.
  [new RegExp(`(?i:-----BEGIN ${KEY_BLOCK})(?:(?:(?!-----BEGIN )[^])*?(?i:-----END ${KEY_BLOCK})|(?:[\\s>]+(?:[A-Za-z]{1,20}-[A-Za-z]{1,20}: [^\\n]*|(?=[A-Za-z]+[A-Z\\d+/=]|[\\d+/])[A-Za-z\\d+/=]{4,}(?![\\w:.,?!'-])))*)`, "g"), KEY],
  // By their beginnings. Shorter ones count only at a cut text's end.
  [new RegExp(`(?<![A-Za-z0-9])(?:sk-|pk-lf-|[sr]k_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|xox[a-z]-|xapp-|tskey-|hf_|npm_|pypi-|gl(?:pat|rt|dt|ptt)-|do[por]_v1_|shp(?:at|ss|ca)_|sbp_|sb_secret_|ya29\\.|SG\\.|GOCSPX-|gsk_|lsv2_|xai-|hv[sb]\\.|figd_|lin_api_|ntn_|ATATT3x|nvapi-|PMAK-|pplx-|sntrys_|ph[cx]_|dapi(?=[\\da-f]{12}))(?:[\\w.${B}-]{12,}|[\\w.${B}-]*${end})`, "g"), KEY],
  [new RegExp(`(?<![A-Za-z0-9])(?:AKIA|ASIA)(?:[A-Z0-9${B}]{12,}|[A-Z0-9]*${end})`, "g"), KEY],
  [new RegExp(`(?<![A-Za-z0-9])(?:AIza|eyJ)(?:[\\w${B}-]{16,}(?:\\.[\\w${B}-]*)*|[\\w-]*${end})`, "g"), KEY],
  [/AGE-SECRET-KEY-1\w*/gi, KEY],
  // A link that lets its holder post.
  [/(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)(?!\[key\])[^\s"'`<>)\]}]+/gi, `$1${KEY}`],
  // By how it looks, for the beginnings that are not above. An OpenCode session's id looks like one. One with the marks of
  // base64 first, so that no part of it stays.
  [new RegExp(`(?<![A-Za-z0-9_+/.-])([A-Za-z0-9_+/${B}-]{24,}={0,2})(\\.[A-Za-z]\\w{0,5}(?!\\w))?`, "g"), (all, word, file) => !file && isBase64(word!) ? KEY : all!],
  [new RegExp(`(?<![A-Za-z0-9_-])(?!ses_|msg_)[A-Za-z0-9_${B}-]{24,}`, "g"), (word) => isRandom(word!) ? KEY : word!],
  [/(?<![A-Za-z0-9])((?:api[ _-]?)?key["'`*_]{0,4}(?:\s{0,4}[:=][*_]*\s{0,4}|\s{1,4})["'`]?)[\da-f]{32,}(?![\w-])/gi, `$1${KEY}`],
  // A header's value: a cookie's are pairs, and a sign-in has a scheme or is one word.
  [new RegExp(`((?:set-)?cookies?${MARKS}\\]?\\s{0,4}[:=][*_]*\\s{0,4}\\\\*["']?)${COOKIE}(?:;[ \\t]*(?:${COOKIE}|[\\w-]{1,40}))*`, "gi"), `$1${KEY}`],
  [new RegExp(`(authorization${MARKS}\\]?\\s{0,4}[:=,][*_]*[\\s${B}]{0,4}\\\\*["'\`]?)(?:(?:Digest|AWS4[\\w-]*)\\s+[\\w-]+=(?:"[^"\\n]*"|[^\\s,"']+)(?:,?\\s*[\\w-]+=(?:"[^"\\n]*"|[^\\s,"']+))*|(?:Bearer|Basic|Token|Digest|Negotiate|ApiKey|Key)[\\s${B}]+(?!\\[key\\])[^\\s"'\`\\\\]+|(?!\\[key\\]|\\\$)[^\\s"'\`\\\\]+(?=\\\\*["'\`]|[ \\t]*(?:[\\r\\n]|$)))`, "gi"), `$1${KEY}`],
  [/(?<![\w-])((?:Bearer|Basic)[\s\u0001]+)(?=[\w.~+/=-]*[\d=]|[\w.~+/-]*[a-z][A-Z]|(?<=Bearer[\s\u0001]+)[\w.~+/=-]{20})[\w.~+/=-]{6,}/g, `$1${KEY}`],
  // Options of commands.
  [new RegExp(`(?<![\\w-])(--(?:[\\w-]{1,40}-)?(?:${NAME}|auth|pass)(?:\\s+|\\\\*["'],\\s*|,\\s+))(?:(\\\\*["'])(?!\\[key\\])(?:(?!\\2)[^\\n])+(\\2)?|(?!-|\\[key\\])[^\\s"'\`]+)`, "gi"), (_, option, quote = "", end = "") => `${option}${quote}${KEY}${end}`],
  [/(?<![^\s"'`])(-u|--user|--proxy-user)(\s+|=)(\\*["']?)(?!\d+:\d+(?!\S))[^\s:"'`/]{1,100}:[^\s"'`\\]+/g, `$1$2$3${KEY}`],
  [/(?<![\w-])(sshpass\s+-p\s*|curl\s(?:[^\n|;&]{0,200}?\s)?-u[^\s:"'`/]{1,100}:|(?:docker|podman|helm)\s[^\n|;&]{0,200}?login\s[^\n|;&]{0,200}?-p\s+|redis-cli\s[^\n|;&]{0,200}?-a\s+|mysql\w*\s[^\n|;&]{0,200}?(?<![\w-])-p(?=\S))(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, `$1${KEY}`],
  // A shell's way to set a variable.
  [new RegExp(`(?<![\\w-])((?:set[ \\t]+(?:-{1,2}[a-z]+[ \\t]+){1,4}|setx[ \\t]+(?:/[a-z][ \\t]+)?)\\w{0,60}?${NAME}${MORE}[ \\t]+)((?:"[^"\\n]*"|'[^'\\n]*'|[^\\s"';|&]+))`, "gi"), (_, set, value) => set + hide("password", value!)],
  // A signed link's.
  [/(?<![\w-])(sig|X-Amz-(?:Signature|Credential|Security-Token)|X-Goog-(?:Signature|Credential))=[^\s&"'`<>]+/gi, `$1=${KEY}`],
  [/(?:^[ \t]{0,20}\|[^\n]*(?:\n|$))+/gm, (block) => table(block!)],
  // What is named a secret, with its value: a YAML block, an XML element, and then in quotes to their end or to the next space.
  [new RegExp(`(${NAME}${MORE}["']?:[ \\t]*[|>][+-]?[ \\t]*\\n)((?=[ \\t]+\\S)(?:[ \\t]+[^\\n]*(?:\\n|$))+)`, "gi"), (_, name, block) => `${name}${/^[ \t]*/.exec(block!)![0]}${KEY}${block!.endsWith("\n") ? "\n" : ""}`],
  [new RegExp(`(<[\\w:.-]{0,40}${NAME}${MORE}(?:\\s[^<>]{0,200})?>)([^<\\n]+)(?=</)`, "gi"), (_, tag, value) => tag + hide("password", value!)],
  secrets,
]);
const SECRET = new RegExp(`(${NAME})(${MORE})(${ABOUT}?${IS})(${VALUE})`, "gi");
/** What is named a secret, with its value. A quote mark right after `token:` closes, when the same one opened before the
    name, as in "the `token:` field": then what follows is no value. */
function secrets(text: string): string {
  let clean = "", done = 0, counted = 0;
  const open: Record<string, boolean> = {}, form = new RegExp(SECRET);
  for (let found; (found = form.exec(text));) {
    const { index, 0: all, 1: name, 2: more, 3: between, 4: value } = found, [quote = "", mark = ""] = /^\\*(["'`])/.exec(value!) ?? [];
    for (; counted < index; counted++) {
      const at = text[counted]!;
      if (at === "\n") for (const one in open) open[one] = false;
      // An apostrophe in a word opens nothing.
      else if (at === "\"" || at === "`" || (at === "'" && !(/\w/.test(text[counted - 1] ?? "") && /\w/.test(text[counted + 1] ?? "")))) open[at] = !open[at];
    }
    const start = index + all.length - value!.length;
    if (mark && open[mark] && /[:=>]$/.test(between!) && !between!.includes(mark) && !/\w/.test(text[start + quote.length] ?? "")) { form.lastIndex = start + quote.length; continue; }
    clean += text.slice(done, index) + name + more + between + hide(name!, value!);
    done = index + all.length;
  }
  return clean + text.slice(done);
}

// ---- Addresses ----
const OCTET = "\\d{1,3}", PORT = "(?::\\d+)?", REST = "(?:/(?:\\[(?:path|address|key)\\]|[^\\s\"'`<>)\\]}])*)?";
// Loopback, the private ranges, link-local, and the range Tailscale uses.
const PRIVATE_V4 = `(?:(?:127|10)\\.${OCTET}\\.${OCTET}\\.${OCTET}|(?:192\\.168|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|100\\.(?:6[4-9]|[789]\\d|1[01]\\d|12[0-7]))\\.${OCTET}\\.${OCTET}|0\\.0\\.0\\.0)`;
const CUT_V4 = `(?:(?:127|10)\\.${OCTET}\\.${OCTET}\\.|(?:192\\.168|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|100\\.(?:6[4-9]|[789]\\d|1[01]\\d|12[0-7]))(?:\\.${OCTET})?\\.?)`;
const PRIVATE_V6 = "(?:::ffff:[\\da-f.:]+|::1(?![\\w:])|(?:f[cd][\\da-f]{2}|fe[89ab][\\da-f]):[\\da-f]{0,4}:[\\da-f:]*)(?:%\\w+)?";
const PRIVATE_NAME = "(?:localhost|local|lan|internal|home\\.arpa|ts\\.net)";
const privateHost = new RegExp(`^(?:${PRIVATE_V4}|${CUT_V4}|(?:127|10)\\.[\\d.]*|(?:192|169|172|100)\\.?|[^.]*|(?:.*[^\\d])?${PRIVATE_V4}(?:[^\\d].*)?|.*\\.${PRIVATE_NAME}\\.?|.*\\.tail[\\da-f]{3,}(?:\\..*)?)$`, "i");
// A private name that was cut at its end.
const cutHost = /\.(?:ta(?:il?[\da-f]*)?|loca?|lan?|inte?r?n?a?|home\.ar?p?|ts\.ne?)$/i;
// Letters that could make what follows the rest of a word. Scripts written without spaces are not among them.
const WORD = "A-Za-z0-9\\u00c0-\\u024f\\u0370-\\u052f";
// The first letters of a host's name: as many as a name can have, so that a long text takes no long time.
const HOST = `[${WORD}_-][${WORD}_.-]{0,252}`;
const ADDRESSES = both((end) => [
  // After a name and a colon, as in `addr:fd7a:…`, but not within an address of a network card.
  [new RegExp(`(?:(?<![A-Za-z0-9.:])|(?<=[g-z]\\w{0,9}:))(?:\\[${PRIVATE_V6}\\]|${PRIVATE_V6})${PORT}${REST}`, "gi"), ADDRESS],
  [new RegExp(`(?<![\\w:.])(?:f[cd][\\da-f]{2}|fe[89ab][\\da-f]):[\\da-f]{1,4}:?${end}`, "gi"), ADDRESS],
  [new RegExp(`(?<![A-Za-z0-9.])${PRIVATE_V4}(?![\\d]|\\.\\d)${PORT}${REST}`, "g"), ADDRESS],
  [new RegExp(`(?<![A-Za-z0-9.])${CUT_V4}${end}`, "g"), ADDRESS],
  [/(?<![\w.-])ip-\d{1,3}-\d{1,3}-\d{1,3}-\d{1,3}(?!\d)[\w.-]{0,200}/gi, ADDRESS],
  // Nobody gives a file this ending.
  [new RegExp(`(?<![${WORD}_.@-])${HOST}\\.ts\\.net(?![A-Za-z0-9])${PORT}${REST}`, "gi"), ADDRESS],
  // A file such as `config.local.json` or `compose.local-dev.yml` is no host, nor is `.env.local`.
  [new RegExp(`(?<![${WORD}_.@-])(?:[\\w.+-]{1,64}@)?(?:localhost(?!-)|${HOST}\\.${PRIVATE_NAME})(?![A-Za-z0-9]|\\.\\w|-[\\w-]{0,60}\\.\\w)${PORT}${REST}`, "gi"), ADDRESS],
  [new RegExp(`(?<![\\w.-])[\\w-][\\w.-]{0,252}(?:\\.ts\\.ne?|\\.ta(?:il?)?|\\.tail[\\da-f]{1,20}[\\w.]{0,20})${end}`, "gi"), ADDRESS],
  // A sign-in on another machine: with a path there, for a program that signs in, or on a name without a dot, which no
  // e-mail address has. One at a public code host, as in `git@example.com:org/repo`, names no machine of the user's, and
  // `name@latest` is a package.
  [/(?<![A-Za-z0-9.+@/-])(?!git@[\w-]+\.)[a-z_][\w.+-]{0,63}@[a-z][\w.-]{0,252}:(?!\/\/)(?:\[(?:path|address|key)\]|[^\s"'`<>)\]}])*/gi, ADDRESS],
  [/(?<![\w-])((?:ssh|scp|sftp|rsync|mosh)\s(?:[^\r\n|;&]{0,120}[^\w.+\r\n|;&-])?)[\w.+-]{1,64}@[\w.-]+/gi, `$1${ADDRESS}`],
  [/(?<![A-Za-z0-9.+@/-])[a-z_][\w.+-]{0,63}@(?!(?:latest|next|beta|alpha|rc|canary|dev|experimental|stable|lts|main|master|workspace|v\d+)(?![\w-]))[a-z][\w-]{0,62}(?![\w@-]|\.\w)/gi, ADDRESS],
]);

// The kinds of link that can lead to a public place. Any other opens something on this computer, as an editor's does.
const PUBLIC = /^(?:https?|wss?|s?ftp|ssh|git(?:\+\w+)?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?):\/\//i;
const LINK = /(?<![\w+.-])[a-z][\w+.-]{0,30}:\/\/(?:[^\s"'`<>/?#@]*@)*(?:\[[\da-f:.%]*\])?(?:\[(?:path|address|key)\]|[^\s"'`<>()\]{}|…\\])*/gi;
// How many links are looked at within one another.
const LINKS_DEEP = 3;

/** A link, with a mark for its sign-in; or the address alone when its host is private or cannot be told. `cut`: the text ends with it, and was cut. */
function link(written: string, cut: boolean, deep: number): string {
  const marks = /(?<![.,:;!?*_~])[.,:;!?*_~]*$/.exec(written)![0], url = written.slice(0, written.length - marks.length);
  const [, scheme, user, host, port, rest] = /^([a-z][\w+.-]*:\/\/)([^/?#]*@)?([\p{L}\p{N}._-]{1,253})(:\d+)?([^]*)$/iu.exec(url) ?? [];
  if (!scheme || deep > LINKS_DEEP || !PUBLIC.test(scheme) || [host!, host!.replaceAll("-", ".")].some((name) => privateHost.test(name)) || (cut && !rest && cutHost.test(host!))) return ADDRESS + marks;
  const inner = rest!.search(/(?<![\w+.-])[a-z][\w+.-]{0,30}:\/\//i), outer = inner < 0 ? rest! : rest!.slice(0, inner);
  // The link's own path is no folder, but can name an address, or a folder after a second mark. What follows another mark
  // in it, or stands right after the host, can be anything.
  const own = /^(?:\/[^?#,;:=]*)?/.exec(outer)![0];
  return scheme + (user && user !== "git@" ? `${KEY}@` : user ?? "") + host + (port ?? "") + apply(own.replace(FOLDER_IN_LINK, `$1${PATH}`), ADDRESSES.whole)
    + outer.slice(own.length).replace(/[^?&#=,;]+/g, (part) => unlinked(part, false, deep + 1)) + (inner < 0 ? "" : rest!.slice(inner).replace(/[^&]+/g, (part) => unlinked(part, cut, deep + 1))) + marks;
}
function apply(text: string, rules: Rule[]): string {
  for (const rule of rules) {
    if (typeof rule === "function") { text = rule(text); continue; }
    const [form, instead] = rule;
    text = text.replace(form, typeof instead === "function" ? instead : (whole, ...groups) =>
      // The sentence's own marks stay after what had no quotes.
      instead.replace(/\$(\d)/g, (_, n) => groups[Number(n) - 1] ?? "") + (instead.endsWith(PATH) || instead.endsWith(ADDRESS) ? /(?<![.,:;!?*_])[.,:;!?*_]*$/.exec(whole)![0] : ""));
  }
  return text;
}

// ---- Paths ----
// One character of a path, or a group in brackets, as folders of web frameworks have. A comma counts when more follows.
const PART = "(?:\\\\ |\\([^\\s()]{0,200}\\)|\\[[^\\s\\[\\]]{0,200}\\]|<[^\\s<>/][^\\s<>]{0,200}>|\\{[^\\s{}]{0,200}\\}|,(?=[^\\s\"'`])|[^\\s\"'`<>|;,()\\[\\]{}…\\\\]|\\\\(?![\"'`\\\\]))";
const ROOTS = "(?:home|Users|root|mnt|media|tmp|var|etc|opt|srv|usr|private|Volumes|run|proc|data|workspaces?)";
const FOLDER_IN_LINK = new RegExp(`([/${B}])/+${ROOTS}(?![\\w-])[^]*`, "i");
// What a path's beginning looks like: two parts, or a folder that every machine has at its root.
const BEGINS = `(?:\\\\?/+(?:${ROOTS}(?![\\w-])|[^\\s/"'\`<>]{1,255}/)|~[A-Za-z_]?[\\w.-]{0,64}\\\\?/|[A-Za-z]:/(?!/))`;
// Where one can begin: not in the middle of a word or a relative path, but after a compiler's `-I`.
const BEFORE = `(?:(?<![${WORD}_./\\\\~@$%\\]}-])|(?<=(?:^|\\s)-[A-Za-z])|(?<=(?:^|[^\\\\])\\\\(?=/)))`;
const OPTION = "(?:--?[\\w-]{1,60}=|file://|@)?";
// A quote that opens: not one right after a word, apart from the letter some languages put there.
const OPENS = "(?:(?<![\\w.,!?)])|(?<=(?<!\\w)[rbfu]))";
// What is no part of a path with spaces, but the rest of a command.
const GOES_ON = "\\s+--?[A-Za-z]|\\s*(?:&&|\\|\\||[;|]\\s)";
const QUOTED: Rule[] = [
  // In quotes, with its spaces and the other quotes in it, also when the closing one was cut off. What a command does after
  // it stays.
  [new RegExp(`${OPENS}(?<!\\\\)(\\\\*["'\`])(?=${OPTION}${BEGINS})(?:(?!\\1|${GOES_ON})[^\\r\\n])*(?=\\1|$|${GOES_ON})`, "g"), `$1${PATH}`],
  [new RegExp(`“(?=${OPTION}${BEGINS})[^”\\r\\n]*(”|$)`, "g"), `“${PATH}$1`],
  [new RegExp(`<(?=${BEGINS})[^<>\\r\\n]*>`, "g"), `<${PATH}>`],
];
const PATHS: Rule[] = [
  [/(?:\$HOME|\$\{HOME\}|\$USERPROFILE)\/[^\s"'`<>|;,)]*/g, PATH],
  [new RegExp(`${BEFORE}${BEGINS}${PART}*`, "gu"), PATH],
  // A folder that every machine has counts after any mark too, as in `@/home/…`, where `@/components/…` is a relative path.
  [new RegExp(`(?:(?<![${WORD}./\\\\])|(?<=[${WORD}]\\.))(?:/+${ROOTS}(?![\\w-])|~[A-Za-z_]?[\\w.-]{0,64}/)${PART}*`, "gu"), PATH],
  // A climb to one, and as git shows a file outside a repository.
  [new RegExp(`(?<![\\w./])(?:(?:\\.\\./){1,40}|[ab]/)(?:home|Users|root|mnt)/${PART}*`, "gu"), PATH],
  // Claude Code names a session's folder by its path, with dashes.
  [/(?<=projects\/)-[\w.-]+/g, PATH],
  [new RegExp(`(?<![\\w-])(?:-(?:home|Users|root|mnt|media|tmp|var|opt|srv|private|Volumes)-[\\w.-]+|-${ROOTS}-[\\w.]+-[\\w.-]+|[A-Za-z]--[\\w.-]+)`, "g"), PATH],
];
// Paths with backslashes are taken before typed escapes are read, because `C:\new` has none. The backslashes between two
// folders are as many each time, so that a path in JSON text ends at its typed line break.
// Right after a typed line break, tab or colour code, or a percent sign's code, one can begin, although that ends with a letter.
const TYPED_BEFORE = "(?<=%[\\da-fA-F]{2}|(?<!\\\\)\\\\+(?:[nrt]|(?:0?33|e|x1[bB]|u001[bB])\\[[\\d;]{0,20}[mK]))";
const WINDOWS: Rule[] = [
  [/(?<=(["']))(?:[A-Za-z]:|~|\\\\+[\w.$-]{2,64})(\\+)(?!\\)(?:(?!\1)[^\\\r\n]|(?<!\\)\2(?!\\|["']))+/g, PATH],
  // A network folder, whose host has twice as many before it.
  [new RegExp(`(?:(?<![\\w\\\\])|${TYPED_BEFORE})(\\\\+)\\1(?!\\\\)[\\w.$-]{2,64}\\1(?![\\\\"'])(?:[^\\s\\\\"'\`<>|;,]|(?<!\\\\)\\1(?![\\\\"'])| (?=[^\\\\\\r\\n"'<>|;,:]{1,80}\\1\\w))*`, "g"), PATH],
  [new RegExp(`(?:(?<![${WORD}])|${TYPED_BEFORE})(?:[A-Za-z]:|~|\\$env:\\w{1,40}|%\\w{1,40}%|\\$HOME|\\$\\{HOME\\})(\\\\+)(?=[\\w.$-])(?:[^\\\\\\s"'\`<>|;,)]|(?<!\\\\)\\1(?![\\\\"'])| (?=[^\\\\\\r\\n"'<>|;,:]{1,80}\\1\\w))*`, "g"), PATH],
];

/** A text with its links apart from the rest. */
function unlinked(text: string, cut: boolean, deep = 0): string {
  let clean = "", from = 0;
  const between = (part: string, last: boolean) => apply(apply(part, last && cut ? ADDRESSES.cut : ADDRESSES.whole), PATHS);
  for (const { 0: url, index } of text.matchAll(LINK)) {
    clean += between(text.slice(from, index), false) + link(url, cut && index + url.length === text.length, deep);
    from = index + url.length;
  }
  return clean + between(text.slice(from), true);
}

// ---- What a text says ----
/** Half of a character, as a cut leaves it, becomes the sign for an unknown one. */
export const wellFormed = (text: string) => text.replace(/[\ud800-\udfff]/gu, "\ufffd");

// What is read, in this order: a typed colour code, or the beginning of another sequence; a typed bell, which ends one; an
// encoded slash before a folder that every machine has; the other typed escapes; a percent sign's codes; a page's; and
// characters that only look like those an address or a path has.
const ESC = "(?:0?33(?=[\\[(\\]])|e(?=[\\[(\\]])|x1[bB]|u001[bB])", BACK = "(?<!\\\\)\\\\+";
const TYPED = new RegExp([`((?:${BACK}${ESC}(?:\\[[0-?]*[@-~]|\\([0-~]|[\\]P^_X])?)+)`, `(${BACK}(?:0?07|a(?![A-Za-z])|x07|u0007))`, `(?<=\\w)(%(?:25)*2[Ff])(?=${ROOTS}(?:%|/))`,
  `${BACK}(?:([nrt])|u(?:([\\da-fA-F]{4})|\\{([\\da-fA-F]{1,6})\\})|x([\\da-fA-F]{2})|([/_*~.-])|(\\r?\\n))`, "((?:%(?:25)*[\\da-fA-F]{2})+)", "&#(?:[xX]([\\da-fA-F]{1,6})|(\\d{1,7}));", "([\\uff01-\\uff5e\\u3002\\uff61\\u2044\\u2215\\u2024\\u2010-\\u2013])"].join("|"), "g");
const character = (code: number) => code > 0 && code <= 0x10ffff ? wellFormed(String.fromCodePoint(code)) : "\ufffd";
/** Each character that percent codes say, with the codes that say it. A space in a path ends it no more than the code did. */
function percents(written: string): [says: string, written: string][] {
  const codes = written.match(/%(?:25)*[\da-fA-F]{2}/g)!, all: [string, string][] = [];
  for (let at = 0; at < codes.length;) {
    const byte = (index: number) => parseInt(codes[index]?.slice(-2) ?? "", 16), first = byte(at), long = first < 0x80 ? 1 : first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
    let says = first < 0x80 ? String.fromCharCode(first) : undefined;
    if (long > 1) try { says = decodeURIComponent(codes.slice(at, at + long).map((code) => `%${code.slice(-2)}`).join("")); } catch { /* No character. */ }
    const spelling = codes.slice(at, at + (says === undefined ? 1 : long)).join("");
    all.push([(says ?? spelling).replace(/\s/g, "\u0001"), spelling]);
    at += says === undefined ? 1 : long;
  }
  return all;
}
/** The text with its escapes read, and by each place in it the place in `text` it came from. Each character read has its
    own, so that one that is taken never comes back with its neighbours. */
function read(text: string): { says: string; from: (at: number) => number } | undefined {
  let says = "", last = 0;
  const places: [at: number, source: number][] = [[0, 0]];
  for (const { 0: written, 1: sequence, 2: bell, 3: slash, 4: space, 5: unit, 6: point, 7: byte, 8: mark, 9: wrap, 10: percent, 11: hex, 12: decimal, 13: alike, index } of text.matchAll(TYPED)) {
    const code = unit || point || byte || hex, word = /\w/.test(text[index - 1] ?? "");
    const parts: [string, string][] = percent ? percents(percent) : [[sequence ? (word ? "\u0001" : "") : bell ? "\n" : slash ? "\u0001/" : space ? (space === "t" ? "\t" : "\n") : wrap ? " " : mark ? mark
      : code ? character(parseInt(code, 16)) : decimal ? character(Number(decimal)) : "\u2044\u2215".includes(alike!) ? "/" : "\u2010\u2011\u2012\u2013".includes(alike!) ? "-" : alike! >= "\uff01" && alike! <= "\uff5e" ? String.fromCharCode(alike!.charCodeAt(0) - 0xfee0) : ".", written]];
    says += text.slice(last, index);
    last = index;
    for (const [one, spelling] of parts) {
      // Within one character, every place is its beginning.
      places.push([says.length, -last - 1], [says.length + one.length, last + spelling.length]);
      says += one;
      last += spelling.length;
    }
  }
  if (!last) return;
  says += text.slice(last);
  if (says === text) return;
  return { says, from(at) {
    let low = 0, high = places.length - 1;
    while (low < high) { const middle = (low + high + 1) >> 1; if (places[middle]![0] <= at) low = middle; else high = middle - 1; }
    const [start, source] = places[low]!;
    return source < 0 ? -source - 1 : source + at - start;
  } };
}
/** `clean`, which was made from what `text` says, in `text`'s own spelling between the marks. */
function spelled(text: string, { says, from }: NonNullable<ReturnType<typeof read>>, clean: string): string {
  if (clean === says) return text;
  let at = 0;
  return clean.split(/(\[(?:path|address|key)\])/).map((part, index, { length }) => {
    // A mark that was there before is passed over, so that its brackets are not taken for the text's own.
    if (index % 2 && says.startsWith(part, at)) at += part.length;
    if (index % 2 || !part) return part;
    // The first and the last stand at the ends, where what was taken cannot be mistaken for them.
    const found = index === 0 ? (says.startsWith(part) ? 0 : -1) : index === length - 1 ? (says.endsWith(part) ? says.length - part.length : -1) : says.indexOf(part, at);
    if (found < at) return part.replaceAll("\u0001", " ");
    at = found + part.length;
    return text.slice(found && from(found), from(at));
  }).join("");
}

/** What a terminal draws with and never shows: a colour code, or a title or link that has its end. Without one only the
    beginning goes, and the words after it stay. `B` stands where one was within or before a word. */
const SEQUENCES = /(?:(?:\u001b\[|\u009b)[0-?]*(?: q|[@-~])|\u001b[\]P^_X](?:[^\u0007\u001b\n]{0,2000}(?:\u0007|\u001b\\))?|\u001b[()*+][0-~]|\u001b[=>78\\])+/g;
const unseen = (text: string) => text.replace(SEQUENCES, (_, at: number) => /\w/.test(text[at - 1] ?? "") && /[\w/~]/.test(text[at + _.length] ?? "") ? "\u0001" : "")
  // Characters that show nothing could stand in the middle of a key or hide the order of a text.
  .replace(/[\x00\x02-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u034f\u115f\u1160\u3164\uffa0\ufe00-\ufe0f]|\p{Cf}/gu, "");

const ESCAPES_DEEP = 5;
function plain(text: string, cut: boolean, deep: number): string {
  const shown = apply(unseen(text), WINDOWS), said = deep < ESCAPES_DEEP ? read(shown) : undefined;
  if (said) return spelled(shown, said, plain(said.says, cut, deep + 1));
  return unlinked(apply(apply(shown, QUOTED), cut ? KEYS.cut : KEYS.whole).replace(FILE, PATH), cut);
}
const FILE = new RegExp(`(?<![\\w+.-])(?:[a-z]{1,10}\\+)?file:[/\\\\]+${PART}*`, "giu");

// ---- JSON ----
const IS_PATH = new RegExp(`^(?=${OPTION}(?:${BEGINS}|(?:[A-Za-z]:|~)\\\\|\\\\\\\\\\w))(?:(?!${GOES_ON})[^\\r\\n])*(?=$|${GOES_ON})`);
const secretField = new RegExp(`^(?:.*[^A-Za-z])?.*${NAME}${MORE}$|^(?:proxy-)?authorization$|^(?:set-)?cookie$`, "i");
const OPTION_OF_SECRET = new RegExp(`^--(?:[\\w-]{1,40}-)?(?:${NAME}|auth|pass)$`, "i");
/** Around one value of JSON: the name it stands under, the secret's name that holds for all in it, and, of an object such as
    `{name: "TOKEN", value: …}`, what its value is made of. */
interface Around { object: boolean; name?: string; secret?: string; label?: string; values: number[]; option?: boolean }
/**
 * A text that is JSON as a whole, maybe after a line that says what it is: its names and values cleaned one by one in the
 * text itself, so that everything else, a repeated name and a large number too, stays as it was written.
 */
function json(text: string, deep: number): string | undefined {
  const [, line = "", body] = /^([^\n{[]{0,200}\n)?(\s*[{[][^]*[}\]]\s*)$/.exec(text) ?? [];
  if (!body || deep > ESCAPES_DEEP) return;
  try { JSON.parse(body); } catch { return; }
  const parts = body.match(/"(?:[^"\\]|\\.)*"|[{}[\],:]|\s+|[^\s{}[\],:"]+/g)!, around: Around[] = [];
  const marked = JSON.stringify(KEY), isValue = (part: string) => part[0] === "\"" || /^-?\d/.test(part);
  const secretIn = (name: string | undefined) => name !== undefined && name.length < 100 && secretField.test(name) ? name : undefined;
  const clean = [...parts];
  parts.forEach((part, index) => {
    const here = around.at(-1), secret = here && (here.secret ?? (here.object ? secretIn(here.name) : undefined));
    const before = () => { if (here?.object && here.name?.toLowerCase() === "value") here.values.push(index); };
    if (part === "{" || part === "[") { before(); around.push({ object: part === "{", ...(secret ? { secret } : {}), values: [] }); }
    else if (part === "}" || part === "]") {
      around.pop();
      if (here!.label && !here!.secret) for (const from of here!.values) {
        // The value and all in it, to where it ends.
        for (let at = from, open = 0; at === from || open > 0; at++) {
          if ("{[".includes(parts[at]!)) open++; else if ("}]".includes(parts[at]!)) open--;
          else if (isValue(parts[at]!) && !/^\s*:/.test((parts[at + 1] ?? "") + (parts[at + 2] ?? "")) && isSecret("password", parts[at]!.replaceAll("\"", ""))) clean[at] = marked;
        }
      }
    } else if (part === ",") { if (here) delete here.name; }
    else if (part[0] === "\"") {
      const says = JSON.parse(part) as string;
      if (here!.object && here!.name === undefined) { here!.name = says; const named = whole(says, false, deep + 1); if (named !== says) clean[index] = JSON.stringify(named); return; }
      before();
      if (here!.object && /^(?:name|key)$/i.test(here!.name!) && secretIn(says)) here!.label = says;
      const isNext = here!.option && !says.startsWith("-");
      here!.option = !here!.object && OPTION_OF_SECRET.test(says);
      // In its quotes, so that a path with spaces is one.
      const said = (secret || isNext) && isSecret("password", says.trim()) ? KEY : whole(IS_PATH.test(says) ? says.replace(IS_PATH, PATH) : says, false, deep + 1);
      if (said !== says) clean[index] = JSON.stringify(said);
    } else if (isValue(part)) { before(); if (secret && isSecret(secret, part)) clean[index] = marked; }
  });
  return (line && whole(line.slice(0, -1), false, deep + 1) + "\n") + clean.join("");
}

function whole(text: string, cut: boolean, deep = 0): string {
  const formed = wellFormed(text).replaceAll("\u0001", "");
  return json(formed, deep) ?? plain(formed, cut, 0).replaceAll("\u0001", "");
}

// On one line, the forms that need their line ends are gone: a YAML block, a table, a header.
const JOINED: [RegExp, string][] = [
  [new RegExp(`(${NAME}${MORE}["'*_\`]*\\s*:\\s*[|>][+-]?\\d?[+-]?\\s+)(?!\\[key\\]\\s*$)\\S.*$`, "i"), `$1${KEY}`],
  [new RegExp(`(\\|[^|]*${NAME}[^|]*\\|)(?=.*[^\\s|:-]).*$`, "i"), `$1 ${KEY}`],
  [/(authorization["'*_`]*\s{0,4}[:=]\s{0,4}["'*_`]*)(?!\[key\]|(?:Bearer|Basic|Token|Digest|Negotiate|ApiKey|Key|AWS4[\w-]*)\s+\[key\])[^\s"'`]+/gi, `$1${KEY}`],
];
const joined = (clean: string) => JOINED.reduce((text, [form, instead]) => text.replace(form, instead), clean);
const LAST_WORD = /(?<![\w+/-])[\w+/-]{8,}(?=…?\s*$)/;
/** What a cut can leave of a random word, where that is too little for `isRandom`. A name with a number in it is none. */
const isBeginning = (part: string) => {
  const count = (form: RegExp) => part.match(form)?.length ?? 0, digits = count(/\d+/g), capitals = count(/[A-Z]/g);
  return part.length >= 8 && !/[a-z]{5}/.test(part) && count(/[a-z]/g) > 1 && ((digits > 1 && capitals > 1) || (part.length >= 16 && digits > 0 && capitals > 2));
};
const unfinished = (clean: string) => clean.replace(LAST_WORD, (all) => {
  const from = all.split(/[+/]/).some(isWord) ? all.lastIndexOf("/") + 1 : 0, word = all.slice(from);
  return word.split(/[_-]/).some((part) => isBeginning(part.replace(/[+/]/g, ""))) ? all.slice(0, from) + KEY : all;
});

/** The same value with every text in it cleaned, whatever its field is called. `cameAs`: by the name of its field, whether the
    app or an agent's program made one `line` of a text, and maybe cut it, or may only have `cut` it at its end. Such a text
    loses more: the rest of a line after a form whose line ends are gone, and the beginning of a random word at the end.
    `isId`: the fields that stay as they came. */
export function cleaned<T>(value: T, cameAs: (name: string, text: string) => "line" | "cut" | undefined = () => undefined, isId: (name: string) => boolean = () => false, name = ""): T {
  if (typeof value === "string") {
    if (isId(name)) return value;
    const came = cameAs(name, value), clean = whole(value, !!came || /…\s*$/.test(value));
    return (came ? unfinished(came === "line" && !/[\r\n]/.test(value.trim()) ? joined(clean) : clean) : clean) as T;
  }
  if (Array.isArray(value)) return value.map((part) => cleaned(part, cameAs, isId, name)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([field, part]) => [field, cleaned(part, cameAs, isId, field)])) as T;
  return value;
}

// The one cleaning step for session text that leaves for Relay's agent: folder paths, private addresses and recognisable
// keys. It knows texts only, and not which of them may leave (coding-history.ts).
//
// A text is looked at as what it says: JSON by its values, and other text with its colour codes gone and its typed escapes
// (`\n`, `\u003e`, `%2F`) read. What had nothing to take keeps its own spelling. It takes what it recognises and can miss
// the rest (docs/api.md). In doubt it takes too much, and always leaves a mark where it did. Texts must come here whole,
// because a key that was shortened in the middle, or whose marks were removed, has no form left to recognise. One that the
// app cut at its end (`isCut`) still counts by its beginning.

const PATH = "[path]", ADDRESS = "[address]", KEY = "[key]";
type Rule = [form: RegExp, instead: string | ((...match: string[]) => string)];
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
const IS = `${MARKS}[ \\t]{0,20}(?:,?\\s{0,20}["']?value["']?\\s{0,4}[:=]|\\??:\\s{0,4}${TYPE}\\s{0,4}=|:=|=>|={1,3}|:)[*_${B}]*\\s{0,20}(?:(?:\\$|[a-z]{1,2})(?=\\\\*["']))?(?=\\S)`;
const QUOTED_VALUE = `"""[^]*?(?:"""|$)|'''[^]*?(?:'''|$)|(?<slashes>\\\\+)(?<mark>["'])(?:(?!(?<!\\\\)\\k<slashes>\\k<mark>)[^])*(?:\\k<slashes>\\k<mark>|$)|"(?:\\\\[^]|[^"\\\\])*(?:"|\\\\?$)|'(?:\\\\[^]|[^'\\\\])*(?:'|\\\\?$)|\`[^\`]*(?:\`|$)`;
const VALUE = `\\[[^\\]\\[]{1,2000}(?:\\]|$)|${QUOTED_VALUE}|(?:&(?![\\w.-]+=)|[^\\s"'\`&<])+`;
// A type, a count, nothing at all or what was taken already is no secret.
const NO_SECRET = /^(?:(?:string|number|boolean|true|false|null|undefined|none|any|unknown)\W*|\[?(?:key|path|address)\]?|[\W_]*)$/i;
const isSecret = (name: string, word: string) => !NO_SECRET.test(word) && !(/token|pass$/i.test(name) && /^\d[\d,.]{0,8}$/.test(word));
/** The value of a name with the mark in its place, its quotes kept and what closes the sentence too. */
const hide = (name: string, value: string) => {
  const quote = /^(?:\\*["'`])?/.exec(value)![0], tail = quote ? "" : /(?:\\["']?|[,;)}\]|*_])*$/.exec(value)![0];
  const word = value.slice(quote.length, value.length - (quote && value.endsWith(quote) && value.length > quote.length ? quote.length : tail.length));
  return isSecret(name, word) ? quote + KEY + quote + tail : value;
};
/** A long word as nobody writes one: capitals, small letters and digits in turn, and no part that could be a word. */
const isRandom = (word: string): boolean => word.split(/[_-]/).some((part) => part !== word && part.length >= 20 && isRandom(part)) || /(?:[A-Z][^A-Z]*){3}/.test(word) && /(?:[a-z][^a-z]*){3}/.test(word) && (word.match(/\d+/g)?.length ?? 0) > 1 && !/[a-z]{7}/.test(word);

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
const KEYS = both((end) => [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[^]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/gi, KEY],
  // By their beginnings. Shorter ones count only at a cut text's end.
  [new RegExp(`(?<![A-Za-z0-9])(?:sk-|pk-lf-|[sr]k_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|xox[a-z]-|xapp-|tskey-|hf_|npm_|pypi-|gl(?:pat|rt|dt|ptt)-|do[por]_v1_|shp(?:at|ss|ca)_|sbp_|sb_secret_|ya29\\.|SG\\.|GOCSPX-|gsk_|xai-|hv[sb]\\.|figd_|lin_api_|ntn_|ATATT3x|nvapi-|PMAK-|pplx-|sntrys_|ph[cx]_|dapi(?=[\\da-f]{12}))(?:[\\w.${B}-]{12,}|[\\w.${B}-]*${end})`, "g"), KEY],
  [new RegExp(`(?<![A-Za-z0-9])(?:AKIA|ASIA)(?:[A-Z0-9${B}]{12,}|[A-Z0-9]*${end})`, "g"), KEY],
  [new RegExp(`(?<![A-Za-z0-9])(?:AIza|eyJ)(?:[\\w${B}-]{16,}(?:\\.[\\w${B}-]*)*|[\\w-]*${end})`, "g"), KEY],
  [/AGE-SECRET-KEY-1\w*/gi, KEY],
  // A link that lets its holder post.
  [/(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/)(?!\[key\])[^\s"'`<>)\]}]+/gi, `$1${KEY}`],
  // By how it looks, for the beginnings that are not above. An OpenCode session's id looks like one.
  [new RegExp(`(?<![A-Za-z0-9_-])(?!ses_|msg_)[A-Za-z0-9_${B}-]{24,}`, "g"), (word) => isRandom(word!) ? KEY : word!],
  // A header's value: a cookie's are pairs, and a sign-in has a scheme or is one word.
  [new RegExp(`((?:set-)?cookies?${MARKS}\\s{0,4}[:=][*_]*\\s{0,4}\\\\*["']?)${COOKIE}(?:;[ \\t]*(?:${COOKIE}|[\\w-]{1,40}))*`, "gi"), `$1${KEY}`],
  [new RegExp(`(authorization${MARKS}\\s{0,4}[:=,][*_]*\\s{0,4}\\\\*["'\`]?)(?:(?:Digest|AWS4[\\w-]*)\\s+[\\w-]+=(?:"[^"\\n]*"|[^\\s,"']+)(?:,?\\s*[\\w-]+=(?:"[^"\\n]*"|[^\\s,"']+))*|(?:Bearer|Basic|Token|Digest|Negotiate|ApiKey|Key)\\s+(?!\\[key\\])[^\\s"'\`\\\\]+|(?!\\[key\\]|\\\$)[^\\s"'\`\\\\]+(?=\\\\*["'\`]|[ \\t]*(?:[\\r\\n]|$)))`, "gi"), `$1${KEY}`],
  [/(?<![\w-])(Bearer|Basic)\s+(?=[\w.~+/=-]*[\d=]|[\w.~+/-]*[a-z][A-Z]|(?<=Bearer\s+)[\w.~+/=-]{20})[\w.~+/=-]{6,}/g, `$1 ${KEY}`],
  // Options of commands.
  [new RegExp(`(?<![\\w-])(--(?:[\\w-]{1,40}-)?(?:${NAME}|auth|pass))\\s+(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|(?!-)[^\\s"'\`]+)`, "gi"), `$1 ${KEY}`],
  [/(?<![^\s"'`])(-u|--user|--proxy-user)(\s+|=)(\\*["']?)(?!\d+:\d+(?!\S))[^\s:"'`/]{1,100}:[^\s"'`\\]+/g, `$1$2$3${KEY}`],
  [/(?<![\w-])(sshpass\s+-p\s*|redis-cli\s[^\n|;&]{0,200}?-a\s+|mysql\w*\s[^\n|;&]{0,200}?-p(?=\S))(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, `$1${KEY}`],
  // A signed link's.
  [/(?<![\w-])(sig|X-Amz-(?:Signature|Credential|Security-Token)|X-Goog-(?:Signature|Credential))=[^\s&"'`<>]+/gi, `$1=${KEY}`],
  [/(?:^[ \t]{0,20}\|[^\n]*(?:\n|$))+/gm, (block) => table(block!)],
  // What is named a secret, with its value: a YAML block, an XML element, in quotes to their end, or else to the next space.
  [new RegExp(`(${NAME}${MORE}["']?:[ \\t]*[|>][+-]?[ \\t]*\\n)((?:[ \\t]+[^\\n]*(?:\\n|$))+)`, "gi"), (_, name, block) => `${name}${/^[ \t]*/.exec(block!)![0]}${KEY}${block!.endsWith("\n") ? "\n" : ""}`],
  [new RegExp(`(<[\\w:.-]{0,40}${NAME}${MORE}(?:\\s[^<>]{0,200})?>)([^<\\n]+)(?=<|$)`, "gi"), (_, tag, value) => tag + hide("password", value!)],
  [new RegExp(`(${NAME})(${MORE})(${IS})(${VALUE})`, "gi"), (_, name, more, between, value) => `${name}${more}${between}${hide(name!, value!)}`],
]);

// ---- Addresses ----
const OCTET = "\\d{1,3}", PORT = "(?::\\d+)?", REST = "(?:/[^\\s\"'`<>)\\]}]*)?";
// Loopback, the private ranges, link-local, and the range Tailscale uses.
const PRIVATE_V4 = `(?:(?:127|10)\\.${OCTET}\\.${OCTET}\\.${OCTET}|(?:192\\.168|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|100\\.(?:6[4-9]|[789]\\d|1[01]\\d|12[0-7]))\\.${OCTET}\\.${OCTET}|0\\.0\\.0\\.0)`;
const CUT_V4 = `(?:(?:127|10)\\.${OCTET}\\.${OCTET}\\.|(?:192\\.168|169\\.254|172\\.(?:1[6-9]|2\\d|3[01])|100\\.(?:6[4-9]|[789]\\d|1[01]\\d|12[0-7]))(?:\\.${OCTET})?\\.?)`;
const PRIVATE_V6 = "(?:::ffff:[\\da-f.:]+|::1(?![\\w:])|(?:f[cd][\\da-f]{2}|fe[89ab][\\da-f]):[\\da-f]{0,4}:[\\da-f:]*)(?:%\\w+)?";
const PRIVATE_NAME = "(?:localhost|local|lan|internal|home\\.arpa|ts\\.net)";
const privateHost = new RegExp(`^(?:${PRIVATE_V4}|${CUT_V4}|(?:127|10)\\.[\\d.]*|(?:192|169|172|100)\\.?|[^.]*|(?:.*[^\\d])?${PRIVATE_V4}(?:[^\\d].*)?|.*\\.${PRIVATE_NAME}\\.?|.*\\.tail[\\da-f]{3,}(?:\\..*)?)$`, "i");
// A private name that was cut at its end.
const cutHost = /\.(?:loca?|lan?|inte?r?n?a?|home\.ar?p?|ts\.ne?)$/i;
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
  // A file such as `config.local.json` is no host, nor is `.env.local`.
  [new RegExp(`(?<![${WORD}_.@-])(?:[\\w.+-]{1,64}@)?(?:localhost|${HOST}\\.${PRIVATE_NAME})(?![A-Za-z0-9-]|\\.\\w)${PORT}${REST}`, "gi"), ADDRESS],
  [new RegExp(`(?<![\\w.-])[\\w-][\\w.-]{0,252}(?:\\.ts\\.ne?|\\.tail[\\da-f]{3,20}[\\w.]{0,20})${end}`, "gi"), ADDRESS],
  // A sign-in on another machine: with a path there, for a program that signs in, or on a name without a dot, which no
  // e-mail address has. One at a public code host, as in `git@example.com:org/repo`, names no machine of the user's, and
  // `name@latest` is a package.
  [/(?<![A-Za-z0-9.+@/-])(?!git@[\w-]+\.)[a-z_][\w.+-]{0,63}@[a-z][\w.-]{0,252}:(?!\/\/)[^\s"'`<>)\]}]*/gi, ADDRESS],
  [/(?<![\w-])((?:ssh|scp|sftp|rsync|mosh)\s(?:[^\r\n|;&]{0,120}[^\w.+\r\n|;&-])?)[\w.+-]{1,64}@[\w.-]+/gi, `$1${ADDRESS}`],
  [/(?<![A-Za-z0-9.+@/-])[a-z_][\w.+-]{0,63}@(?!(?:latest|next|beta|alpha|rc|canary|dev|experimental|stable|lts|main|master|workspace|v\d+)(?![\w-]))[a-z][\w-]{0,62}(?![\w@-]|\.\w)/gi, ADDRESS],
]);

// The kinds of link that can lead to a public place. Any other opens something on this computer, as an editor's does.
const PUBLIC = /^(?:https?|wss?|s?ftp|ssh|git(?:\+\w+)?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?):\/\//i;
const LINK = /(?<![\w+.-])[a-z][\w+.-]{0,30}:\/\/(?:[^\s"'`<>/?#@]*@)*(?:\[[\da-f:.%]*\])?[^\s"'`<>()\]{}|…\\]*/gi;
// How many links are looked at within one another.
const LINKS_DEEP = 3;

/** A link, without its sign-in; or the address alone when its host is private or cannot be told. `cut`: the text ends with it, and was cut. */
function link(written: string, cut: boolean, deep: number): string {
  const marks = /(?<![.,:;!?*_~])[.,:;!?*_~]*$/.exec(written)![0], url = written.slice(0, written.length - marks.length);
  const [, scheme, host, port, rest] = /^([a-z][\w+.-]*:\/\/)(?:[^/?#]*@)?([\p{L}\p{N}._-]{1,253})(:\d+)?([^]*)$/iu.exec(url) ?? [];
  if (!scheme || deep > LINKS_DEEP || !PUBLIC.test(scheme) || [host!, host!.replaceAll("-", ".")].some((name) => privateHost.test(name)) || (cut && !rest && cutHost.test(host!))) return ADDRESS + marks;
  const inner = rest!.search(/(?<![\w+.-])[a-z][\w+.-]{0,30}:\/\//i), outer = inner < 0 ? rest! : rest!.slice(0, inner);
  // The link's own path is no folder, but can name an address, or a folder after a second mark. What follows another mark
  // in it, or stands right after the host, can be anything.
  const own = /^(?:\/[^?#,;:=]*)?/.exec(outer)![0];
  return scheme + host + (port ?? "") + apply(own.replace(FOLDER_IN_LINK, `/${PATH}`), ADDRESSES.whole)
    + outer.slice(own.length).replace(/[^?&#=,;]+/g, (part) => unlinked(part, false, deep + 1)) + (inner < 0 ? "" : rest!.slice(inner).replace(/[^&]+/g, (part) => unlinked(part, cut, deep + 1))) + marks;
}
function apply(text: string, rules: Rule[]): string {
  for (const [form, instead] of rules) text = text.replace(form, typeof instead === "function" ? instead : (whole, ...groups) =>
    // The sentence's own marks stay after what had no quotes.
    instead.replace(/\$(\d)/g, (_, n) => groups[Number(n) - 1] ?? "") + (instead.endsWith(PATH) || instead.endsWith(ADDRESS) ? /(?<![.,:;!?*_])[.,:;!?*_]*$/.exec(whole)![0] : ""));
  return text;
}

// ---- Paths ----
// One character of a path, or a group in brackets, as folders of web frameworks have. A comma counts when more follows.
const PART = "(?:\\\\ |\\([^\\s()]{0,200}\\)|\\[[^\\s\\[\\]]{0,200}\\]|<[^\\s<>/][^\\s<>]{0,200}>|\\{[^\\s{}]{0,200}\\}|,(?=[^\\s\"'`])|[^\\s\"'`<>|;,()\\[\\]{}…\\\\]|\\\\(?![\"'`\\\\]))";
const ROOTS = "(?:home|Users|root|mnt|media|tmp|var|etc|opt|srv|usr|private|Volumes|run|proc|data|workspaces?)";
const FOLDER_IN_LINK = new RegExp(`[/${B}]/+${ROOTS}(?![\\w-])[^]*`, "i");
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
const WINDOWS: Rule[] = [
  [/(?<=(["']))(?:[A-Za-z]:|~|\\\\+[\w.$-]{2,64})(\\+)(?!\\)(?:(?!\1)[^\\\r\n]|(?<!\\)\2(?!\\|["']))+/g, PATH],
  // A network folder, whose host has twice as many before it.
  [/(?<![\w\\])(\\+)\1(?!\\)[\w.$-]{2,64}\1(?![\\"'])(?:[^\s\\"'`<>|;,]|(?<!\\)\1(?![\\"'])| (?=[^\\\r\n"'<>|;,:]{1,80}\1\w))*/g, PATH],
  [new RegExp(`(?<![${WORD}])(?:[A-Za-z]:|~|\\$env:\\w{1,40}|%\\w{1,40}%|\\$HOME|\\$\\{HOME\\})(\\\\+)(?=[\\w.$-])(?:[^\\\\\\s"'\`<>|;,)]|(?<!\\\\)\\1(?![\\\\"'])| (?=[^\\\\\\r\\n"'<>|;,:]{1,80}\\1\\w))*`, "g"), PATH],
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

// A colour code in typed form, an encoded slash before a folder that every machine has, typed escapes, a percent sign's codes, a page's, and characters that only look like those an address or a path has.
const TYPED = new RegExp(`((?:(?<!\\\\)\\\\+(?:0?33|e|x1[bB]|u001[bB])(?:\\[[0-?]*[ -/]*[@-~]|\\([0-~]))+)|(?<=\\w)(%(?:25)*2[Ff])(?=${ROOTS}(?:%|/))|${/(?<!\\)\\+(?:([nrt])|u(?:([\da-fA-F]{4})|\{([\da-fA-F]{1,6})\})|x([\da-fA-F]{2})|(?:0?33|e)(?=[[(\]])|([/_*~.-])|\r?\n)|((?:%(?:25)*[\da-fA-F]{2})+)|&#(?:[xX]([\da-fA-F]{1,6})|(\d{1,7}));|([\uff01-\uff5e\u3002\uff61\u2044\u2215\u2024\u2010-\u2013])/.source}`, "g");
const character = (code: number) => code > 0 && code <= 0x10ffff ? wellFormed(String.fromCodePoint(code)) : "\ufffd";
function percents(written: string): string {
  const plain = written.replace(/%(?:25)+(?=[\da-fA-F]{2})/g, "%");
  // Codes that are no UTF-8: each that is a plain character, and the others as they are.
  let says;
  try { says = decodeURIComponent(plain); } catch { says = plain.replace(/%([0-7][\da-fA-F])/g, (_, code) => String.fromCharCode(parseInt(code, 16))); }
  // A space in a path ends it no more than the code did.
  return says.replace(/\s/g, "\u0001");
}
/** The text with its escapes read, and by each place in it the place in `text` it came from. */
function read(text: string): { says: string; from: (at: number) => number } | undefined {
  let says = "", last = 0;
  const places: [at: number, source: number][] = [[0, 0]];
  for (const { 0: written, 1: colour, 2: slash, 3: space, 4: unit, 5: point, 6: byte, 7: mark, 8: percent, 9: hex, 10: decimal, 11: alike, index } of text.matchAll(TYPED)) {
    const code = unit || point || byte || hex;
    const one = colour ? (/\w/.test(text[index - 1] ?? "") ? "\u0001" : "") : slash ? "\u0001/" : space ? (space === "t" ? "\t" : "\n") : code ? character(parseInt(code, 16)) : mark ?? (percent ? percents(percent)
      : decimal ? character(Number(decimal)) : alike ? (alike >= "\uff01" && alike <= "\uff5e" ? String.fromCharCode(alike.charCodeAt(0) - 0xfee0) : "\u2044\u2215".includes(alike) ? "/" : "\u2010\u2011\u2012\u2013".includes(alike) ? "-" : ".")
        : /\n$/.test(written) ? " " : "\u001b");
    says += text.slice(last, index) + one;
    last = index + written.length;
    // Within what was read, every place is its beginning.
    places.push([says.length - one.length, -index - 1], [says.length, last]);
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
  return clean.split(/(\[(?:path|address|key)\])/).map((part, index) => {
    const found = index % 2 || !part || at < 0 ? -1 : says.indexOf(part, at);
    if (index % 2 || !part) return part;
    at = found < 0 ? -1 : found + part.length;
    return found < 0 ? part : text.slice(from(found), from(at));
  }).join("");
}

/** What a terminal draws with and never shows: whole sequences, with `B` where one stood within or before a word. */
const SEQUENCES = /(?:(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b[\]P^_X][^\u0007\u001b]*(?:\u0007|\u001b\\)?|\u001b[ -/]*[0-~])+/g;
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
/** A value of JSON, by the name it stands under. `{name: "TOKEN", value: …}` names it beside. */
function valueOf(value: unknown, secret: boolean, deep: number): unknown {
  // In its quotes, so that a path with spaces is one.
  if (typeof value === "string") return secret && isSecret("password", value.trim()) ? KEY : whole(IS_PATH.test(value) ? value.replace(IS_PATH, PATH) : value, false, deep + 1);
  if (Array.isArray(value)) return value.map((part) => valueOf(part, secret, deep));
  if (!value || typeof value !== "object") return value;
  const fields = value as Record<string, unknown>, label = [fields.name, fields.key].find((name) => typeof name === "string") as string | undefined;
  const beside = label !== undefined && label.length < 100 && secretField.test(label);
  return Object.fromEntries(Object.entries(fields).map(([name, part]) => [whole(name, false, deep + 1), valueOf(part, secret || (name.length < 100 && secretField.test(name)) || (beside && name === "value"), deep)]));
}
/** A text that is JSON as a whole, maybe after a line that says what it is: cleaned by its values, and as it was when that changes nothing. */
function json(text: string, deep: number): string | undefined {
  const [, line = "", body] = /^([^\n{[]{0,200}\n)?\s*([{[][^]*[}\]])\s*$/.exec(text) ?? [];
  if (!body || deep > ESCAPES_DEEP) return;
  let value;
  try { value = JSON.parse(body); } catch { return; }
  const clean = valueOf(value, false, deep);
  const head = line && whole(line.slice(0, -1), false, deep + 1) + "\n";
  return JSON.stringify(clean) === JSON.stringify(value) ? (head === line ? unseen(text) : head + body) : head + JSON.stringify(clean, null, /^[{[]\n( +)/.exec(body)?.[1]?.length);
}

function whole(text: string, cut: boolean, deep = 0): string {
  const formed = wellFormed(text).replaceAll("\u0001", "");
  return json(formed, deep) ?? plain(formed, cut, 0).replaceAll("\u0001", "");
}

/** The same value with every text in it cleaned, whatever its field is called. `isCut`: whether the app may have cut a text
    at its end, by the name of its field. */
export function cleaned<T>(value: T, isCut: (name: string, text: string) => boolean = () => false, name = ""): T {
  if (typeof value === "string") return whole(value, /…\s*$/.test(value) || isCut(name, value)) as T;
  if (Array.isArray(value)) return value.map((part) => cleaned(part, isCut, name)) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([field, part]) => [field, cleaned(part, isCut, field)])) as T;
  return value;
}

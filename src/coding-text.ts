// The one cleaning step for session text that leaves for Relay's agent: folder paths, private addresses and recognisable
// keys. It knows texts only, and not which of them may leave (coding-history.ts).
//
// It takes what it recognises and can miss the rest: a secret or a machine's name in plain words, and what follows a space
// in a path without quotes. In doubt it takes too much. Texts must come here whole, because a key that was shortened in the
// middle, or whose marks were removed, has no form left to recognise. One cut at its end, as the app cuts titles and lines,
// still counts by its beginning.

const PATH = "[path]", ADDRESS = "[address]", KEY = "[key]";

// A text's end, also where the app put "…".
const END = "(?=…?\\s*$)";
// Stands, only while a text is cleaned, where a word can begin although a letter or a digit comes before: after an escaped
// line break, a colour code and a percent sign's code. No text has it, because control characters go first.
const START = "\u0001";
const STARTS = /\\[nrt]|\x1b\[[\d;]*m|%[\da-f]{2}/gi;
type Rule = [form: RegExp, instead: string | ((...match: string[]) => string)];

// ---- Keys ----
// What follows the name of a secret: a mark or several, a type, a table's line, or a YAML block, with Markdown's marks around.
const TYPE = "(?:str|string|bytes|text|any|&str|SecretStr|Optional\\[str\\])", MARKS = "[*_`\\\\\"']*";
const IS = `${MARKS}\\s*(?::\\s*${TYPE}\\s*=|:=|=>|={1,3}|:\\s*[|>][+-]?\\s*\\n|[:|])[*_]*\\s*(?:(?:\\$|[a-z]{1,2})(?=\\\\?["']))?(?=\\S)`;
const VALUE = "\\\\\"(?:(?!\\\\\")[^])*(?:\\\\\"|$)|\"(?:\\\\[^]|[^\"\\\\])*(?:\"|\\\\?$)|'(?:\\\\[^]|[^'\\\\])*(?:'|\\\\?$)|`[^`]*(?:`|$)|(?:&(?![\\w.-]+=)|[^\\s\"'`&])+";
const KEYS: Rule[] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g, KEY],
  // By their beginnings. Shorter ones count only at a text's end.
  [new RegExp(`(?<![A-Za-z0-9])(?:sk-|pk-lf-|[sr]k_(?:live|test)_|whsec_|gh[pousr]_|github_pat_|xox[a-z]-|xapp-|tskey-|hf_|npm_|pypi-|glpat-|dop_v1_|shpat_|sbp_|ya29\\.|SG\\.)(?:[\\w.-]{12,}|[\\w.-]*${END})`, "g"), KEY],
  [new RegExp(`(?<![A-Za-z0-9])(?:AKIA|ASIA)(?:[A-Z0-9]{12,}|[A-Z0-9]*${END})`, "g"), KEY],
  [new RegExp(`(?<![A-Za-z0-9])(?:AIza|eyJ)(?:[\\w-]{16,}(?:\\.[\\w-]*)*|[\\w-]*${END})`, "g"), KEY],
  [/AGE-SECRET-KEY-1\w*/gi, KEY],
  // A header's whole value, to the end of its line or quotes.
  [/(?<![\w-])((?:proxy-)?authorization|(?:set-)?cookie|x-api-key)([*_]*\\?["']?[*_]*\s*[:=][*_]*\s*\\?["']?)[^"'\r\n\\]+/gi, `$1$2${KEY}`],
  [/(?<![\w-])(Bearer|Basic)\s+(?=[\w.~+/=-]*\d|[\w.~+/=-]{20})[\w.~+/=-]{6,}/gi, `$1 ${KEY}`],
  [/(?<![\w-])(--(?:password|passwd|pass|token|secret|api-?key|auth))\s+(?:"[^"]*(?:"|$)|'[^']*(?:'|$)|(?!-)\S+)/gi, `$1 ${KEY}`],
  // What is named a secret, with its value: in quotes to their end, or else to the next space.
  [new RegExp(`(password|passwd|passphrase|passcode|(?<=[_-])pass|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)((?:[_-]\\w{1,40}|key|value)?)(${IS})(${VALUE})`, "gi"),
    (whole, name, more, between, value) => {
      const quote = /^(?:\\?["'`])?/.exec(value!)![0], tail = quote ? "" : /(?:\\[nrt"']?|[,;)}\]|*_])*$/.exec(value!)![0];
      const word = value!.slice(quote.length, value!.length - (quote && value!.endsWith(quote) && value!.length > quote.length ? quote.length : tail.length));
      // A type, a count, nothing at all or what was taken already is no secret.
      if (!word || /^(?:(?:string|number|boolean|true|false|null|undefined|none|any|unknown)(?!\w)|\[(?:key|path|address)\]?$)/i.test(word) || /token/i.test(name!) && /^\d{1,8}$/.test(word)) return whole!;
      return `${name}${more}${between}${quote}${KEY}${quote}${tail}`;
    }],
];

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
const ADDRESSES: Rule[] = [
  [new RegExp(`(?<![\\w:.])(?:\\[${PRIVATE_V6}\\]|${PRIVATE_V6})${PORT}${REST}`, "gi"), ADDRESS],
  [new RegExp(`(?<![\\w:.])(?:f[cd][\\da-f]{2}|fe[89ab][\\da-f]):[\\da-f]{1,4}:?${END}`, "gi"), ADDRESS],
  [new RegExp(`(?<![\\w.])${PRIVATE_V4}(?![\\d]|\\.\\d)${PORT}${REST}`, "g"), ADDRESS],
  [new RegExp(`(?<![\\w.])${CUT_V4}${END}`, "g"), ADDRESS],
  // A file such as `config.local.json` is no host, nor is `.env.local`.
  [new RegExp(`(?<![\\w.@-])(?:[\\w.+-]+@)?(?:localhost|[\\w-][\\w.-]*\\.${PRIVATE_NAME})(?![\\w-]|\\.\\w)${PORT}${REST}`, "gi"), ADDRESS],
  [new RegExp(`(?<![\\w.-])[\\w-][\\w.-]*(?:\\.ts\\.ne?|\\.tail[\\da-f]{3,}[\\w.]*)${END}`, "gi"), ADDRESS],
  // A sign-in on another machine: with a path there, for a program that signs in, or on a name without a dot, which no
  // e-mail address has. One at a public code host, as in `git@example.com:org/repo`, names no machine of the user's, and
  // `name@latest` is a package.
  [/(?<![\w.+@/-])(?!git@[\w-]+\.)[a-z_][\w.+-]*@[a-z][\w.-]*:(?!\/\/)[^\s"'`<>)\]}]*/gi, ADDRESS],
  [/(?<![\w-])((?:ssh|scp|sftp|rsync|mosh)\s(?:[^\r\n|;&]{0,120}[^\w.+\r\n|;&-])?)[\w.+-]{1,64}@[\w.-]+/g, `$1${ADDRESS}`],
  [/(?<![\w.+@/-])[a-z_][\w.+-]*@(?!(?:latest|next|beta|alpha|rc|canary|dev|stable|lts|main|master|workspace|v\d+)(?![\w-]))[a-z][\w-]*(?![\w@-]|\.\w)/gi, ADDRESS],
];

// The kinds of link that can lead to a public place. Any other opens something on this computer, as an editor's does.
const PUBLIC = /^(?:https?|wss?|s?ftp|ssh|git(?:\+\w+)?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|smtps?|imaps?):\/\//i;

/** A link, without its sign-in; or the address alone when its host is private or cannot be told. `last`: the text ends with it. */
function link(written: string, last: boolean): string {
  const marks = /[.,:;!?*_~]*$/.exec(written)![0], url = written.slice(0, written.length - marks.length);
  const [, scheme, host, port, rest] = /^([a-z][\w+.-]*:\/\/)(?:[^/?#]*@)?([\p{L}\p{N}._-]+)(:\d+)?([^]*)$/iu.exec(url) ?? [];
  if (!scheme || !PUBLIC.test(scheme) || [host!, host!.replaceAll("-", ".")].some((name) => privateHost.test(name)) || (last && !rest && cutHost.test(host!))) return ADDRESS + marks;
  // The link's own path is no folder, but can name an address. What follows a mark in it, or right after the host, can be anything.
  const own = /^(?:\/[^?#,;:=]*)?/.exec(rest!)![0];
  return scheme + host + (port ?? "") + addresses(own) + rest!.slice(own.length).replace(/[^?&#=,;]+/g, (part) => unlinked(part)) + marks;
}
const apply = (text: string, rules: Rule[]) => {
  for (const [form, instead] of rules) text = text.replace(form, typeof instead === "function" ? instead : (whole, ...groups) =>
    // The sentence's own marks stay after what had no quotes.
    instead.replace(/\$(\d)/g, (_, n) => groups[Number(n) - 1] ?? "") + (instead.endsWith(PATH) || instead.endsWith(ADDRESS) ? /[.,:;!?*]*$/.exec(whole)![0] : ""));
  return text;
};
const addresses = (text: string) => apply(text, ADDRESSES);

// ---- Paths ----
// One character of a path, or a group in brackets, as folders of web frameworks have. A comma counts when more follows.
const PART = "(?:\\\\ |\\([^\\s()]*\\)|\\[[^\\s\\[\\]]*\\]|<[^\\s<>/][^\\s<>]*>|\\{[^\\s{}]*\\}|,(?=[^\\s\"'`])|[^\\s\"'`<>|;,()\\[\\]{}…])";
const ROOTS = "(?:home|Users|root|mnt|media|tmp|var|etc|opt|srv|usr|private|Volumes|run|proc|data|workspaces?)";
// What a path's beginning looks like: two parts, or a folder that every machine has at its root.
const BEGINS = `(?:\\\\?/+(?:${ROOTS}(?![\\w-])|[^\\s/"'\`<>]+/)|~[A-Za-z_]?[\\w.-]*\\\\?/|[A-Za-z]:(?:\\\\|/(?!/)))`;
// Letters that could make what follows the rest of a word. Scripts written without spaces are not among them.
const WORD = "A-Za-z0-9\\u00c0-\\u024f\\u0370-\\u052f";
// Where one can begin: not in the middle of a word or a relative path, but after a compiler's `-I`.
const BEFORE = `(?:(?<![${WORD}_./\\\\~@$%\\]}-])|(?<=(?:^|\\s)-[A-Za-z])|(?<=(?:^|[^\\\\])\\\\(?=/)))`;
// In quotes, with its spaces and the other quotes in it, also when the closing one was cut off.
const OPTION = "(?:--?[\\w-]+=|file://|@)?";
const QUOTED: Rule[] = [
  [new RegExp(`(\\\\?["'\`])(?=${OPTION}${BEGINS})(?:(?!\\1)[^\\r\\n])*(\\1|$)`, "g"), `$1${PATH}$2`],
  [new RegExp(`“(?=${OPTION}${BEGINS})[^”\\r\\n]*(”|$)`, "g"), `“${PATH}$1`],
  [new RegExp(`<(?=${BEGINS})[^<>\\r\\n]*>`, "g"), `<${PATH}>`],
  // A network folder: its host can look like a private address, and its names like escaped line breaks.
  [/(?<![\w\\])\\\\+[\w.$-]+\\[^\s"'`<>|]*/g, PATH],
];
const PATHS: Rule[] = [
  [/(?:\$HOME|\$\{HOME\}|%USERPROFILE%|%HOMEPATH%|%APPDATA%|%LOCALAPPDATA%|\$env:USERPROFILE)[\\/][^\s"'`<>|;,)]*/gi, PATH],
  // Windows paths may have spaces before a later backslash.
  [new RegExp(`(?<![${WORD}])[A-Za-z]:\\\\(?:[^\\s"'\`<>|;,]| [^\\s"'\`<>|;,\\\\]+(?=\\\\))*`, "gu"), PATH],
  [new RegExp(`${BEFORE}${BEGINS}${PART}*`, "gu"), PATH],
  // A folder that every machine has counts after any mark too, as in `@/home/…`, where `@/components/…` is a relative path.
  [new RegExp(`(?:(?<![${WORD}./\\\\])|(?<=[${WORD}]\\.))(?:/+${ROOTS}(?![\\w-])|~[A-Za-z_]?[\\w.-]*/)${PART}*`, "gu"), PATH],
  // A climb to one, and as git shows a file outside a repository.
  [new RegExp(`(?<![\\w./])(?:(?:\\.\\./)+|[ab]/)(?:home|Users|root|mnt)/${PART}*`, "gu"), PATH],
  // Claude Code names a session's folder by its path, with dashes.
  [/(?<![\w-])(?:-(?:home|Users|root|mnt|media|tmp|var|opt|srv|private|Volumes)-|[A-Za-z]--)[\w.-]+/g, PATH],
];

const LINK = /(?<![\w+.-])[a-z][\w+.-]*:\/\/(?:[^\s"'`<>/?#@]*@)*(?:\[[\da-f:.%]*\])?[^\s"'`<>()\]{}|…\\]*/gi;

/** A text with its links apart from the rest. */
function unlinked(text: string): string {
  let clean = "", from = 0;
  const between = (part: string, last: boolean) => {
    // `END` must not take the place before a link for the text's end.
    const mark = last ? "" : "\u0000";
    return apply(addresses(part + mark), PATHS).replace("\u0000", "");
  };
  for (const { 0: url, index } of text.matchAll(LINK)) {
    clean += between(text.slice(from, index), false) + link(url, index + url.length === text.length);
    from = index + url.length;
  }
  return clean + between(text.slice(from), true);
}

/** Half of a character, as a cut leaves it, becomes the sign for an unknown one. */
export const wellFormed = (text: string) => text.replace(/[\ud800-\udfff]/gu, "\ufffd");

function cleanedText(text: string, depth = 0): string {
  // Characters that show nothing could stand in the middle of a key or hide the order of a text.
  text = wellFormed(text).replace(/[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "");
  // Encoded as in a link: looked at as what it says, and left as it is when that has nothing to take.
  if (depth < 3) text = text.replace(/(?<![^\s"'<>`])[^\s"'<>`]+/g, (word) => {
    if (!/%(?:25)*(?:2F|5C)/i.test(word)) return word;
    let says;
    try { says = decodeURIComponent(word); } catch { return word.replace(/%(?:25)*(?:2F|5C)[^\s&]*/gi, PATH); }
    const clean = cleanedText(says, depth + 1);
    return clean === says ? word : clean;
  });
  text = apply(text, QUOTED).replace(STARTS, `$&${START}`);
  text = apply(text, KEYS).replace(/(?<![\w+.-])file:\/\/[^\s"'`<>)\]]*/gi, PATH);
  return unlinked(text).replace(/[\u0001\x1b]/g, "");
}

/** The same value with every text in it cleaned, whatever its field is called. */
export function cleaned<T>(value: T): T {
  if (typeof value === "string") return cleanedText(value) as T;
  if (Array.isArray(value)) return value.map(cleaned) as T;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([name, part]) => [name, cleaned(part)])) as T;
  return value;
}

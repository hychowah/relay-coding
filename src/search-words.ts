// How a question's words are looked for in what was said: by words, never by meaning. A question's own small words do not
// count, English words match over their simple endings, and letters match without case or accents. One or two words must all
// be there; of more, two thirds. Each function is a function of its text alone.

/** What to look for. `words`: English and like words, by their stems; `signs`: words of a script that writes no spaces. */
export interface Sought { words: Set<string>; signs: Set<string>; phrase: string }
/** `phrase`: the whole question stands there as written. `share`: of its words, 1 for all. */
export interface Fit { phrase: boolean; share: number }

const SPACELESS = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]+/gu;
const WORD = /[\p{L}\p{N}]+/gu;
// What a question is made of, and what it calls the place it asks about.
const SMALL = new Set(`a about all am an and any anything are as ask asked at be been but by can could did do does done for from get give had has have he her
  his how i if in into is it its just know last latest me mention mentioned my no not of on or our out please said say says she should show so some something
  talk talked tell that the their them then there these they thing this those to told us was we were what when where whether which who whom whose why will
  with would yet you your agent agents chat coding conversation conversations message messages session sessions t s re ve ll d m`.split(/\s+/));
const SMALL_SIGNS = new Set(["的", "了", "吗", "呢", "吧", "啊", "是", "是否", "我", "我们", "你", "你们", "他", "她", "它", "他们", "在", "有", "没有", "有没有", "和", "与", "或", "就", "都", "也", "还", "把", "被", "对",
  "关于", "什么", "为什么", "怎么", "怎样", "如何", "哪", "哪个", "哪些", "哪里", "谁", "几", "多少", "何时", "什么时候", "时候", "请", "请问", "说", "说过", "过", "到", "会话", "这", "这个", "那", "那个", "个", "不", "会", "能", "可以", "要"]);
const segments = new Intl.Segmenter("zh", { granularity: "word" });

const folded = (text: string) => text.normalize("NFKD").replace(/\p{M}+/gu, "").toLowerCase().normalize("NFC").replace(/(?<=\p{L})['’](?=\p{L})/gu, "");
/** An English word without its simple endings. Two forms of one word only have to come out alike. */
function stem(word: string) {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  let base = word.replace(/ies$/, "y").replace(/(?<![sui])s$/, "");
  const cut = base.replace(/(?:ing|ed)$/, "");
  if (cut !== base && cut.length >= 3 && /[aeiouy]/.test(cut)) base = cut.replace(/([bdfgmnprt])\1$/, "$1");
  return base.length > 3 ? base.replace(/e$/, "") : base;
}
/** Words and signs apart, in order. */
const wordsOf = (text: string) => text.replace(SPACELESS, " ").match(WORD) ?? [];
const asPhrase = (text: string) => ` ${(text.match(WORD) ?? []).join(" ")} `;

/** What a question looks for, or undefined when it has only small words. */
export function soughtIn(question: string): Sought | undefined {
  const text = folded(question), signs = (text.match(SPACELESS) ?? []).flatMap((run) => [...segments.segment(run)].map(({ segment }) => segment)).filter((word) => !SMALL_SIGNS.has(word));
  const words = new Set(wordsOf(text).filter((word) => !SMALL.has(word)).map(stem));
  return words.size + signs.length ? { words, signs: new Set(signs), phrase: asPhrase(text) } : undefined;
}

/** Which of the sought words a text has. Made once for a text and joined over an exchange with `fitOf`. */
export function foundIn(text: string, { words, signs, phrase }: Sought): { found: Set<string>; phrase: boolean } {
  const plain = folded(text), found = new Set<string>();
  if (words.size) for (const word of wordsOf(plain)) { const base = stem(word); if (words.has(base)) found.add(base); }
  for (const sign of signs) if (plain.includes(sign)) found.add(sign);
  return { found, phrase: found.size === words.size + signs.size && asPhrase(plain).includes(phrase) };
}

/** Whether what was found in the messages of one exchange is enough. */
export function fitOf(messages: { found: Set<string>; phrase: boolean }[], { words, signs }: Sought): Fit | undefined {
  const sought = words.size + signs.size, found = new Set(messages.flatMap(({ found }) => [...found])).size;
  return found >= (sought < 3 ? sought : Math.ceil(sought * 2 / 3)) ? { phrase: messages.some(({ phrase }) => phrase), share: found / sought } : undefined;
}

/** The part of a text with the most of the sought words, at most `most` characters, from a word on. */
export function passageOf(text: string, sought: Sought, most: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= most) return line;
  let best = 0, count = -1;
  // Half a passage at a time, so that what stands over an edge is whole in the next.
  for (let start = 0; start < line.length; start += most >> 1) {
    const { found, phrase } = foundIn(line.slice(start, start + most - 2), sought), here = found.size + (phrase ? 1 : 0);
    if (here > count) { best = start; count = here; }
  }
  const room = most - 2, from = best && (line.indexOf(" ", best) + 1 || best), begin = from < best + 40 ? from : best, end = line.slice(begin, begin + room);
  return `${begin ? "…" : ""}${end.trim()}${begin + room < line.length ? "…" : ""}`;
}

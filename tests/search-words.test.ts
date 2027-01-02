// Which questions find what was said. Every text is invented.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fitOf, foundIn, passageOf, soughtIn } from "../src/search-words.ts";

const exchanges: Record<string, string[]> = {
  recipes: ["The recipe search misses plurals. Please fix it.", "The search now finds plurals and accented names like crème brûlée; all tests pass."],
  invoices: ["Export one invoice file a month.", "I made the monthly export. Customers' names stay out of the file name."],
  login: ["Keep the old login address working.", "Kept it: the old address redirects to the new form for ninety days."],
  chinese: ["请删除旧的登录页面。", "旧的登录页面已经删除，测试全部通过。"],
};
const finds = (question: string) => {
  const sought = soughtIn(question);
  return !sought ? [] : Object.entries(exchanges).flatMap(([name, texts]) => fitOf(texts.map((text) => foundIn(text, sought)), sought) ? [name] : []);
};

test("a question finds the exchange that shares its words, and no other", () => {
  for (const [question, found] of [
    ["Why did the recipe search miss plurals?", ["recipes"]], ["creme brulee", ["recipes"]], ["What did we say about exporting invoices?", ["invoices"]],
    ["Which session redirects the login address?", ["login"]], ["how many days does the old address redirect", ["login"]], ["customer name in the file", ["invoices"]],
    ["删除登录页面了吗？", ["chinese"]], ["INVOICE", ["invoices"]], ["one invoice file a month", ["invoices"]],
    ["sign-in page", []], ["When do we deploy the payment service?", []], ["What did the session say?", []], ["为什么支付服务很慢？", []], ["?!", []], ["", []], ["recipe invoice", []], ["login form colours in dark mode", []],
  ] as [string, string[]][]) assert.deepEqual(finds(question), found, question);
});

test("forms of one word come out alike, and short words stay apart", () => {
  const same = (one: string, other: string) => { const sought = soughtIn(one)!; return !!fitOf([foundIn(other, sought)], sought); };
  for (const [one, other] of [["merge", "merged"], ["merging", "merges"], ["plan", "planned"], ["searches", "searching"], ["entries", "entry"], ["page", "pages"], ["user's", "users"], ["status", "status"], ["files", "file"], ["don’t", "don't"]]) assert.ok(same(one!, other!) && same(other!, one!), `${one} ${other}`);
  for (const [one, other] of [["bus", "bu"], ["red", "r"], ["string", "str"], ["port", "report"], ["3263", "326"]]) assert.ok(!same(one!, other!), `${one} ${other}`);
});

test("the whole question as written counts as a phrase, and the best passage is the one with its words", () => {
  const sought = soughtIn("the old address")!;
  assert.deepEqual([foundIn("Keep the OLD address.", sought).phrase, foundIn("The address is old.", sought).phrase, foundIn("bold address", sought).phrase], [true, false, false]);
  const long = `${"Nothing here. ".repeat(100)}Keep the old address for ninety days. ${"Nothing more. ".repeat(100)}`, passage = passageOf(long, sought, 300);
  assert.ok(passage.includes("old address") && passage.length <= 300 && passage.startsWith("…") && passage.endsWith("…"), passage);
  assert.equal(passageOf("Short\n\nold address.", sought, 300), "Short old address.");
  assert.ok(passageOf("要".repeat(5_000), sought, 300).length <= 300);
});

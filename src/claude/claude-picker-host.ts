// The PTY host of one Claude Code model or effort change, started by claude-picker.ts as
// `node claude-picker-host.ts <claude> <short id> <model|effort> <value>` in the conversation's folder. It starts
// `claude attach <short id>` and nothing else: node-pty leaves the PTY open to every process its owner starts, so only
// this process and the attach client hold it. It reads Claude Code's screen with a headless terminal, makes the change
// in Claude Code's own /model or /effort picker with the key its footer names for the session only: `s`, whose
// picker's Enter saves the choice as the user's default for new sessions and is never pressed there, or Enter in a
// picker whose footer says Enter uses the choice for this session only and offers no saving. Then it hangs the attach
// client up, which leaves the worker running.
// stdout: one line, {"ok":true} or {"error":"<phrase>"}. Phrases are fixed text, except the one line an attach client
// printed when it ended before Claude Code drew its own screen and showed nothing else (a refusal such as "No session
// matching …"); nothing else of the screen leaves this process.
// The end of stdin, or SIGTERM, abandons the change. Any way the change ends, a picker or switch notice that this
// host's Enter opened is closed with Esc first, also one that draws late: Claude Code keeps a picker open after its
// attach client is gone, and its list then shows it waiting.
// Screens and keys are Claude Code 2.1.340's (docs/development.md).
import { spawn, type IPty } from "@lydell/node-pty";
import headless from "@xterm/headless";

const [claude, short, kind, value] = process.argv.slice(2) as [string, string, "model" | "effort", string];
const COLS = 80, ROWS = 24;
const READY_WAIT = 10_000; // ms for Claude Code to draw its input after attaching, also to a worker just resumed
const SETTLE = 300; // ms without new output before the input is read
const STEP_WAIT = 5_000; // ms for each screen the change waits for
const HANGUP_LIMIT = 2_000; // ms the hung-up attach client has before it is killed
const LATE_WAIT = 1_500; // ms a change that failed after Enter waits for a picker still to draw, to close it
const CLOSE_WAIT = 1_000; // ms for each Esc to close a picker or notice
const ESC = "\x1b", UP = "\x1b[A", DOWN = "\x1b[B", RIGHT = "\x1b[C", LEFT = "\x1b[D", CLEAR_INPUT = "\x15";

const PROMPT = "Finish the Claude Code prompt before changing model or effort.";
const DRAFT = "Finish the draft in Claude Code's terminal before changing model or effort.";
const CHOOSE = kind === "model" ? "Choose this model in Claude Code's terminal." : "Choose this effort level in Claude Code's terminal.";
const UNCONFIRMED = "Claude Code did not confirm the change. Check the conversation in Claude Code before trying again";
const CLOSED = "Claude Code closed the attach before confirming the change. Check the conversation in Claude Code before trying again";

const screen = new headless.Terminal({ cols: COLS, rows: ROWS, scrollback: 0, allowProposedApi: true });
// `entered`: Enter went to the typed command and the change is not yet confirmed, so a picker may be open.
// `drawn`: Claude Code's own screen (its input box or a picker's bar) has been shown, so the screen holds conversation.
let attach: IPty, revision = 0, lastOutput = Date.now(), exited = false, abandoned = false, entered = false, typed = "";
let drawn = false;
try {
  attach = spawn(claude, ["attach", short], { name: "xterm-256color", cwd: process.cwd(), env: process.env, cols: COLS, rows: ROWS });
} catch (error) {
  answer({ error: `the picker could not start: ${(error as Error).message}` });
  process.exit(1);
}
attach.onData((data) => {
  screen.write(data, () => {
    revision++;
    lastOutput = Date.now();
    drawn ||= claudeScreen();
  });
});
const attachEnded = new Promise<void>((done) => attach.onExit(() => { exited = true; done(); }));

function answer(result: object) { process.stdout.write(`${JSON.stringify(result)}\n`); }
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const parsed = () => new Promise<void>((done) => screen.write("", done));
// Claude Code's own screen: its input box, or the bar above a picker or notice.
const claudeScreen = () => inputText() !== null || lines().some((line) => line.startsWith("▔"));
const row = (y: number) => screen.buffer.active.getLine(screen.buffer.active.baseY + y);
const lines = () => Array.from({ length: ROWS }, (_, y) => row(y)?.translateToString(true) ?? "");
const isRule = (y: number) => /^─{10}/.test(row(y)?.translateToString(true) ?? "");

/**
 * The text typed in Claude Code's input box, the rows between two rules near the bottom that hold the cursor and start
 * with `❯ `; null when no input box is shown (a picker, menu or question). A suggestion Claude Code shows in an empty
 * input is dim, so only cells that are not dim count as text. A selected menu row also starts with ❯, hence the rules.
 */
function inputText(): string | null {
  const cursor = screen.buffer.active.cursorY;
  let top = cursor, bottom = cursor + 1;
  while (top > 0 && !isRule(top - 1)) top--;
  while (bottom < ROWS && !isRule(bottom)) bottom++;
  if (top === 0 || bottom >= ROWS || bottom < ROWS - 6 || !/^❯[  ]/.test(row(top)!.translateToString(true))) return null;
  let text = "";
  for (let y = top; y < bottom; y++) {
    const line = row(y)!;
    for (let x = 2; x < COLS; x++) {
      const cell = line.getCell(x);
      if (cell && !cell.isDim()) text += cell.getChars() || " ";
    }
    text += "\n";
  }
  return text.trim();
}

/** Keys for the attach client, refused once the change is abandoned, so that none follows the host's tidying. */
function press(keys: string) {
  if (abandoned) throw new Error(UNCONFIRMED);
  attach.write(keys);
}

const TITLE = kind === "model" ? "Select model" : "Effort";
/**
 * The row of the open picker's title: a picker or notice replaces the input box and draws below a ▔ bar, so a
 * conversation line above the bar that reads the same is not taken for it. -1 when no picker is shown.
 */
function titleRow() {
  if (inputText() !== null) return -1;
  const all = lines(), bar = all.findLastIndex((line) => line.startsWith("▔"));
  return bar < 0 ? -1 : all.findIndex((line, y) => y > bar && line.trim() === TITLE);
}
const pickerOpen = () => titleRow() >= 0;
// The open picker's footer, its last row, found only below its title: conversation above may read the same.
function footerLine() {
  const title = titleRow();
  return title < 0 ? undefined : lines().slice(title + 1).findLast((line) => line.includes("Esc to cancel"));
}
// A picker is read only once its footer is drawn: a redraw can reach the screen in parts.
const pickerDrawn = () => footerLine() !== undefined;
/**
 * The key the open picker's footer names for a session-only choice of the selected value: `s`, or Enter only where the
 * footer says Enter uses the choice for this session and nothing saves it (2.1.340's effort picker at max). The footer
 * follows the selection, so it is read only once the selection has settled on the chosen value. Null: none.
 */
function sessionOnlyKey() {
  const footer = footerLine() ?? "";
  if (/(?:^|· )s to use this session only/.test(footer.trim())) return "s";
  if (/(?:^|· )Enter to use this session only/.test(footer.trim()) && !/\bsave\b/.test(footer)) return "\r";
  return null;
}
/**
 * The rows of the switch notice Claude Code may show before switching a conversation's model, about its cache, below
 * its title; null when none is shown. Like a picker, it replaces the input box and draws below a ▔ bar, so a
 * conversation line above the bar that reads the same is not taken for it.
 */
const NOTICE_TITLE = "Switch model?";
function noticeRows() {
  if (inputText() !== null) return null;
  const all = lines(), bar = all.findLastIndex((line) => line.startsWith("▔"));
  const title = bar < 0 ? -1 : all.findIndex((line, y) => y > bar && line.trim() === NOTICE_TITLE);
  return title < 0 ? null : all.slice(title + 1);
}
const noticeOpen = () => noticeRows() !== null;
// Claude Code's input box is back: no picker or notice is shown. A redraw cleared but not yet drawn down to the input
// or a picker's bar shows neither this nor a picker, so a wait for a picker to go waits for this instead.
const inputBack = () => inputText() !== null;

async function waitFor(check: () => boolean, ms: number, whileAbandoned = false) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    if (exited || (abandoned && !whileAbandoned)) return false;
    await parsed();
    if (check()) return true;
    await sleep(25);
  }
  return false;
}

/** The model rows of the open picker, by their number, as the first word of each row's name in lower case. */
function modelRows() {
  const all = lines(), title = titleRow();
  return title < 0 ? [] : all.slice(title + 1).flatMap((line) => {
    const match = /^\s*(❯)?\s*(\d+)\.\s+(\S+)/.exec(line);
    return match ? [{ selected: !!match[1], number: Number(match[2]), name: match[3].toLowerCase() }] : [];
  });
}

/** The effort slider: the words under its track, and the one nearest its ▲ marker. */
function slider() {
  const all = lines(), from = titleRow() + 1;
  const y = all.findIndex((line, index) => index >= from && line.includes("▲"));
  if (from <= 0 || y < 0) return { levels: [] as string[], selected: "" };
  const track = all[y], start = track.search(/[─▲]/), end = Math.max(track.lastIndexOf("─"), track.indexOf("▲")), pointer = track.indexOf("▲");
  const words = [...(all[y + 1] ?? "").matchAll(/\b[a-z]+\b/g)].filter((word) => word.index! >= start && word.index! <= end);
  const middle = (word: RegExpMatchArray) => word.index! + word[0].length / 2;
  const selected = words.reduce<RegExpMatchArray | undefined>((best, word) =>
    !best || Math.abs(middle(word) - pointer) < Math.abs(middle(best) - pointer) ? word : best, undefined);
  return { levels: words.map((word) => word[0]), selected: selected?.[0] ?? "" };
}

/** Claude Code's answer to the change: the last command output line above the input. */
function confirmed() {
  const said = lines().filter((line) => /^\s*⎿/.test(line)).at(-1)?.replace(/^\s*⎿\s*/, "") ?? "";
  if (kind === "effort") return new RegExp(`^Set effort level to ${value} \\(this session only\\)`).test(said);
  const match = /^(?:Set model to (.+) for this session only|Kept model as (.+))$/.exec(said.trim());
  const name = (match?.[1] ?? match?.[2] ?? "").toLowerCase();
  return !!match && (value === "default" ? name.endsWith("(default)") : name.startsWith(value));
}

async function change() {
  // Claude Code draws the conversation, then its input, a moment after the attach client connects.
  if (!await waitFor(() => inputText() !== null && Date.now() - lastOutput >= SETTLE, READY_WAIT)) throw new Error(PROMPT);
  if (inputText() !== "") throw new Error(DRAFT);
  const command = `/${kind}`;
  press(`\x1b[200~${command}\x1b[201~`);
  typed = command;
  // Claude Code redraws on its own schedule: Enter goes only once the command shows in the input.
  if (!await waitFor(() => inputText() === command, STEP_WAIT)) throw new Error(UNCONFIRMED);
  press("\r");
  entered = true;
  if (!await waitFor(pickerDrawn, STEP_WAIT)) throw new Error(UNCONFIRMED);
  typed = "";
  if (!sessionOnlyKey()) throw new Error(CHOOSE);
  // The footer as the picker opened, before any key moved the selection.
  const opening = footerLine();
  let moved = false;
  if (kind === "model") {
    // The selection moves toward the chosen row, or down while that row is outside a short list's window.
    for (let step = 0; step < 12; step++) {
      const rows = modelRows(), selected = rows.find((entry) => entry.selected);
      if (!selected) throw new Error(CHOOSE);
      if (selected.name === value) break;
      const target = rows.find((entry) => entry.name === value);
      press(!target || target.number > selected.number ? DOWN : UP);
      moved = true;
      if (!await waitFor(() => pickerDrawn() && modelRows().some((entry) => entry.selected && entry.number !== selected.number), STEP_WAIT))
        throw new Error(CHOOSE);
    }
    if (!modelRows().some((entry) => entry.selected && entry.name === value)) throw new Error(CHOOSE);
  } else {
    const { levels, selected } = slider(), from = levels.indexOf(selected), to = levels.indexOf(value);
    if (from < 0 || to < 0) throw new Error(CHOOSE);
    if (to !== from) {
      press((to > from ? RIGHT : LEFT).repeat(Math.abs(to - from)));
      moved = true;
    }
    if (!await waitFor(() => pickerDrawn() && slider().selected === value, STEP_WAIT)) throw new Error(CHOOSE);
  }
  const chosen = kind === "model" ? () => modelRows().some((entry) => entry.selected && entry.name === value)
    : () => slider().selected === value;
  const sessionOnly = await settledKey(chosen, moved, opening);
  if (!sessionOnly) throw new Error(CHOOSE);
  press(sessionOnly);
  if (kind === "model") {
    // Only the notice's own Yes row is chosen, once the notice is drawn past it. The picker has gone without a notice
    // only once the input box is back: a redraw cleared but not yet drawn shows neither.
    const yes = () => {
      const rows = noticeRows() ?? [], at = rows.findIndex((line) => /^\s*❯ 1\. Yes, switch to /.test(line));
      return at >= 0 && rows.slice(at + 1).some((line) => line.trim());
    };
    await waitFor(() => yes() || inputBack(), STEP_WAIT);
    if (yes()) press("\r");
  }
  if (!await waitFor(() => !pickerOpen() && inputText() === "" && confirmed(), STEP_WAIT)) throw new Error(UNCONFIRMED);
  entered = false;
}

/**
 * The key the footer names for a session-only choice, once consecutive reads SETTLE apart agree on it: two for `s`,
 * three for Enter, which saves the user's default at other values. Each read is taken in one synchronous step from a
 * picker drawn down to its footer with the selection on the chosen value, so every read also checks the selection, and
 * the key is typed in the step after the last. A footer redrawn in place can still show the value the selection left,
 * so once the selection has moved, Enter is not taken from the footer the picker opened with. `s`, which never saves, has
 * no such guard: the levels that offer it show the same footer, so a footer left from one of them for longer than SETTLE
 * gives `s` at max, where it does nothing and the change ends unconfirmed. A read that differs starts the count again.
 * Null when no key settles within STEP_WAIT.
 */
async function settledKey(chosen: () => boolean, moved: boolean, opening: string | undefined) {
  const end = Date.now() + STEP_WAIT;
  let last: string | null = null, count = 0;
  while (await waitFor(() => pickerDrawn() && chosen(), end - Date.now())) {
    let key = sessionOnlyKey();
    if (key === "\r" && moved && footerLine() === opening) key = null;
    count = key === last ? count + 1 : 1;
    last = key;
    if (key && count >= (key === "s" ? 2 : 3)) return key;
    await sleep(SETTLE);
  }
  return null;
}

/**
 * Leaves Claude Code as it was found: a picker or notice this host's Enter opened is closed, after waiting briefly for
 * one still to draw, and a command this host typed that is still in the input is cleared.
 */
async function tidy() {
  if (exited) return;
  await parsed();
  if (entered) {
    // Closing reads the notice more loosely than Enter does, with the bar above its title optional: with no input box
    // and the screen quiet for SETTLE, a "Switch model?" line with a "1. Yes, switch to" row below it counts as a notice
    // to close. A title alone, as conversation may hold, does not: Esc there could reach another prompt.
    const unbarred = () => inputText() === null && Date.now() - lastOutput >= SETTLE && lines().some((line, y, all) =>
      line.trim() === NOTICE_TITLE && all.slice(y + 1).some((below) => /^\s*(?:❯\s*)?1\. Yes, switch to /.test(below)));
    const shown = () => pickerOpen() || noticeOpen() || unbarred();
    await waitFor(shown, LATE_WAIT, true);
    for (let tries = 0; tries < 2 && !exited && shown(); tries++) {
      attach.write(ESC);
      // Closed once the input box is back. Otherwise the next try is decided from a screen drawn down to the picker's
      // title or the input, never from a redraw still under way, which shows neither.
      if (!await waitFor(inputBack, CLOSE_WAIT, true)) await waitFor(() => inputBack() || shown(), CLOSE_WAIT, true);
    }
  }
  if (typed && inputText() === typed) attach.write(CLEAR_INPUT);
  await sleep(100);
}

async function hangUp() {
  if (exited) return;
  try { attach.kill("SIGHUP"); } catch { /* It has ended. */ }
  const killer = setTimeout(() => { try { attach.kill("SIGKILL"); } catch { /* It has ended. */ } }, HANGUP_LIMIT);
  await attachEnded;
  clearTimeout(killer);
}

let finishing = false;
async function abandon() {
  if (finishing) return;
  abandoned = true;
  finishing = true;
  await tidy();
  await hangUp();
  process.exit(1);
}
process.stdin.on("end", () => { void abandon(); });
process.stdin.resume();
process.on("SIGTERM", () => { void abandon(); });

let result: object;
try {
  await change();
  result = { ok: true };
} catch (error) {
  // An attach client that refused says why in one line on an otherwise blank screen. Any other ending answers only a
  // fixed phrase: once Claude Code has drawn its screen, or anything more than one line (as conversation drawn before
  // its input box), the screen may hold conversation text, which never leaves the host. Output still being parsed is
  // finished first, and the screen to quote is itself checked.
  await parsed();
  drawn ||= claudeScreen();
  const shown = lines().filter((line) => line.trim());
  const said = exited && !drawn && shown.length === 1 ? shown[0].trim().slice(0, 300) : undefined;
  result = { error: said ? `Claude Code could not attach to this session: ${said}` : exited ? CLOSED : (error as Error).message };
}
if (!finishing) {
  finishing = true;
  await tidy();
  answer(result);
  await hangUp();
  process.exit(0);
}

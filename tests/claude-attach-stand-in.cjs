// The stand-in `claude attach <short>`, loaded by the stand-in `claude` command in claude-stand-in.ts. It draws Claude Code
// 2.1.340's screen as the model and effort picker needs it, inside the PTY it is given: rules around a `❯ ` input box
// with a dim suggestion while empty, bracketed paste into the input, and /model and /effort opening their pickers.
// Arrows move the selection, `s` applies it for the session only and prints Claude Code's confirmation, Esc closes
// a picker ("Kept model as" for /model), Enter inside a picker saves a default and Ctrl-U clears the input.
// When it ends, on a hang-up, it records {cwd, args, applied?, savedDefault?, open?, input?, stray?} in the calls file:
// `open` is a picker or notice still shown, `input` the text left in the input and `stray` the keys that reached a
// screen with no place for them. It never changes the list. Files beside
// the list change it: `.attach-draft` (a draft in the input), `.attach-prompt` (a question instead of the input),
// `.attach-late` (draws after 1.5 s), `.attach-no-session-only` (pickers without `s`), `.attach-silent` (`s` does
// nothing), `.attach-notice` (a model switch asks "Switch model?" first), `.attach-deaf` (Enter leaves a command in
// the input), `.attach-slow-picker` (a picker opens 5.6 s after its Enter, after the host stopped waiting) and
// `.attach-enter-session-only` (effort starts at max, and while max is selected the effort picker's Enter uses it for
// the session only and its `s` does nothing, as 2.1.340's footer said under Haiku; at other levels `s` and Enter to
// save, as usual), `.attach-ends` (the client ends 100 ms after drawing the conversation), `.attach-partial` (the
// client draws the conversation without its input box, then ends), `.attach-split` (each frame in two parts 100 ms
// apart: cleared with the conversation, then from the bar or the input's top rule down), `.attach-split-footer` (each
// picker frame in two parts 1 s apart, the second its footer), `.attach-redraw` (an open picker draws itself again
// 50 ms after each key, in two parts 500 ms apart, as a real picker redraws continually), `.attach-first-esc` (a
// picker's first Esc only draws it again), `.attach-said-notice` (the conversation reads like the switch notice),
// `.attach-notice-no-bar` (the switch notice drawn without the bar above its title), `.attach-stale-footer` (after an
// effort key the selection moves at once and the footer of the level it left stays 450 ms) and `.attach-stuck-footer`
// (that footer stays for good), `.attach-said-title` (the conversation holds the switch notice's title alone) and
// `.attach-question-on-enter` (Enter on /model or /effort shows a question instead of a picker; an Esc there is stray),
// `.attach-notice-cut` (the switch notice drawn with nothing below its Yes row), `.attach-brief-stale-footer` (as
// `.attach-stale-footer`, for 250 ms), `.attach-opens-at-high` (with `.attach-enter-session-only`, effort starts at
// high) and `.attach-wander` (100 ms after the first effort key, the selection moves one
// level down by itself, as another attach client could move it).
module.exports = function attach(list, calls, short) {
  const fs = require("node:fs");
  const flag = (name) => fs.existsSync(list + name);
  const agents = JSON.parse(fs.readFileSync(list, "utf8"));
  if (!agents.some((agent) => agent.id === short && agent.kind === "background")) {
    process.stdout.write(`No session matching '${short}'. Run 'claude agents' to list running sessions.\r\n`);
    process.exit(1);
  }
  let applied, savedDefault = false, recorded = false, escaped = false;
  // Keys that reached a screen with no place for them: Enter on an empty input, Esc with nothing open, `s` in a picker
  // that offers no session-only `s`, an arrow outside a picker.
  const stray = [];
  const end = () => {
    // The worker, not the attach client, opens a picker: one still to draw counts as open.
    const open = notice ? "notice" : picker ?? pending;
    if (!recorded) fs.appendFileSync(calls, JSON.stringify({ cwd: process.cwd(), args: ["attach", short],
      ...(applied ? { applied } : {}), ...(savedDefault ? { savedDefault } : {}), ...(open ? { open } : {}),
      ...(input ? { input } : {}), ...(stray.length ? { stray } : {}) }) + "\n");
    recorded = true;
    process.exit(0);
  };
  process.on("SIGHUP", end);
  process.on("SIGTERM", end);

  // Each model as its picker row, Claude Code's name for it in confirmations, and the alias it applies.
  const MODELS = [["Default (recommended)  Opus 5.5", "Opus 5.5 (default)", "default"], ["Opus 5.5", "Opus 5.5", "opus"],
    ["Fable 5.2", "Fable 5.2", "fable"], ["Sonnet 5.5", "Sonnet 5.5", "sonnet"], ["Haiku 5.5", "Haiku 5.5", "haiku"]];
  const LEVELS = ["low", "medium", "high", "xhigh", "max"];
  const LABELS = "         low     medium     high     xhigh      max      Tab to toggle";
  const enterOnly = (level = selection) => picker === "effort" && flag(".attach-enter-session-only") && LEVELS[level] === "max";
  // The selection whose footer is shown while `.attach-stale-footer` or `.attach-stuck-footer` keeps an old one.
  let footerOf = null, freshening, wandered = false;
  const footer = (keys) => enterOnly(footerOf ?? selection) ? `  ${keys} · Enter to use this session only · Esc to cancel`
    : `  ${keys} · ${flag(".attach-no-session-only") ? "" : "s to use this session only · "}Enter to save · Esc to cancel`;
  let model = 1, effort = flag(".attach-enter-session-only") && !flag(".attach-opens-at-high") ? 4 : 2, input = flag(".attach-draft") ? "a draft" : "", picker = null, selection = 0, notice = false;
  let pending = null, question = false;
  // Conversation text above the input that reads like the pickers' titles and a footer, and with `.attach-said-notice`
  // like the switch notice.
  const said = ["  Effort", "  Select model", "  ↑/↓ to navigate · s to use this session only · Esc to cancel",
    ...flag(".attach-said-notice") ? ["  Switch model?", "  ❯ 1. Yes, switch to Haiku 5.5", "    2. No, keep Opus 5.5"] : [],
    ...flag(".attach-said-title") ? ["  Switch model?"] : [], ""];
  let finishing, redrawing;

  /** Draws the screen, in two parts when a flag says so; `redraw`: the picker's own redraw (`.attach-redraw`). */
  function draw(redraw = false) {
    let below, cursor;
    if (flag(".attach-prompt") || question) {
      below = ["Do you want to proceed?", "❯ 1. Yes", "  2. No"];
      cursor = 1;
    } else if (notice) {
      below = [...flag(".attach-notice-no-bar") ? [] : ["▔".repeat(80)], "  Switch model?", "  Switching models clears this conversation's cache.", "",
        `  ❯ 1. Yes, switch to ${MODELS[selection][1]}`, ...flag(".attach-notice-cut") ? [] : [`    2. No, keep ${MODELS[model][1]}`]];
      cursor = below.findIndex((row) => row.includes("❯ 1. Yes"));
    } else if (picker === "model") {
      below = ["▔".repeat(80), "  Select model", "  Your pick is the default for new sessions. For other models, use --model.", "",
        ...MODELS.map(([row], index) => `${index === selection ? "  ❯ " : "    "}${index + 1}.  ${row}${index === model ? " ✔" : ""}`),
        "    ▸   More models", "", "  ◉ High effort ←/→ to adjust", "", footer("↑/↓ to navigate")];
      cursor = 1;
    } else if (picker === "effort") {
      const centre = (level) => LABELS.indexOf(` ${level} `) + 1 + Math.floor(level.length / 2);
      const track = [..." ".repeat(9) + "─".repeat(43)];
      track[centre(LEVELS[selection])] = "▲";
      below = ["▔".repeat(80), "  Effort", "", "         Faster                             Smarter", track.join("") + "      Ultracode  off",
        LABELS, "", "", footer("←/→ to adjust")];
      cursor = 1;
    } else {
      below = ["─".repeat(65) + " picker-probe ─", `❯ ${input || "\x1b[2mTry \"fix lint errors\"\x1b[22m"}`, "─".repeat(80),
        "  ⏵⏵ auto mode on (shift+tab to cycle)"];
      cursor = 1;
    }
    const above = said.slice(-(24 - below.length));
    const rows = [...above, ...Array(24 - below.length - above.length).fill(""), ...below];
    const at = 24 - below.length + cursor;
    // The second part starts at the bar or the input's top rule, or at a picker's footer for `.attach-split-footer`.
    const footerLast = flag(".attach-split-footer") && picker && !notice;
    const split = footerLast ? 23 : 24 - below.length;
    const gap = redraw ? 500 : footerLast ? 1000 : flag(".attach-split") ? 100 : 0;
    const first = `\x1b[2J\x1b[H${rows.slice(0, split).join("\r\n")}\r\n`;
    const rest = `${rows.slice(split).join("\r\n")}\x1b[${at + 1};${picker || notice ? 3 : 3 + input.length}H`;
    clearTimeout(finishing);
    clearTimeout(redrawing);
    if (gap) {
      process.stdout.write(first);
      finishing = setTimeout(() => process.stdout.write(rest), gap);
    } else process.stdout.write(first + rest);
  }

  function apply() {
    if (picker === "model") {
      model = selection;
      applied = { model: MODELS[model][2] };
      said.push("❯ /model", `  ⎿  Set model to ${MODELS[model][1]} for this session only`, "");
    } else {
      effort = selection;
      applied = { effort: LEVELS[effort] };
      said.push("❯ /effort", `  ⎿  Set effort level to ${LEVELS[effort]} (this session only): Deeper reasoning`, "");
    }
    picker = null;
    notice = false;
  }

  function key(sequence) {
    if (flag(".attach-prompt")) return;
    if (question) {
      if (sequence === "\x1b") stray.push("Esc");
      return;
    }
    if (sequence === "\x1b") {
      if (!picker && !notice) stray.push("Esc");
      if (picker && !notice && flag(".attach-first-esc") && !escaped) { escaped = true; return; }
      if (picker === "model") said.push("❯ /model", `  ⎿  Kept model as ${MODELS[model][1]}`, "");
      picker = null;
      notice = false;
    } else if (sequence === "\r") {
      if (notice) apply();
      else if (picker) { if (!enterOnly()) savedDefault = true; apply(); }
      else if ((input === "/model" || input === "/effort") && flag(".attach-question-on-enter")) {
        input = "";
        question = true;
      } else if ((input === "/model" || input === "/effort") && !flag(".attach-deaf")) {
        const opening = input.slice(1);
        input = "";
        const open = () => { pending = null; footerOf = null; picker = opening; selection = picker === "model" ? model : effort; draw(); };
        pending = opening;
        if (flag(".attach-slow-picker")) setTimeout(open, 5600);
        else open();
      } else if (!input) stray.push("Enter");
    } else if (sequence === "\x15") input = "";
    else if (picker === "model" && (sequence === "\x1b[A" || sequence === "\x1b[B"))
      selection = Math.min(MODELS.length - 1, Math.max(0, selection + (sequence === "\x1b[B" ? 1 : -1)));
    else if (picker === "effort" && (sequence === "\x1b[C" || sequence === "\x1b[D")) {
      // A footer redrawn in place late: the old one stays 450 ms after the selection moves, or for good.
      if (flag(".attach-stale-footer") || flag(".attach-brief-stale-footer") || flag(".attach-stuck-footer")) {
        footerOf ??= selection;
        clearTimeout(freshening);
        const stays = flag(".attach-stale-footer") ? 450 : flag(".attach-brief-stale-footer") ? 250 : 0;
        if (stays) freshening = setTimeout(() => { footerOf = null; if (picker) draw(); }, stays);
      }
      // Another client moves the selection one level down, once, 100 ms after this host's key.
      if (flag(".attach-wander") && !wandered) {
        wandered = true;
        setTimeout(() => { if (picker === "effort" && selection > 0) { selection--; draw(); } }, 100);
      }
      selection = Math.min(LEVELS.length - 1, Math.max(0, selection + (sequence === "\x1b[C" ? 1 : -1)));
    }
    else if (sequence === "s" && picker && !enterOnly() && !flag(".attach-no-session-only") && !flag(".attach-silent")) {
      if (picker === "model" && flag(".attach-notice") && selection !== model) notice = true;
      else apply();
    } else if (sequence === "s" && picker && !notice && !flag(".attach-silent")) stray.push("s");
    else if (/^\x1b\[[A-D]$/.test(sequence) && !picker) stray.push("arrow");
    else if (!picker && !notice && !sequence.startsWith("\x1b")) input += sequence;
  }

  process.stdin.setRawMode(true);
  process.stdin.setEncoding("utf8");
  process.stdin.on("end", end);
  let started = false;
  process.stdin.on("data", (data) => {
    for (let at = 0; at < data.length;) {
      if (data.startsWith("\x1b[200~", at)) {
        const close = data.indexOf("\x1b[201~", at);
        if (!picker && !notice) input += data.slice(at + 6, close);
        at = close + 6;
      } else if (/^\x1b\[[A-D]/.test(data.slice(at))) { key(data.slice(at, at + 3)); at += 3; }
      else { key(data[at]); at += 1; }
    }
    if (!started) return;
    draw();
    if (picker && flag(".attach-redraw")) redrawing = setTimeout(() => draw(true), 50);
  });
  setTimeout(() => {
    started = true;
    if (flag(".attach-partial")) {
      process.stdout.write(`\x1b[2J\x1b[H${["A private line of the conversation", ...said].join("\r\n")}`);
      setTimeout(end, 100);
      return;
    }
    draw();
    if (flag(".attach-ends")) setTimeout(end, 100);
  }, flag(".attach-late") ? 1500 : 0);
};

// The stand-in `claude attach <short>`, loaded by the stand-in `claude` command in fixture.ts. It draws Claude Code
// 2.1.340's screen as the model and effort picker needs it, inside the PTY it is given: rules around a `❯ ` input box
// with a dim suggestion while empty, bracketed paste into the input, and /model and /effort opening their pickers.
// Arrows move the selection, `s` applies it for the session only and prints Claude Code's confirmation, Esc closes
// a picker ("Kept model as" for /model), Enter inside a picker saves a default and Ctrl-U clears the input.
// When it ends, on a hang-up, it records {cwd, args, applied?, savedDefault?, open?, input?} in the calls file: `open`
// is a picker or notice still shown and `input` the text left in the input. It never changes the list. Files beside
// the list change it: `.attach-draft` (a draft in the input), `.attach-prompt` (a question instead of the input),
// `.attach-late` (draws after 1.5 s), `.attach-no-session-only` (pickers without `s`), `.attach-silent` (`s` does
// nothing), `.attach-notice` (a model switch asks "Switch model?" first), `.attach-deaf` (Enter leaves a command in
// the input), `.attach-slow-picker` (a picker opens 5.6 s after its Enter, after the host stopped waiting) and
// `.attach-enter-session-only` (effort starts at max, and while max is selected the effort picker's Enter uses it for
// the session only and its `s` does nothing, as 2.1.340's footer said under Haiku; at other levels `s` and Enter to
// save, as usual), `.attach-ends` (the client ends 100 ms after drawing the conversation) and `.attach-partial` (the
// client draws the conversation without its input box, then ends).
module.exports = function attach(list, calls, short) {
  const fs = require("node:fs");
  const flag = (name) => fs.existsSync(list + name);
  const agents = JSON.parse(fs.readFileSync(list, "utf8"));
  if (!agents.some((agent) => agent.id === short && agent.kind === "background")) {
    process.stdout.write(`No session matching '${short}'. Run 'claude agents' to list running sessions.\r\n`);
    process.exit(1);
  }
  let applied, savedDefault = false, recorded = false;
  const end = () => {
    // The worker, not the attach client, opens a picker: one still to draw counts as open.
    const open = notice ? "notice" : picker ?? pending;
    if (!recorded) fs.appendFileSync(calls, JSON.stringify({ cwd: process.cwd(), args: ["attach", short],
      ...(applied ? { applied } : {}), ...(savedDefault ? { savedDefault } : {}), ...(open ? { open } : {}),
      ...(input ? { input } : {}) }) + "\n");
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
  const enterOnly = () => picker === "effort" && flag(".attach-enter-session-only") && LEVELS[selection] === "max";
  const footer = (keys) => enterOnly() ? `  ${keys} · Enter to use this session only · Esc to cancel`
    : `  ${keys} · ${flag(".attach-no-session-only") ? "" : "s to use this session only · "}Enter to save · Esc to cancel`;
  let model = 1, effort = flag(".attach-enter-session-only") ? 4 : 2, input = flag(".attach-draft") ? "a draft" : "", picker = null, selection = 0, notice = false;
  let pending = null;
  // Conversation text above the input that reads like the pickers' titles.
  const said = ["  Effort", "  Select model", ""];

  function draw() {
    let below, cursor;
    if (flag(".attach-prompt")) {
      below = ["Do you want to proceed?", "❯ 1. Yes", "  2. No"];
      cursor = 1;
    } else if (notice) {
      below = ["▔".repeat(80), "  Switch model?", "  Switching models clears this conversation's cache.", "",
        `  ❯ 1. Yes, switch to ${MODELS[selection][1]}`, `    2. No, keep ${MODELS[model][1]}`];
      cursor = 4;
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
    process.stdout.write(`\x1b[2J\x1b[H${rows.join("\r\n")}\x1b[${at + 1};${picker || notice ? 3 : 3 + input.length}H`);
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
    if (sequence === "\x1b") {
      if (picker === "model") said.push("❯ /model", `  ⎿  Kept model as ${MODELS[model][1]}`, "");
      picker = null;
      notice = false;
    } else if (sequence === "\r") {
      if (notice) apply();
      else if (picker) { if (!enterOnly()) savedDefault = true; apply(); }
      else if ((input === "/model" || input === "/effort") && !flag(".attach-deaf")) {
        const opening = input.slice(1);
        input = "";
        const open = () => { pending = null; picker = opening; selection = picker === "model" ? model : effort; draw(); };
        pending = opening;
        if (flag(".attach-slow-picker")) setTimeout(open, 5600);
        else open();
      }
    } else if (sequence === "\x15") input = "";
    else if (picker === "model" && (sequence === "\x1b[A" || sequence === "\x1b[B"))
      selection = Math.min(MODELS.length - 1, Math.max(0, selection + (sequence === "\x1b[B" ? 1 : -1)));
    else if (picker === "effort" && (sequence === "\x1b[C" || sequence === "\x1b[D"))
      selection = Math.min(LEVELS.length - 1, Math.max(0, selection + (sequence === "\x1b[C" ? 1 : -1)));
    else if (sequence === "s" && picker && !enterOnly() && !flag(".attach-no-session-only") && !flag(".attach-silent")) {
      if (picker === "model" && flag(".attach-notice") && selection !== model) notice = true;
      else apply();
    } else if (!picker && !notice && !sequence.startsWith("\x1b")) input += sequence;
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
    if (started) draw();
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

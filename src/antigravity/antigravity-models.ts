// agy's model list, from its one-shot command `agy --output-format=json models`, and its account usage, from
// `agy --output-format json -p /usage`. Both are run by one runner (`runAgy`) with execFile and an argument list, never a
// shell, in the home folder, with the environment `agy acp` gets: the service's own with `~/.local/bin` on PATH
// (`agentEnvironment`), without this app's own settings, its launcher's markers and npm's PATH entries
// (`userEnvironment`); nothing is set or removed for agy's sign-in. Its standard input is closed at once. It is killed
// after 15 seconds, or once its standard output or error passes 1 MiB (execFile's `maxBuffer`, per stream). Only its
// standard output is read; agy's output is untrusted: ids are checked, and labels and group names bounded.
//
// It never blocks a page or the + form's choices: a page asks `kept()`, which answers at once, and any failure leaves
// no model to choose rather than an error. At most one read runs at a time, a kept list is read again only after ten
// minutes, and a failed read is not retried for a minute, however often a page or the + form asks. The server also
// starts one read of each command at start (`warm`), inside the same bounds.
//
// The last good list and usage reading are saved in the data folder (`AntigravityKept`, antigravity-kept.json) with
// when each was read, and read back as untrusted as agy's output. The saved list is an ordinary kept list with its true
// age: a new read runs when it is over ten minutes old, and no list over a day old is served. How the saved usage
// reading stands in, and how often usage is read, is said once, at `accountUsage` in usage.ts.
//
// `-p /usage` is agy's prompt mode. A usage run that answers with a conversation id or a turn count above zero would be
// spending the user's quota, so it is a failed read, logged as such, and usage is not run again until the server
// restarts.
//
// Each read logs one line with identifiers only: how many models or usage groups it read, or why it failed; never agy's
// output, ids, labels or group names.
//
// This app supports agy 1.5.10 and later only, so there is no fallback to the text table older agy prints: a table is
// a failed read, and no model choice is offered.
//
// Observed with the real agy 1.5.29 on 2026-12-12, outside this app (tests/agy-stand-in.ts keeps both outputs):
// - `agy --output-format json -p /usage`, run in an empty folder, took 5 s and printed one JSON line, `{conversation_id: "",
//   status: "SUCCESS", response, num_turns: 0, usage: {all token counts 0}, command: {name: "usage", data: {description,
//   groups: [{name, description, buckets: [{id, name, description?, window: "weekly" | "5h", remaining_fraction (0..1),
//   reset_time? (ISO)}]}]}}}`, with two groups, "Gemini Models" and "Claude and GPT models"; the folder stayed empty. So it
//   starts no conversation and runs no model turn.
// - `agy --output-format=json models` printed one JSON line, `{conversation_id: "", status: "SUCCESS", response,
//   num_turns: 0, usage: {all token counts 0}, command: {name: "models", data: {models: [{id, label}]}}}`, with 20
//   entries in a mixed order: `gemini-4-neon-{high,xhigh,medium,low}`, `gemini-4-carbon-{medium,high,low}`,
//   `gemini-4-hydrogen-{high,xhigh,medium,low}`, `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator` and
//   `gemini-pro-orchestrator-argon` (labelled "Orchestrator (Neon)", "(Carbon)" and "(Argon)": variants, not efforts),
//   and `claude-{opus,sonnet}-5-5-{low,medium,high}`, each effort entry labelled with its effort, as "Gemini 4 Neon
//   (XHigh)".
//
// Assumed (no probe of the real agy ran for the rest of this module):
// - The id's suffix names the effort (`catalogOf`): agy's list does not say which entries are one model, and its labels
//   agree with every suffix observed. A later agy that names an effort another way shows it as a model of its own.
// - The list command creates no conversation: its `conversation_id` is empty, as `/usage`'s is, but no folder was
//   watched. Confirmed when agy's list shows no new conversation after + lists the models.
// - It signs in under the service with `agy acp`'s environment. hapi sets `GEMINI_FORCE_FILE_STORAGE` for this command
//   and this app does not; `agy acp` signed in without it on 2026-12-12. Confirmed when the user opens + for Antigravity
//   on the deployed screen and sees agy's models.
// - agy 1.5.10 to 1.5.28 print the same envelope for `--output-format=json` (hapi's code,
//   cli/src/modules/common/agyModels.ts, and its test); only 1.5.29 was seen.
// - `/usage` signs in under the service with `agy acp`'s environment, as the model list does. Confirmed when Weekly
//   usage shows Antigravity's groups on the deployed screen.
import { execFile, type ExecFileException } from "node:child_process";
import { homedir } from "node:os";
import { agentEnvironment, userEnvironment } from "../config.ts";
import { oneLine } from "../agent-shared.ts";
import type { AntigravityKept } from "../store.ts";
import type { GroupedUsage, UsageGroup, UsageWindow } from "../usage.ts";

/** An entry agy lists: its own id, which `session/set_model` takes, and its own label, which may include the effort
    ("Gemini 4 Neon (XHigh)"). The label is untrusted text, bounded. `catalogOf` splits entries into models and efforts. */
export interface AgyModel { id: string; label: string }

/**
 * agy's model list, from `agy --output-format=json models`, and its account usage: short-lived commands run with
 * execFile and an argument list in the home folder, with the environment `agy acp` gets (`runAgy`). The model list is
 * never asked anything else and touches no conversation. One read runs at a time. A list read within ten minutes is
 * answered at once; an older one, up to a day old (the one saved before a restart included), is answered at once while
 * one new read runs. After a failed read, no new read starts for a minute. The server also reads at start (`warm`).
 */
export interface AntigravityModels {
  /** The list in agy's order. Waits for a read when none is kept (at most 15 s). Rejects with a fixed phrase when agy
      listed none: it could not start, timed out, exited with an error, or printed no models envelope. */
  list(): Promise<AgyModel[]>;
  /** The kept list at once, [] before the first good read, starting a read when `list` would. For a page, which never
      waits for agy. */
  kept(): AgyModel[];
  /** agy's account usage, read at once each time it is asked (`antigravityUsage`), and saved when good; the caller
      bounds how often. Null, without a run, once a run answered as a conversation. */
  usage(): Promise<GroupedUsage | null>;
  /** The usage reading saved from before a restart, with when it was read, if within a day. */
  savedUsage(): { at: number; value: GroupedUsage } | undefined;
}

/** agy's efforts, in the order the Effort menus show them. An entry id that ends in `-<effort>` is a model with that
    effort. */
const AGY_EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/** A model as the Model menus show it: its id, its label without the effort, its efforts in menu order (none when
    agy's entry is the model itself), and, when it has efforts, `effort`: the one a + with this model alone takes, the
    first agy listed for it (`change`), which the + form preselects. Otherwise the same shape as a Codex model. */
export interface AgyModelChoice { id: string; label: string; efforts: string[]; effort?: string }

/** agy's list split into models and their efforts. Every id it answers for `session/set_model` is one of agy's own. */
export interface AgyCatalog {
  models: AgyModelChoice[];
  /** The entry id for a model and an effort it has, or for a model without efforts; undefined otherwise. */
  entry(model: string, effort?: string): string | undefined;
  /** The entry id for a model on a change: with `effort` when the model has it, else with the first effort agy listed
      for it (agy's order, not the menu's); undefined for a model agy does not list. */
  change(model: string, effort?: string): string | undefined;
  /** The model and effort of an entry id agy lists; undefined for any other id. */
  parts(id: string): { model: string; effort?: string } | undefined;
  /** The one rule for which entry a model or effort the screen chose means, for + and for settings: `recorded` is the
      entry the conversation's next prompt runs with, none for a new one. A model must be one agy lists. A model with an
      effort is that entry; a model alone keeps the recorded entry's effort when the model has it, else takes the first
      effort agy lists for it. An effort alone is that effort of the recorded entry's model, which agy must still list.
      Otherwise the refusal the screen shows. */
  choose(choice: { model?: string; effort?: string }, recorded?: string): { entry: string } | { refused: string };
}

/**
 * agy's entries as models and efforts. An id ending in `-low`, `-medium`, `-high`, `-xhigh` or `-max` is the model
 * without that suffix with that effort, unless that model id is itself one of agy's entries: then each stays a whole
 * model. Any other id is a model with no efforts. A model's label is the first of its entries' labels (in agy's order)
 * whose trailing " (Effort)" names the entry's effort, without it; else the first entry's label as it is. Models keep
 * the order agy first lists them in.
 */
export function catalogOf(listed: AgyModel[]): AgyCatalog {
  const ids = new Set(listed.map((entry) => entry.id));
  const models = new Map<string, { label?: string; first: string; efforts: Map<string, string> }>();
  const partsOf = new Map<string, { model: string; effort?: string }>();
  for (const { id, label } of listed) {
    const split = /^(.+)-(low|medium|high|xhigh|max)$/.exec(id);
    if (!split || ids.has(split[1])) {
      models.set(id, { label, first: label, efforts: new Map() });
      partsOf.set(id, { model: id });
      continue;
    }
    const [, model, effort] = split;
    const known = models.get(model) ?? models.set(model, { first: label, efforts: new Map() }).get(model)!;
    known.efforts.set(effort, id);
    const named = /^(.*\S)\s*\(([^()]*)\)$/.exec(label);
    if (named && named[2].toLowerCase() === effort) known.label ??= named[1];
    partsOf.set(id, { model, effort });
  }
  const entry: AgyCatalog["entry"] = (model, effort) => {
    const known = models.get(model);
    if (!known) return;
    if (!known.efforts.size) return effort === undefined ? model : undefined;
    return effort === undefined ? undefined : known.efforts.get(effort);
  };
  const change: AgyCatalog["change"] = (model, effort) => {
    const known = models.get(model);
    if (!known) return;
    if (!known.efforts.size) return model;
    return (effort !== undefined ? known.efforts.get(effort) : undefined) ?? known.efforts.values().next().value;
  };
  return {
    models: [...models].map(([id, { label, first, efforts }]) => ({ id, label: label ?? first,
      efforts: AGY_EFFORTS.filter((effort) => efforts.has(effort)), ...(efforts.size ? { effort: efforts.keys().next().value } : {}) })),
    entry, change,
    parts: (id) => partsOf.get(id),
    choose({ model, effort }, recorded) {
      const current = recorded === undefined ? undefined : partsOf.get(recorded);
      let chosen: string | undefined;
      if (model !== undefined) {
        if (!models.has(model)) return { refused: "Not one of Antigravity's models." };
        chosen = effort === undefined ? change(model, current?.effort) : entry(model, effort);
      } else {
        if (recorded === undefined) return { refused: "Choose an Antigravity model first: agy keeps the effort of its own model." };
        if (!current) return { refused: "Antigravity no longer lists this conversation's model. Choose a model first." };
        chosen = entry(current.model, effort);
      }
      return chosen === undefined ? { refused: "Not one of this Antigravity model's efforts." } : { entry: chosen };
    },
  };
}

/** How long, in ms, the command may run, a good read is kept before it is read again, and a failed read holds off the
    next. The defaults are the product's; the tests pass shorter ones. */
export interface ModelWaits { timeout: number; fresh: number; retry: number }
const WAITS: ModelWaits = { timeout: 15_000, fresh: 10 * 60_000, retry: 60_000 };
// How long a list or usage reading may stand in for a new one, also from the saved copy after a restart.
const STALE = 24 * 60 * 60_000;
const MAX_MODELS = 200; // entries kept of one list, read or saved
const MODELS_ARGS = ["--output-format=json", "models"];
const MAX_OUTPUT = 1024 * 1024; // bytes, per stream
const ID = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,127}$/;
const LABEL_LENGTH = 200;
const NOT_LISTED = "Antigravity's models could not be listed.";

/** `kept` saves each good list and usage reading, and gives back those saved before a restart (none in a test that
    passes none). */
export function createAntigravityModels({ command, waits = WAITS, kept }: { command: string; waits?: ModelWaits; kept?: AntigravityKept }): AntigravityModels {
  let models: AgyModel[] | undefined; // the last good read's list
  // When the kept list was read, by the monotonic clock (for the ten minutes and the minute's pause) and by the wall
  // clock (for the day, which the monotonic clock does not count while the computer sleeps).
  let readAt = -Infinity, failedAt = -Infinity, readOn = -Infinity;
  let reading: Promise<AgyModel[] | undefined> | undefined;
  // A list saved within a day stands in, as old as it is, until the first good read replaces it. One that does not is
  // dropped from the file at its next save.
  const saved = kept?.get("models"), savedAge = saved ? Date.now() - saved.at : NaN;
  const savedList = saved && savedAge >= 0 && savedAge < STALE && Array.isArray(saved.value) ? entriesOf(saved.value) : [];
  if (savedList.length) { models = savedList; readAt = performance.now() - savedAge; readOn = saved!.at; }
  else if (saved) kept!.drop("models");
  // Set once a usage run answered as a conversation: usage is not run again until the server restarts.
  let spent = false;
  // The kept list while it is within a day old.
  const current = () => models && performance.now() - readAt < STALE && Date.now() - readOn < STALE ? models : undefined;

  /** Starts a read when none runs, the kept list is missing or older than `fresh`, and no read failed within `retry`. */
  function due() {
    const now = performance.now();
    if (reading || now - readAt < waits.fresh || now - failedAt < waits.retry) return;
    reading = read().then((read) => {
      if (read) { models = read; readAt = performance.now(); readOn = Date.now(); kept?.set("models", read); }
      else failedAt = performance.now();
      reading = undefined;
      return read;
    });
  }

  return {
    async list() {
      due();
      const listed = current() ?? await reading ?? current();
      if (!listed) throw new Error(NOT_LISTED);
      return listed;
    },
    kept() {
      due();
      return current() ?? [];
    },
    async usage() {
      if (spent) return null;
      const read = await antigravityUsage(command, waits.timeout);
      if (read === SPENT) { spent = true; return null; }
      if (read) kept?.set("usage", read.saved);
      return read?.reading ?? null;
    },
    savedUsage() {
      const saved = kept?.get("usage"), age = saved ? Date.now() - saved.at : NaN;
      const read = saved && age >= 0 && age < STALE && Array.isArray(saved.value) ? usageOf(saved.value) : undefined;
      if (saved && !read) kept!.drop("usage");
      return read && { at: saved!.at, value: read.reading };
    },
  };

  /** One run of the command: agy's list, or undefined for any failure. */
  async function read() {
    const ran = await runAgy(command, MODELS_ARGS, waits.timeout);
    const listed = "stdout" in ran ? parse(ran.stdout) : undefined;
    // Identifiers only: the count, or the cause, for the round trip's record.
    logged("antigravity-models", listed ? { models: listed.length } : { failed: "failed" in ran ? ran.failed : "no envelope" });
    return listed;
  }
}

/** One line of the server's log with identifiers only, never agy's output. */
function logged(event: string, fields: object) {
  console.info(JSON.stringify({ event, at: new Date().toISOString(), ...fields }));
}

/**
 * The one runner of agy's one-shot commands: `args` with execFile, never a shell, in the home folder, with `agy acp`'s
 * environment, standard input closed at once, killed after `timeout` ms or once a stream passes 1 MiB. Answers its
 * standard output, or why it failed in fixed words (with what it printed, for the usage guard only); also when
 * execFile throws (an empty command).
 */
function runAgy(command: string, args: string[], timeout: number) {
  return new Promise<{ stdout: string } | { failed: string; output?: string }>((done) => {
    try {
      const child = execFile(command, args, { cwd: homedir(), env: userEnvironment(agentEnvironment()), timeout,
        killSignal: "SIGKILL", maxBuffer: MAX_OUTPUT, encoding: "utf8" },
        (error, stdout) => done(error ? { failed: cause(error), ...(stdout ? { output: stdout } : {}) } : { stdout }));
      child.stdin?.end();
    } catch { done({ failed: "spawn error" }); }
  });
}

/** Why a run failed, in fixed words: its exit code, a spawn error, the timeout, too much output, or the signal that
    ended it. */
function cause(error: ExecFileException) {
  if (typeof error.code === "number") return `exit code ${error.code}`;
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return "output too large";
  if (typeof error.code === "string") return "spawn error";
  return error.killed ? "timeout" : `signal ${error.signal}`;
}

/** The first standard output line that is agy's models envelope with at least one valid entry: its entries in agy's
    order, without bad or repeated ids, each label bounded (the id when it has none). */
function parse(stdout: string): AgyModel[] | undefined {
  for (const line of stdout.split("\n")) {
    let value: any;
    try { value = JSON.parse(line); } catch { continue; }
    const entries = value?.command?.name === "models" ? value.command.data?.models : undefined;
    const listed = Array.isArray(entries) ? entriesOf(entries) : [];
    if (listed.length) return listed;
  }
}

/** agy's entries, from its output or the saved copy: in its order, at most 200, without bad or repeated ids, each label
    bounded (the id when it has none). */
function entriesOf(entries: unknown[]): AgyModel[] {
  const seen = new Set<string>(), listed: AgyModel[] = [];
  for (const entry of entries as any[]) {
    const id = entry?.id;
    if (typeof id !== "string" || !ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    listed.push({ id, label: oneLine(typeof entry.label === "string" ? entry.label : "", LABEL_LENGTH) || id });
    if (listed.length === MAX_MODELS) break;
  }
  return listed;
}

const USAGE_ARGS = ["--output-format", "json", "-p", "/usage"];
const WINDOWS = ["weekly", "5h"] as const;
const GROUPS = 10, GROUP_NAME_LENGTH = 100;

/**
 * agy's account usage, from `agy --output-format json -p /usage`, run as the model list is (`runAgy`), at most as
 * often as the caller asks: usage.ts asks at most once a minute, a failed read included. Each group agy names (one
 * line, bounded) with its weekly and five-hour windows; null when agy could not say; `SPENT` when the run answered as
 * a conversation, also one that failed (`usage()` then stops asking). Logs one identifier-only line.
 */
async function antigravityUsage(command: string, timeout: number) {
  const ran = await runAgy(command, USAGE_ARGS, timeout);
  if (conversed("stdout" in ran ? ran.stdout : ran.output ?? "")) {
    logged("antigravity-usage", { failed: "answered as a conversation", stopped: "until restart" });
    return SPENT;
  }
  const usage = "stdout" in ran ? parseUsage(ran.stdout) : null;
  logged("antigravity-usage", usage ? { groups: usage.reading.groups.length } : { failed: "failed" in ran ? ran.failed : "no envelope" });
  return usage;
}
const SPENT = Symbol("spent");

/** Whether any JSON line of the output names a conversation (a non-empty `conversation_id`) or a turn (`num_turns`
    above zero): what agy prints for a prompt it ran, which `/usage` never is (observed: "" and 0). */
function conversed(stdout: string) {
  return stdout.split("\n").some((line) => {
    let value: any;
    try { value = JSON.parse(line); } catch { return false; }
    return typeof value?.conversation_id === "string" && value.conversation_id !== ""
      || typeof value?.num_turns === "number" && value.num_turns > 0;
  });
}

/** The first standard output line that is agy's usage envelope with at least one group that has a valid window
    (`usageOf`). */
function parseUsage(stdout: string) {
  for (const line of stdout.split("\n")) {
    let value: any;
    try { value = JSON.parse(line); } catch { continue; }
    const listed = value?.command?.name === "usage" ? value.command.data?.groups : undefined;
    const usage = Array.isArray(listed) ? usageOf(listed) : undefined;
    if (usage) return usage;
  }
  return null;
}

/** A group in agy's own form, as it is saved: its name and its windows' remaining fractions and reset times. */
interface SavedGroup { name: string; buckets: { window: UsageWindow["window"]; remaining_fraction: number; reset_time?: string }[] }

/** agy's usage groups, from its output or the saved copy, as the reading the screen shows and as the copy to save; none
    without a group that has a valid window. Of the first ten groups, one is kept by its bounded name, with a weekly or
    "5h" window with a remaining fraction from 0 to 1, the first of each, and its reset time when that parses as a date;
    anything else is left out. */
function usageOf(listed: unknown[]): { reading: GroupedUsage; saved: SavedGroup[] } | undefined {
  const groups: UsageGroup[] = [], saved: SavedGroup[] = [];
  for (const group of listed.slice(0, GROUPS) as any[]) {
    const name = oneLine(typeof group?.name === "string" ? group.name : "", GROUP_NAME_LENGTH);
    if (!name || !Array.isArray(group.buckets) || groups.some((kept) => kept.name === name)) continue;
    const windows: UsageWindow[] = [], buckets: SavedGroup["buckets"] = [];
    for (const bucket of group.buckets) {
      const window = WINDOWS.find((known) => known === bucket?.window), remaining = bucket?.remaining_fraction;
      if (!window || windows.some((kept) => kept.window === window)) continue;
      if (typeof remaining !== "number" || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const reset = typeof bucket.reset_time === "string" && bucket.reset_time.length <= 64 ? Date.parse(bucket.reset_time) : NaN;
      windows.push({ window, usedPercent: Math.round((1 - remaining) * 100), resetsAt: Number.isFinite(reset) ? reset : null });
      buckets.push({ window, remaining_fraction: remaining, ...(Number.isFinite(reset) ? { reset_time: new Date(reset).toISOString() } : {}) });
    }
    if (windows.length) { groups.push({ name, windows }); saved.push({ name, buckets }); }
  }
  return groups.length ? { reading: { groups }, saved } : undefined;
}

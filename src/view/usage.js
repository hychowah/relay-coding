// Account usage: the one reading of it, and how the foot of the sidebar and the graph's header show it.
import { recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';
import { AGENT_NAMES, AgentMark, BarIcon, api, html, useEffect, useLayoutEffect, usePressOutside, useRef, useState } from './ui.js';

// The accounts whose usage the server reads (src/usage.ts).
const ACCOUNTS = ['claude', 'codex', 'antigravity'];

/**
 * The accounts' weekly usage, read while something shows it (`shown`), or null before the first answer. Ask for it in one
 * place, so that two views never read twice. It keeps its last reading, across a deployment reload too, until a new one
 * arrives. A reading the server is updating is asked for again shortly.
 */
export function useUsage(shown) {
  const [usage, setUsage] = useReloadState('weekly-usage', () => null);
  useEffect(() => {
    if (!shown) return;
    let closed = false, loading = false, failed = false, timer;
    async function refresh() {
      if (document.hidden || loading) return;
      clearTimeout(timer);
      loading = true;
      const { ok, body, unanswered } = await api('/api/usage');
      loading = false;
      if (closed) return;
      if (ok) failed = false;
      else if (!failed) failed = recordActivity('usage.load', { phase: 'failed', code: unanswered ? 'network-error' : 'load-failed' });
      // A failed read keeps the last reading, except an account still being checked, which nothing will check until the
      // next ask: it and, with no reading yet, every account show Unavailable.
      setUsage((kept) => ok ? body : Object.fromEntries(Object.entries(kept ?? Object.fromEntries(ACCOUNTS
        .map((agent) => [agent, null]))).map(([agent, reading]) => [agent, reading?.pending ? null : reading])));
      timer = setTimeout(refresh, ok && body.updating ? 2_000 : 120_000);
    }
    refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => { closed = true; clearTimeout(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [shown]);
  return usage;
}

/** The sidebar's section. Closed, it shows each platform's weekly figure in one row; open, the full list. */
export function WeeklyUsage({ usage }) {
  const [open, setOpen] = useState(false);
  return html`<section class="usage">
    <button type="button" aria-expanded=${open} onClick=${() => {
      const next = !open;
      setOpen(next);
      recordActivity('usage.toggle', { phase: 'succeeded', target: next ? 'open' : 'closed' });
    }}>
      <${BarIcon} name="usage" />Weekly usage <span class="chevron" aria-hidden="true"></span></button>
    ${!open && usage && html`<ul class="usage-summary usage-in" aria-label="Weekly usage by platform">${Object.keys(usage)
      .filter((agent) => agent !== 'updating').map((agent) => html`<${UsageSummary} key=${agent} agent=${agent} reading=${usage[agent]} />`)}</ul>`}
    ${!open && !usage && html`<p role="status">Checking limits…</p>`}
    ${open && (!usage ? html`<p role="status">Checking limits…</p>` : html`<ul class="usage-platforms usage-in" aria-label="Weekly usage by platform">${Object.keys(usage)
      .filter((agent) => agent !== 'updating').map((agent) => {
        const name = AGENT_NAMES[agent] ?? agent, reading = usage[agent];
        const read = readTime(reading), readAt = read && html`<small class="read-at">${read}</small>`;
        // An account whose limits come in groups of models (Antigravity's): its groups under its name.
        if (reading?.groups) return html`<li class="usage-row usage-groups" key=${agent}><${AgentMark} agent=${agent} /><strong>${name}</strong>
          ${readAt}
          <div class="usage-group-list">${reading.groups.map((group) => html`<${Meter} key=${group.name} ...${meterOf(group)} />`)}</div></li>`;
        // An account whose first read is still running (Antigravity's, which no reading waits for).
        return html`<li class="usage-row" key=${agent}><${AgentMark} agent=${agent} />
          <${Meter} name=${name} week=${reading?.pending ? undefined : reading} checking=${!!reading?.pending} heading />${readAt}</li>`;
      })}</ul>`)}
  </section>`;
}

/** An account's weekly window, or nothing while there is none. Where limits come in groups it is the most used group's, with the `group`'s name. */
function weekOf(reading) {
  if (!reading?.groups) return reading?.pending ? undefined : reading;
  const weeks = reading.groups.flatMap((entry) => entry.windows.filter((window) => window.window === 'weekly').map((window) => ({ ...window, group: entry.name })));
  return weeks.reduce((most, window) => !most || window.usedPercent > most.usedPercent ? window : most, null);
}

// One platform's weekly figure in the closed panel: its mark, the percentage left and a bar, with the time to the
// reset and what the past 24 hours used as the tooltip. An account whose limits come in groups shows its most used group's
// weekly window.
function UsageSummary({ agent, reading }) {
  const name = AGENT_NAMES[agent] ?? agent;
  const week = weekOf(reading), group = week?.group ?? '';
  const figure = reading?.pending ? 'Checking…' : week ? left(week) + '%' : 'Unavailable';
  const label = [name, group].filter(Boolean).join(' ');
  const tip = [name, group, reading?.pending ? 'Checking…' : !week ? 'Unavailable' : week.resetsAt && `Resets ${resetsIn(week.resetsAt)}`,
    week && pastDay(week), readTime(reading)].filter(Boolean).join(' · ');
  return html`<li title=${tip}>
    <span class="figure" role="img" aria-label=${`${label} ${week ? figure + ' left' : figure}`}><${AgentMark} agent=${agent} />${week ? figure : '–'}</span>
    <${UsageBar} week=${week} />
  </li>`;
}

const when = (at) => new Date(at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
// When a reading over five minutes old was read, such as one kept while the server does not answer or saved before its
// restart; nothing for a newer one, which the two-minute re-ask replaces.
const readTime = (reading) => reading?.readAt && Date.now() - reading.readAt >= 5 * 60_000 ? `Read ${when(reading.readAt)}` : '';
// What a window has left, to one decimal at most.
const left = (window) => +Math.min(100, Math.max(0, 100 - window.usedPercent)).toFixed(1);
// The time until a reset, in its two largest units: "in 3d 22h", "in 4h 12m", "in 9m".
function resetsIn(at) {
  const minutes = Math.max(0, Math.round((at - Date.now()) / 60_000)), days = Math.floor(minutes / 1440), hours = Math.floor(minutes / 60) % 24;
  return minutes < 1 ? 'now' : days ? `in ${days}d ${hours}h` : minutes >= 60 ? `in ${hours}h ${minutes % 60}m` : `in ${minutes}m`;
}
// What a window used in the past 24 hours, or over the shorter span the server's oldest reading covers: in full for a
// tooltip, short for the line under a bar.
function pastDay(window, short = false) {
  if (!(window.dayPercent > 0)) return '';
  const hours = Math.min(24, Math.max(1, Math.round((Date.now() - window.daySince) / 3_600_000)));
  return `${window.dayPercent < 1 ? '<1' : Math.round(window.dayPercent)}% used in ${short ? `${hours} h` : `the past ${hours === 1 ? 'hour' : `${hours} hours`}`}`;
}

// A window's bar: what is left, shading from the accent to the danger colour as it runs out, then, striped and set apart
// by a gap, what the past 24 hours used. An empty track when there is no window. The bar holds both figures, because each
// part's opening motion needs both.
function UsageBar({ week }) {
  const rest = week ? left(week) : 0, day = Math.min(week?.dayPercent ?? 0, 100 - rest);
  return html`<span class="usage-bar" style=${{ '--rest': `${rest}%`, '--day': `${day}%` }} aria-hidden="true"><span class="rest"></span>
    ${day > 0 && html`<span class=${rest ? 'day' : 'day alone'}></span>`}</span>`;
}

// One account's, or one group's, weekly figure left with its bar, then the time to its reset (the local time as its
// tooltip) and any note, and what the past 24 hours used beside a sample of its stripes; "Unavailable" when there is
// none, and "Checking…" while its first read runs. An account's name is a heading.
function Meter({ name, week, note, checking = false, heading = false }) {
  const figure = checking ? 'Checking…' : week ? left(week) + '% left' : 'Unavailable';
  const reset = week?.resetsAt && `Resets ${resetsIn(week.resetsAt)}`;
  const past = week && pastDay(week, true);
  return html`<div class="usage-meter">
    ${heading ? html`<strong title=${name}>${name}</strong>` : html`<span class="group-name" title=${name}>${name}</span>`}<span class="figure">${figure}</span>
    ${week && html`<${UsageBar} week=${week} />`}
    ${(reset || note || past) && html`<small>
      ${(reset || note) && html`<span title=${week?.resetsAt ? when(week.resetsAt) : undefined}>${[reset, note].filter(Boolean).join(' · ')}</span>`}
      ${past && html`<span class="past" title=${pastDay(week)}><i aria-hidden="true"></i>${past}</span>`}</small>`}
  </div>`;
}

/** What a group of models shows as a meter: its weekly window, with the 5-hour one as a note. */
function meterOf({ name, windows }) {
  const window = (kind) => windows.find((entry) => entry.window === kind), hours = window('5h');
  return { name, week: window('weekly'), note: hours ? `5-hour: ${left(hours)}% left` : '' };
}

const SHORT_NAMES = { claude: 'Claude' };
/** How much is left, as the colour in the graph's header says it. */
const levelOf = (week) => !week ? '' : left(week) > 50 ? 'plenty' : left(week) > 25 ? 'low' : 'least';

/** The graph header's button, with each account's figure, and the panel it opens. A narrow header shows only the account
 * with the least left (graph.css). */
export function UsageMenu({ usage }) {
  const [open, setOpen] = useState(false), box = useRef(null);
  const toggle = (next) => { setOpen(next); recordActivity('usage.toggle', { phase: 'succeeded', target: next ? 'open' : 'closed' }); };
  usePressOutside(open, box, () => toggle(false));
  // The panel takes the keyboard, because a press on a button gives it none in WebKit, and Escape must reach it.
  useLayoutEffect(() => { if (open) box.current.querySelector('.usage-panel').focus({ preventScroll: true }); }, [open]);
  const accounts = (usage ? Object.keys(usage) : ACCOUNTS).filter((agent) => agent !== 'updating').map((agent) => {
    const reading = usage?.[agent], week = weekOf(reading), name = AGENT_NAMES[agent] ?? agent;
    return { agent, name, reading, week, says: week ? `${left(week)}% left` : !usage || reading?.pending ? 'Checking…' : 'Unavailable' };
  });
  const known = accounts.filter(({ week }) => week), least = known.length ? known.reduce((a, b) => left(b.week) < left(a.week) ? b : a) : accounts[0];
  return html`<div class="usage-menu" ref=${box}
    onKeyDown=${(event) => { if (open && event.key === 'Escape' && !event.defaultPrevented) { event.preventDefault(); toggle(false); box.current.querySelector('button').focus({ preventScroll: true }); } }}>
    <button type="button" aria-expanded=${open} aria-label=${`Weekly usage: ${accounts.map(({ name, week, says }) => `${name}${week?.group ? ` ${week.group}` : ''} ${says}`).join(', ')}`} onClick=${() => toggle(!open)}>
      ${accounts.map((account) => html`<span key=${account.agent} class="account ${levelOf(account.week)} ${account === least ? 'shortest' : ''}"><span class="name">${SHORT_NAMES[account.agent] ?? account.name}</span>
        <${UsageBar} week=${account.week && { usedPercent: account.week.usedPercent }} /><span class="figure">${account.week ? `${Math.round(left(account.week))}%` : '–'}</span></span>`)}</button>
    ${open && html`<section class="usage-panel" role="dialog" aria-label="Weekly usage" tabindex="-1"><h2>Weekly usage</h2>
      ${!usage ? html`<p role="status">Checking limits…</p>` : html`<ul>${accounts.flatMap(({ agent, name, reading }) => {
        const read = readTime(reading), row = (key, { week, ...meter }) => html`<li key=${key} class=${levelOf(week)}><${Meter} ...${meter} week=${week} heading />${read && html`<small class="read-at">${read}</small>`}</li>`;
        return reading?.groups ? reading.groups.map((group) => row(`${agent}:${group.name}`, { ...meterOf(group), name: `${name}, ${group.name}` }))
          : [row(agent, { name, week: weekOf(reading), checking: !!reading?.pending })];
      })}</ul>`}</section>`}
  </div>`;
}

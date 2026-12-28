// The open conversation's plan, which Claude Code keeps beside the transcript and its replies only point at. It sits
// above the message history, not in it: the plan is one document that changes in place, so new messages neither move
// it nor pull a reader away from it.
import { Fold, Markdown, html, time } from './ui.js';
import { recordActivity } from './bridge.js';
import { useReloadState } from './refresh.js';

/** Draws nothing without a plan, but keeps whether it was open: an agent that rewrites the file can leave it empty or
    gone for a moment. */
export function SessionPlan({ path, plan }) {
  const [open, setOpen] = useReloadState(`${path}:plan`, () => false);
  const toggle = () => {
    setOpen(!open);
    recordActivity('plan.toggle', { phase: 'succeeded', target: open ? 'closed' : 'open' });
  };
  if (!plan) return '';
  return html`<section class="session-plan" aria-label="Plan"><div class="column">
    <button type="button" class="plan-line" aria-expanded=${open} onClick=${toggle}>
      <strong>Plan</strong><span class="quiet">updated ${time(plan.updatedAt)}</span><span class="chevron" aria-hidden="true"></span></button>
    <${Fold} open=${open}>${open && html`<div class="plan-text" tabindex="0" role="region" aria-label="Plan text"><${Markdown} text=${plan.text} document /></div>`}</${Fold}>
  </div></section>`;
}

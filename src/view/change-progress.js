// How far a change is: the four stages as a bar, the same in a session's Summary, in a shared feature and, close up, on the graph's map.
import { html } from './ui.js';

const STAGES = [['building', 'Building'], ['handed-back', 'Handed back'], ['in-review', 'In review'], ['merged', 'Merged']];
// Findings send a change back to work, so the bar stands at Building again under its own name.
const FIXING = 'Fixing findings', stepOf = (stage) => stage === 'fixing-findings' ? 0 : STAGES.findIndex(([id]) => id === stage);
export const stageLabel = (stage) => stage === 'fixing-findings' ? FIXING : STAGES[stepOf(stage)][1];

/** `bare` leaves the names out, where there is no room for them or the stage is written beside it. */
export function StageBar({ stage, state, bare }) {
  const step = stepOf(stage);
  return html`<ol class="stages" aria-hidden=${bare ? 'true' : undefined}>${STAGES.map(([id, label], index) => html`<li key=${id} class=${index < step ? 'past' : index === step ? `here ${state}` : ''}
    aria-current=${index === step ? 'step' : undefined}>${bare ? '' : index === 0 && stage === 'fixing-findings' ? FIXING : label}</li>`)}</ol>`;
}

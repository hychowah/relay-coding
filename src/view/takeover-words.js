// The words of a takeover, the start or handover of a project's orchestrator: where it stands and what its buttons say.
// Pure functions of the server's view of it (`TakeoverView`, src/orchestrator.ts), which decides every step and offer.

/** The heading over it. */
export function titleOf({ from, step, needsUser }) {
  const what = from ? 'Handover' : 'New orchestrator';
  return needsUser ? `${what} needs you` : step === 'keeping' ? 'Handover off' : `${what} under way`;
}

/** Where a takeover stands, in words. The reason the last action failed is `problem`, shown beside it. */
export function saysOf({ step, from, session, late, reviewing, oldBusy, paused, problem, unknown, holder }) {
  if (unknown) return 'The coding mailbox cannot say who has the role now, so nothing more happens until it can.';
  if (paused === 'mode' && step === 'waiting') return 'This orchestrator is nearly full. The saved permission mode skips approvals, so the app asks you before it hands over.';
  if (paused && step === 'ready' && !holder) return `${paused === 'mode' ? 'The saved permission mode skips approvals' : 'Automatic handover is off'}, and nobody has the role now.`;
  if (step === 'stopping' && !holder) return 'Nobody has the role now, so the old session still runs.';
  if (paused && step === 'stopping') return 'The new session has the role. Automatic handover is off, so the old one still runs.';
  switch (step) {
    case 'waiting': return problem ? 'The app has not asked for the handover.' : oldBusy === 'asking' ? 'It waits for your answer first. Then the app asks for the handover.'
      : oldBusy === 'working' ? late ? 'It has not ended its turn yet. The app waits, or you start fresh if it no longer works on anything.' : 'It finishes its turn first. Then the app asks for the handover.'
      : oldBusy === 'unknown' ? `The app cannot read what the session does now, so it waits.${late ? ' You can also start fresh.' : ''}`
      : reviewing ? 'It finishes the review in hand first. Then it writes the handover, and a new session takes the role.' : 'The app asks for the handover next.';
    case 'asked': return problem ? 'The app could not confirm that the request to hand over arrived.' : late ? 'No handover after 10 minutes. It still has the role. Chat may say why.' : 'It is writing the handover. A new session takes the role next.';
    case 'ready': return problem ? 'The new session did not start.' : 'The new session starts next.';
    case 'claiming': return !session && (problem || late) ? 'The app could not confirm that a new session started, so it will not start another. Check the sessions of this project.'
      : problem ? 'The app could not confirm that the reminder reached the new session.' : late ? 'The new session has not taken the role after 5 minutes. It may be waiting for an approval.' : 'The new session is starting and takes the role next.';
    case 'stopping': return problem ? 'The new session has the role. The old one did not stop.' : late ? 'The new session has the role. The old one still runs.' : 'The new session has the role. The old one stops once its turn ends.';
    case 'keeping': return problem ? 'The handover is off, but the app could not confirm that the session knows it.' : holder ? 'The handover is off. The app told the session to keep the role.'
      : late ? 'The handover is off, but the session has not taken the role back.' : 'The handover is off. The app asked the session to take the role back.';
    case 'ended': return !from ? `Another session took the role first.${session ? ' The one this app started still runs.' : ''}` : holder === from ? 'The old session has the role again, so the handover ended.' : 'Another session took the role, so the handover ended. The old session still runs.';
  }
}

// `starts`: the press starts a session, so its button names a mode that skips approvals.
const OFFERS = {
  cancel: { label: 'Cancel handover' }, 'ask-now': { label: 'Ask now' }, continue: { label: 'Continue', starts: true }, retry: { label: 'Try again' },
  fresh: { label: 'Start fresh', starts: true }, remind: { label: 'Ask it again' }, 'give-back': { label: 'Give the role back' }, stop: { label: 'Stop the old session' },
  leave: { label: 'Stop waiting' }, dismiss: { label: 'OK' },
};

/** What the button of an offer says. `inMode` names a permission mode that skips approvals, else it is empty. */
export function labelOf(offer, { step }, inMode) {
  if (offer === 'leave' && ['stopping', 'ended'].includes(step)) return 'Leave it running';
  if (offer === 'leave' && step === 'ready') return 'End the handover';
  return `${OFFERS[offer].label}${OFFERS[offer].starts || (offer === 'retry' && step === 'ready') ? inMode : ''}`;
}

/** Whether the press leads to a new session, which starts with the saved choices. The server checks the mode for these (`startsOne`). */
export const canStart = (offer, { step }) => !!OFFERS[offer].starts || (offer === 'retry' && step !== 'keeping');

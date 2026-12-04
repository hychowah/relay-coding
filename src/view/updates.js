import { api } from './ui.js';

/**
 * What tells this screen that something it shows changed: one event stream, open only while the page is visible, so a
 * hidden screen leaves the browser's six connections to this server free. `session` gets hapi's session changes,
 * `conversation` a change of the followed conversation, and `missed` says changes may have come unseen, as while the
 * page was hidden, its stream reconnected or hapi restarted. `follow({agent, id})`, or `follow(null)`, chooses the
 * conversation; the choice carries over reconnects. Called as the page starts its first reads of what it shows;
 * `firstReadsAnswered()` says they have been answered.
 */
export function connectUpdates({ session, conversation, missed }) {
  let events = null, streamId = null, following = null, posting = false, again = false;
  // A stream's `ready` reads again what the page shows, unless it is the first stream's and comes while the page's
  // first reads are still being answered: they then cover the time before it. A stream the browser held back until
  // those reads were answered, and any later one, after the page was hidden or its stream dropped, reads again.
  let firstReads = !document.hidden;
  // One follow request at a time, the latest choice last. A closed stream answers 404; its successor's `ready`
  // follows again.
  async function post() {
    if (posting) { again = true; return; }
    posting = true;
    try {
      do {
        again = false;
        if (streamId) await api(`/api/events/${encodeURIComponent(streamId)}/follow`, following ?? {});
      } while (again);
    } finally { posting = false; }
  }
  function open() {
    if (events || document.hidden) return;
    events = new EventSource('/api/events');
    events.onerror = () => { streamId = null; firstReads = false; };
    events.onmessage = (message) => {
      const event = JSON.parse(message.data);
      if (event.type === 'ready') {
        streamId = event.streamId;
        if (following) post();
        if (!firstReads) missed();
        firstReads = false;
      } else if (event.type === 'missed') missed();
      else if (event.type === 'conversation-changed') conversation();
      else session(event);
    };
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return open();
    events?.close();
    events = streamId = null;
    firstReads = false;
  });
  open();
  return {
    follow(next) {
      if (next?.agent === following?.agent && next?.id === following?.id) return;
      following = next ? { agent: next.agent, id: next.id } : null;
      post();
    },
    firstReadsAnswered() { firstReads = false; },
  };
}

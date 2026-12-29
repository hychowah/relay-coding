import { api } from './ui.js';

/**
 * What tells this screen that something it shows changed: one event stream, open only while the page is visible, so a
 * hidden screen leaves the browser's six connections to this server free. `conversation` gets a change of the followed
 * conversation, `graph` one of the graph while the screen shows it, and `missed` says changes may have come unseen, as while the page was hidden or its stream
 * reconnected. `away` gets the id of an absence of the user whose recap no page has opened yet. `follow({agent, id}, graph)`, or `follow(null, graph)`, chooses the
 * conversation and whether the graph shows; the choice carries over reconnects. Called as the page starts its first reads of what it shows;
 * `firstReadsAnswered()` says they have been answered.
 */
export function connectUpdates({ conversation, graph, away, missed }) {
  let events = null, streamId = null, following = null, withGraph = false, posting = false, again = false;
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
        if (streamId) await api(`/api/events/${encodeURIComponent(streamId)}/follow`, { ...following, ...(withGraph ? { graph: true } : {}) });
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
        if (following || withGraph) post();
        if (!firstReads) missed();
        firstReads = false;
      } else if (event.type === 'conversation-changed') conversation();
      else if (event.type === 'graph-changed') graph();
      else if (event.type === 'away') away(event.id);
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
    follow(next, showsGraph) {
      if (next?.agent === following?.agent && next?.id === following?.id && showsGraph === withGraph) return;
      withGraph = showsGraph;
      following = next ? { agent: next.agent, id: next.id } : null;
      post();
    },
    firstReadsAnswered() { firstReads = false; },
  };
}

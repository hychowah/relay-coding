import { api } from './ui.js';

/**
 * What tells this screen that something it shows changed: one event stream, open only while the page is visible, so a
 * hidden screen leaves the browser's six connections to this server free. `session` gets hapi's session changes,
 * `conversation` a change of the followed conversation, and `missed` says changes may have come unseen, as while the
 * page was hidden or hapi restarted. `follow({agent, id})`, or `follow(null)`, chooses the conversation; the choice
 * carries over reconnects.
 */
export function connectUpdates({ session, conversation, missed }) {
  let events = null, streamId = null, following = null, posting = false, again = false;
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
    events.onerror = () => { streamId = null; };
    events.onmessage = (message) => {
      const event = JSON.parse(message.data);
      if (event.type === 'ready') { streamId = event.streamId; if (following) post(); }
      else if (event.type === 'missed') missed();
      else if (event.type === 'conversation-changed') conversation();
      else session(event);
    };
  }
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) return open();
    events?.close();
    events = streamId = null;
  });
  open();
  return {
    follow(next) {
      if (next?.agent === following?.agent && next?.id === following?.id) return;
      following = next ? { agent: next.agent, id: next.id } : null;
      post();
    },
  };
}

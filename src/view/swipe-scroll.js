// A vertical swipe over the conversation that the browser did not scroll. Relay bug reports from Android showed the
// conversation stop moving under the finger while taps, the sidebar and the composer still worked, until the tab was
// reopened; the cause was not reproduced. So when a swipe ends with the conversation unmoved although it had room to
// move that way, it is scrolled here by the finger's distance, and a bug recording notes what the browser did instead.
import { recordActivity } from './bridge.js';
import { useEffect } from './ui.js';

const SWIPE = 60; // px the finger travels, mostly vertically, before a swipe counts
const SETTLE = 120; // ms after the lift for the browser's own scroll to show in scrollTop

const scrollsAlong = (style) => ['auto', 'scroll'].includes(style.overflowY);
// Whether a finger moving by dy would scroll the box: down (dy > 0) shows what is above.
function hasRoom(node, dy) {
  return scrollsAlong(getComputedStyle(node)) &&
    (dy > 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1);
}
const allowsVerticalPan = (value) => value === 'auto' || value === 'manipulation' || value.includes('pan-y');

// Fixed identifiers only (bridge.js drops anything else): whether the browser took the gesture (pointercancel), what
// scrolled instead, whether the conversation is under the touch's start, and the states that can stop a pan.
function diagnose(scroller, swipe) {
  let modal = false;
  try { modal = !!document.querySelector(':modal'); } catch { /* an engine without :modal */ }
  let panBlocked = false;
  for (let node = swipe.target; node instanceof Element; node = node.parentElement) {
    if (!allowsVerticalPan(getComputedStyle(node).touchAction)) panBlocked = true;
  }
  const flag = (name, on) => `${name}${on ? 1 : 0}`;
  return [flag('native', swipe.taken), `scroll-${[...swipe.scrolled].sort().join('-') || 'none'}`,
    flag('hit', scroller.contains(document.elementFromPoint(swipe.x, swipe.y))), flag('modal', modal),
    flag('inert', scroller.closest('[inert]')), flag('zoom', window.visualViewport && window.visualViewport.scale !== 1),
    flag('pan', panBlocked)].join('.');
}

export function useSwipeScrollRescue(scrollerRef) {
  useEffect(() => {
    const scroller = scrollerRef.current;
    let swipe = null;
    const onScroll = (event) => {
      if (swipe) swipe.scrolled.add(event.target === scroller ? 'conversation' : event.target === document ? 'root' : 'other');
    };
    const onPointerCancel = (event) => { if (swipe && event.pointerType === 'touch') swipe.taken = true; };
    const onTouchStart = (event) => {
      swipe = null;
      if (event.touches.length !== 1 || event.target.closest('input, textarea, select, [contenteditable]')) return;
      const { clientX: x, clientY: y } = event.touches[0];
      swipe = { x, y, top: scroller.scrollTop, target: event.target, taken: false, scrolled: new Set() };
    };
    const onTouchEnd = (event) => {
      const ended = swipe;
      if (!ended || event.touches.length || event.changedTouches.length !== 1) return;
      const { clientX, clientY } = event.changedTouches[0];
      const dx = clientX - ended.x, dy = clientY - ended.y;
      if (Math.abs(dy) < SWIPE || Math.abs(dy) <= 1.5 * Math.abs(dx) || !document.getSelection()?.isCollapsed) return;
      // A box inside the conversation that scrolls this way, or keeps its own gestures, takes the swipe.
      for (let node = ended.target; node && node !== scroller; node = node.parentElement) {
        if (hasRoom(node, dy) || getComputedStyle(node).touchAction === 'none') return;
      }
      if (!hasRoom(scroller, dy)) return;
      setTimeout(() => {
        if (!scroller.isConnected || ended.scrolled.has('conversation') || Math.abs(scroller.scrollTop - ended.top) >= 1) return;
        recordActivity('conversation.swipe', { phase: 'failed', target: dy > 0 ? 'up' : 'down', code: diagnose(scroller, ended) });
        // Set on the main thread, not as a smooth scroll the compositor would run.
        scroller.scrollTop -= dy;
      }, SETTLE);
    };
    const passive = { passive: true };
    scroller.addEventListener('touchstart', onTouchStart, passive);
    scroller.addEventListener('touchend', onTouchEnd, passive);
    document.addEventListener('scroll', onScroll, { capture: true, passive: true });
    window.addEventListener('pointercancel', onPointerCancel, true);
    return () => {
      scroller.removeEventListener('touchstart', onTouchStart, passive);
      scroller.removeEventListener('touchend', onTouchEnd, passive);
      document.removeEventListener('scroll', onScroll, { capture: true });
      window.removeEventListener('pointercancel', onPointerCancel, true);
    };
  }, []);
}

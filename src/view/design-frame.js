// The app's one fixed script in an opaque canvas frame, run before any file bytes. It picks the element under a
// point the parent supplies in comment mode, and stops the file's motion when there is too much of it. It tells the
// parent only a bounded pick, or that motion stopped. Never read form values or send markup or coordinates.
(() => {
  const key = document.currentScript.dataset.key;
  limitMotion(document.currentScript.previousElementSibling);
  let picking = false, hovered, picked;
  // These greens mirror view.css's light --accent fallback (the frame cannot read the screen's variables);
  // change them with it.
  function mark(element, color) {
    if (!element) return;
    const style = element.style;
    const original = [style.outline, style.outlineOffset];
    style.setProperty('outline', '3px solid ' + color, 'important');
    style.setProperty('outline-offset', '-3px', 'important');
    return () => { [style.outline, style.outlineOffset] = original; };
  }
  function clear() {
    hovered?.(); hovered = null;
    picked?.(); picked = null;
  }
  // Prefer an authored id. A structural path disambiguates repeated controls.
  const elementAt = document.elementFromPoint.bind(document);
  const query = document.querySelectorAll.bind(document);
  function selector(element) {
    const parts = [];
    for (let node = element; node && parts.length < 12; node = node.parentElement) {
      if (node.id && node.id.length < 100 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u.test(node.id) && query('#' + CSS.escape(node.id)).length === 1) {
        parts.unshift('#' + CSS.escape(node.id));
        break;
      }
      const name = CSS.escape(node.localName);
      const index = node.parentElement ? Array.prototype.indexOf.call(node.parentElement.children, node) + 1 : 0;
      parts.unshift(index ? name + ':nth-child(' + index + ')' : name);
      if (node === document.body) break;
    }
    const path = parts.join(' > ');
    if (path.length > 600) return;
    const matches = query(path);
    return matches.length === 1 && matches[0] === element ? path : undefined;
  }
  addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.type !== 'canvas-mode') return;
    const { x, y, request, leave, selected } = event.data;
    if (typeof event.data.picking === 'boolean') {
      picking = event.data.picking;
      if (!picking || !selected) clear();
      return;
    }
    if (!picking) return;
    hovered?.(); hovered = null;
    if (leave || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const node = elementAt(x, y);
    if (!request) {
      hovered = mark(node, '#7a9c3a');
      return;
    }
    clear();
    const path = node && selector(node);
    if (!path) { parent.postMessage({ key, request, unavailable: true }, '*'); return; }
    picked = mark(node, '#3f7d1f');
    const editable = 'input,textarea,select,[contenteditable]';
    const label = node.getAttribute('aria-label') || (node.closest(editable) || node.querySelector(editable) ? '' : node.innerText);
    parent.postMessage({ key, request, selector: path, label: (label || '').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/, '') }, '*');
  });
  for (const type of ['click', 'auxclick']) addEventListener(type, (event) => {
    if (picking || event.target.closest?.('a,area')) event.preventDefault();
  }, true);

  // Ordinary designs run a handful of animations at once. One that crashed Relay ran thousands.
  function limitMotion(stillSheet) {
    const MOST_ANIMATIONS = 200;
    // Only these take a graphics layer each. A theme change fades hundreds of colours at no such cost.
    const layered = ['opacity', 'transform', 'translate', 'rotate', 'scale', 'filter', 'backdropFilter'];
    // An element named getAnimations would shadow the method.
    const animations = document.getAnimations.bind(document);
    let due = false, loaded = false, stopped = false;
    // Paused animations hold their layers too.
    const holdsLayer = (animation) => animation.playState !== 'finished'
      && animation.effect.getKeyframes().some((keyframe) => layered.some((property) => property in keyframe));
    // A frame callback sees the animations this frame starts before any of them is painted.
    function count() {
      due = false;
      const running = animations();
      if (running.length > MOST_ANIMATIONS && running.filter(holdsLayer).length > MOST_ANIMATIONS) {
        stopped = true;
        stillSheet.media = 'all';
        parent.postMessage({ key, still: true }, '*');
      } else if (!loaded) soon();
    }
    function soon() {
      if (due || stopped) return;
      due = true;
      requestAnimationFrame(count);
    }
    soon();
    addEventListener('load', () => { loaded = true; soon(); });
    // Without scripts, little else can start motion once the file has loaded. The last two catch most of the rest, but
    // only after its first frame or its delay.
    for (const type of ['pointerdown', 'pointerover', 'click', 'change', 'keydown', 'focusin', 'scroll', 'resize',
      'animationstart', 'transitionrun']) addEventListener(type, soon, true);
  }
})();

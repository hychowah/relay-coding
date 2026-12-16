// This fixed script runs before any file bytes in an opaque canvas frame. The parent
// supplies frame-local points in comment mode. Never read form values or send markup or coordinates.
(() => {
  const key = document.currentScript.dataset.key;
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
})();

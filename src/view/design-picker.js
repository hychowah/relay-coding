// This fixed script runs before any file bytes in an opaque canvas frame. The parent
// supplies only the picking mode. Never read form values or send markup or coordinates.
(() => {
  const key = document.currentScript.dataset.key;
  let picking = false, hovered, picked;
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
  addEventListener('message', (event) => {
    if (event.source !== parent || event.data?.type !== 'canvas-mode') return;
    picking = event.data.picking === true;
    if (!picking || !event.data.selected) clear();
  });
  // Prefer an authored id. A structural path disambiguates repeated controls.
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
  addEventListener('pointerover', (event) => {
    if (!picking || !(event.target instanceof Element)) return;
    hovered?.();
    hovered = mark(event.target, '#4c9aff');
  }, true);
  addEventListener('pointerout', () => { hovered?.(); hovered = null; }, true);
  // Keep links inside the mockup inert even in interaction mode.
  for (const type of ['click', 'auxclick']) addEventListener(type, (event) => {
    const node = event.target;
    if (!(node instanceof Element)) return;
    if (picking || node.closest('a,area')) event.preventDefault();
    if (!picking || type !== 'click' || !event.isTrusted) return;
    clear();
    picked = mark(node, '#8b5cf6');
    const path = selector(node);
    if (!path) { parent.postMessage({ key, unavailable: true }, '*'); return; }
    const editable = 'input,textarea,select,[contenteditable]';
    const label = node.getAttribute('aria-label') || (node.closest(editable) || node.querySelector(editable) ? '' : node.innerText);
    parent.postMessage({ key, selector: path, label: (label || '').trim().slice(0, 100).replace(/[\uD800-\uDBFF]$/, '') }, '*');
  }, true);
})();

// What the wheel and a trackpad's pinch mean on everything the user can zoom: the design canvas, the graph and a file a session showed.

/**
 * Listens on `element` until the answered function is called. The wheel, a pinch on a trackpad and Safari's gesture call
 * `zoomBy(factor, clientX, clientY)`, the point staying under the pointer; a wheel that goes sideways calls `panBy(dx)`.
 * Without `panBy` the plain wheel is the element's own scroll, and only a pinch or the wheel with Ctrl zooms.
 */
export function onZoomGestures(element, { zoomBy, panBy }) {
  const wheel = (event) => {
    if (!panBy && !event.ctrlKey) return;
    event.preventDefault();
    if (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY)) return panBy(event.deltaX);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 400 : 1;
    zoomBy(Math.exp(-event.deltaY * unit * (event.ctrlKey ? .01 : .002)), event.clientX, event.clientY);
  };
  let last = 1; // Safari says how far the whole gesture has come
  const gestureStart = (event) => { event.preventDefault(); last = 1; };
  const gestureChange = (event) => { event.preventDefault(); zoomBy(event.scale / last, event.clientX, event.clientY); last = event.scale; };
  element.addEventListener('wheel', wheel, { passive: false });
  element.addEventListener('gesturestart', gestureStart);
  element.addEventListener('gesturechange', gestureChange);
  return () => {
    element.removeEventListener('wheel', wheel);
    element.removeEventListener('gesturestart', gestureStart);
    element.removeEventListener('gesturechange', gestureChange);
  };
}

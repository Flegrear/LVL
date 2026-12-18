// Soft-dismiss only a retained-window seek advisory. Its owner supplies the
// exact media fence and close handler; this never retries or changes media.
export function armTvSeekAdvisory(overlay, { owns, dismiss, active = () => overlay.ownerDocument.activeElement,
  delay = 5500, schedule = setTimeout, cancel = clearTimeout } = {}) {
  if (!overlay) return () => {};
  let timer = null;
  let closed = false;
  const stop = () => { if (timer !== null) cancel(timer); timer = null; };
  const teardown = () => {
    if (closed) return;
    closed = true;
    stop();
    overlay.removeEventListener("focusin", stop);
    overlay.removeEventListener("focusout", resume);
  };
  const start = () => {
    stop();
    if (closed) return;
    timer = schedule(() => {
      timer = null;
      if (closed || overlay.contains(active())) return;
      teardown();
      if (owns()) dismiss();
    }, delay);
  };
  function resume(event) { if (!overlay.contains(event.relatedTarget)) start(); }
  overlay.addEventListener("focusin", stop);
  overlay.addEventListener("focusout", resume);
  if (!overlay.contains(active())) start();
  return teardown;
}

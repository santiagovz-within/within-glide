/** Keep fullscreen editor gestures from zooming the entire page. Dispose on close. */
export function blockImageEditorBrowserZoom(target: Document): () => void {
  const preventZoom = (event: Event) => { event.preventDefault(); event.stopPropagation(); };
  const onKeyDown = (event: KeyboardEvent) => {
    // AltGr can report Ctrl+Alt while typing punctuation on international layouts.
    if (event.altKey) return;
    if ((event.metaKey || event.ctrlKey) && (
      ['+', '=', '-', '0'].includes(event.key)
      || ['Equal', 'Minus', 'Digit0', 'NumpadAdd', 'NumpadSubtract', 'Numpad0'].includes(event.code)
    )) preventZoom(event);
  };
  const onWheel = (event: WheelEvent) => {
    // Trackpad pinch is delivered as Ctrl+wheel in Chromium and Firefox.
    if (event.ctrlKey || event.metaKey) preventZoom(event);
  };
  const options = { capture: true, passive: false };
  target.addEventListener('keydown', onKeyDown, options);
  target.addEventListener('wheel', onWheel, options);
  // Safari exposes trackpad pinch as gesture events instead.
  const gestures = ['gesturestart', 'gesturechange', 'gestureend'];
  gestures.forEach(type => target.addEventListener(type, preventZoom, options));
  return () => {
    target.removeEventListener('keydown', onKeyDown, options);
    target.removeEventListener('wheel', onWheel, options);
    gestures.forEach(type => target.removeEventListener(type, preventZoom, options));
  };
}

/**
 * Keep a canvas's pixels matched to its size on screen: `resize` runs at the
 * start, when its size changes, and when the screen's pixel density does. A
 * ResizeObserver alone misses the last one while the size in CSS pixels stays
 * the same, and the canvas was then drawn blurry or partly cut off.
 * Returns the stop.
 */
export function watchCanvasSize(canvas: HTMLElement, resize: () => void): () => void {
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);
  const stopDensity = watchDensity(resize);
  return () => {
    ro.disconnect();
    stopDensity();
  };
}

/**
 * Run `changed` when the screen's pixel density changes: the window moved to
 * another monitor, or the interface scale changed. Returns the stop.
 */
export function watchDensity(changed: () => void): () => void {
  let query: MediaQueryList | null = null;
  const onDensity = () => {
    watch();
    changed();
  };
  // A resolution query matches one density only: a new one after each change.
  const watch = () => {
    query?.removeEventListener("change", onDensity);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio || 1}dppx)`);
    query.addEventListener("change", onDensity);
  };
  watch();
  return () => query?.removeEventListener("change", onDensity);
}

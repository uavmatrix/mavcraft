// A timer that keeps its pace in background windows.

/**
 * A steady clock from a worker: page timers and animation frames slow down or
 * stop while the window is in the background or minimised, which would
 * stall the output.
 */
export function workerClock(ms: number, tick: () => void): () => void {
  const src = "let id;onmessage=(e)=>{clearInterval(id);if(e.data>0)id=setInterval(()=>postMessage(0),e.data)}";
  try {
    const url = URL.createObjectURL(new Blob([src], { type: "text/javascript" }));
    const w = new Worker(url);
    URL.revokeObjectURL(url);
    w.onmessage = tick;
    w.postMessage(ms);
    return () => w.terminate();
  } catch {
    const id = setInterval(tick, ms);
    return () => clearInterval(id);
  }
}

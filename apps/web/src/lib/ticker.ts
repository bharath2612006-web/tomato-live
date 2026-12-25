"use client";

/**
 * setInterval that keeps its pace in a background tab. Browsers slow page timers down to once a minute
 * there, but not the timers of a worker. Returns the function that stops it.
 */
export function every(ms: number, fn: () => void): () => void {
  let url: string | undefined;
  try {
    url = URL.createObjectURL(new Blob([`setInterval(() => postMessage(0), ${ms})`], { type: "text/javascript" }));
    const worker = new Worker(url);
    worker.onmessage = fn;
    return () => worker.terminate();
  } catch {
    const t = setInterval(fn, ms); // workers are not allowed here: keep time as well as the page can
    return () => clearInterval(t);
  }
}

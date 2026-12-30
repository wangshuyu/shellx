export function latencyLabel(ms: number | null | undefined) {
  if (ms === undefined) return "测量中";
  if (ms === null) return "—";
  return ms === 0 ? "<1 ms" : ms + " ms";
}

// Delay the next sample until the previous request finishes. Stopping also
// invalidates any outstanding response for the old tab or connection.
export function measureLatency(read: () => Promise<number | null>, update: (ms: number | null) => void) {
  let stopped = false;
  let next: ReturnType<typeof setTimeout> | undefined;
  async function sample() {
    const ms = await read().catch(() => null);
    if (stopped) return;
    update(ms);
    next = setTimeout(sample, 10000);
  }
  void sample();
  return () => {
    stopped = true;
    clearTimeout(next);
  };
}

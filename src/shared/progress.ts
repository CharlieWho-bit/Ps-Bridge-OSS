// Progress messages cross a sandbox boundary on every created node. Keep the
// newest message but bound how often the UI is woken, and always flush before a
// result so the final visible stage is not lost.
export interface ProgressEmitter {
  report(message: string): void;
  flush(): void;
}

export function createProgress(emit: (message: string) => void, intervalMs = 100): ProgressEmitter {
  let last = 0;
  let pending: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const canSchedule = typeof setTimeout === 'function';
  const send = (message: string) => {
    last = Date.now();
    try { emit(message); } catch { /* progress must never break a conversion */ }
  };
  const flush = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (pending !== undefined) {
      const message = pending;
      pending = undefined;
      send(message);
    }
  };
  return {
    report(message: string) {
      pending = message;
      const wait = intervalMs - (Date.now() - last);
      if (!canSchedule || wait <= 0) { flush(); return; }
      if (timer === undefined) {
        timer = setTimeout(() => {
          timer = undefined;
          if (pending !== undefined) {
            const latest = pending;
            pending = undefined;
            send(latest);
          }
        }, wait);
      }
    },
    flush,
  };
}

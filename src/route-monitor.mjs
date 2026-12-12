// A successful setter acknowledges configuration, not delivery. Only requests
// observed at this process's local endpoint count as evidence of routing.
export function scheduleRouteCheck(check) {
  const timer = setInterval(check, 10_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function routeMonitor(now) {
  let started = null, last = null, paused = null;
  function status() {
    if (started === null) return 'off';
    const age = now() - (last ?? started);
    if (last === null && (age >= 30_000 || age < 0)) paused ??= 'unconfirmed';
    if (paused) return last !== null && age >= 0 && age < 120_000 ? 'paused' : paused;
    if (last === null) return 'pending';
    return age >= 0 && age < 120_000 ? 'observed' : 'stale';
  }
  return {
    status,
    start() { started = now(); last = null; paused = null; },
    observe() {
      if (started === null) return;
      status(); // Preserve a missed confirmation deadline even if no panel was open.
      last = now();
    },
    stop() { started = last = null; paused = null; },
    fail() { paused = 'failed'; last = null; },
    lastSeen() { return last; },
  };
}

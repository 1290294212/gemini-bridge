// A successful setter acknowledges configuration, not delivery. Only requests
// observed at this process's local endpoint count as evidence of routing.
export function scheduleRouteCheck(check) {
  const timer = setInterval(check, 10_000);
  timer.unref();
  return () => clearInterval(timer);
}

export function routeMonitor(now) {
  let started = null, last = null, paused = null;
  let epoch = 0, sequence = 0, catalogReady = false;
  const latest = new Map(), issues = new Map();
  function modelIssue() {
    return issues.get('loadCodeAssist') ?? issues.get('fetchAvailableModels') ?? null;
  }
  function status() {
    if (started === null) return 'off';
    const age = now() - (last ?? started);
    if (last === null && (age >= 30_000 || age < 0)) paused ??= 'unconfirmed';
    if (paused) return last !== null && age >= 0 && age < 120_000 ? 'paused' : paused;
    if (modelIssue()) return 'model_error';
    if (last === null) return 'pending';
    return age >= 0 && age < 120_000 ? 'observed' : 'stale';
  }
  function observe() {
    if (started === null) return;
    status();
    last = now();
  }
  return {
    status, modelIssue, catalogReady: () => catalogReady,
    start() { epoch++; latest.clear(); started = now(); last = null; paused = null; catalogReady = false; },
    observe() { if (started !== null) catalogReady = true; observe(); },
    beginRead(operation) {
      const generation = epoch, id = ++sequence;
      return ({ reason, attempts }) => {
        if (generation !== epoch || started === null || (latest.get(operation) ?? 0) >= id) return;
        // Only completed reads can supersede an earlier result. A disconnected
        // client must not keep a previous error on screen indefinitely.
        latest.set(operation, id);
        if (reason) {
          issues.set(operation, { operation, reason, attempts, at: now() });
          catalogReady = false;
          return;
        }
        observe();
        issues.delete(operation);
        if (operation === 'fetchAvailableModels') {
          // A later successful listing can supersede a failed bootstrap.
          if ((latest.get('loadCodeAssist') ?? 0) < id) {
            issues.delete('loadCodeAssist');
            latest.set('loadCodeAssist', id);
            catalogReady = true;
          }
        }
      };
    },
    stop() {
      epoch++; latest.clear(); issues.clear(); catalogReady = false;
      started = last = null; paused = null;
    },
    fail() { paused = 'failed'; last = null; },
    lastSeen() { return last; },
  };
}

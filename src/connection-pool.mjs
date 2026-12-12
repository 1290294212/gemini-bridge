// The remote conversation is owned by the continuation store. This pool only
// optimizes transport setup. A session is leased exclusively until stream end.
export class ConnectionPool {
  #idle = new Map();
  #busy = new Set();
  #closed = false;
  #now;
  constructor({ now = Date.now } = {}) { this.#now = now; }

  #discard(entry) {
    entry.retired = true;
    clearTimeout(entry.timer);
    if (this.#idle.get(entry.key) === entry) this.#idle.delete(entry.key);
    if (!this.#busy.has(entry)) entry.session.destroy();
  }

  acquire(scope, route, dial) {
    if (this.#closed) throw Error('POOL_CLOSED');
    const {accountId, conversationId} = scope;
    if (!accountId || !conversationId || !route) throw Error('INVALID_CONNECTION_SCOPE');
    const key = JSON.stringify([accountId, conversationId]);
    let entry = this.#idle.get(key);
    if (entry) {
      const age = this.#now() - entry.since;
      const session = entry.session;
      if (route !== entry.route || age < 0 || age >= 90000 || session.closed || session.destroyed || session.connecting) {
        this.#discard(entry);
        entry = null;
      }
    }
    const reused = !!entry;
    if (entry) {
      clearTimeout(entry.timer);
      this.#idle.delete(key);
    } else {
      const session = dial();
      entry = { key, route, session, accountId, conversationId, retired:false };
      const retire = () => this.#discard(entry);
      session.on('error',retire);
      session.once('goaway',retire);
      session.once('close',retire);
    }
    this.#busy.add(entry);
    const {session} = entry;
    let returned = false;
    return {session, reused, release: ok => {
      if (returned) return;
      returned = true;
      this.#busy.delete(entry);
      if (!ok || entry.retired || this.#closed || session.closed || session.destroyed ||
          session.connecting || this.#idle.has(key)) return this.#discard(entry);
      entry.since = this.#now();
      entry.timer = setTimeout(()=>this.#discard(entry),90000);
      entry.timer.unref();
      this.#idle.set(key,entry);
      if (this.#idle.size > 8) this.#discard(this.#idle.values().next().value);
    }};
  }

  clear({accountId,conversationId}={}) {
    for (const entry of [...this.#idle.values(), ...this.#busy]) {
      if (accountId && entry.accountId !== accountId) continue;
      if (conversationId && entry.conversationId !== conversationId) continue;
      this.#discard(entry);
    }
  }
  close() { this.#closed = true; this.clear(); }
}

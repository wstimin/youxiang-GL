'use strict';

const { createHash } = require('node:crypto');

function identity(account) {
  return createHash('sha256').update(JSON.stringify([
    account.provider, account.host, account.port, account.secure, account.email,
    account.app_password_encrypted, account.oauth_refresh
  ])).digest('hex');
}

function supportsIdle(client) {
  const caps = client.capabilities;
  return caps.has('IDLE') || client.enabled?.has('IMAP4REV2') ||
    (caps.has('IMAP4rev2') && !caps.has('IMAP4rev1'));
}

// The worker owns all IMAP commands. Socket callbacks only enqueue a wake-up,
// so a simultaneous manual sync, EXISTS and timer can never race the UID cursor.
class ImapSessions {
  constructor() {
    this.connections = new Map();
    this.pending = new Map();
    this.pollUntil = new Map();
    this.failures = new Map();
  }

  request(id, delay = 0) {
    const at = Date.now() + delay;
    if (this.pending.get(id) <= at) return;
    this.pending.set(id, at);
    this.wake?.();
  }

  ready() {
    const ids = [];
    const now = Date.now();
    for (const [id,at] of this.pending) {
      if (at > now) continue;
      this.pending.delete(id);
      ids.push(id);
      if (ids.length === 50) break;
    }
    return ids;
  }

  wait(ms) {
    const now = Date.now();
    for (const at of this.pending.values()) ms = Math.min(ms,at-now);
    if (ms <= 0) return;
    return new Promise(resolve => {
      const timer = setTimeout(() => this.wake(),ms);
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  reconnecting(id) {
    return this.failures.has(id);
  }

  waitingForRetry(id) {
    return this.reconnecting(id) && this.pending.get(id) > Date.now();
  }

  failed(id, reconnect) {
    const attempts = this.failures.get(id) || 0;
    this.forget(id);
    if (!reconnect) return 300;
    this.failures.set(id, attempts);
    return this.backoff(id);
  }

  backoff(id) {
    const failures = Math.min(6, (this.failures.get(id) || 0) + 1);
    this.failures.set(id, failures);
    return Math.min(60, 2 ** failures);
  }

  forget(id) {
    const session = this.connections.get(id);
    this.connections.delete(id);
    this.pending.delete(id);
    this.failures.delete(id);
    this.pollUntil.delete(id);
    session?.client.close();
  }

  tracked() {
    return [...new Set([...this.connections.keys(), ...this.pending.keys(),
      ...this.pollUntil.keys(), ...this.failures.keys()])];
  }

  reconcile(accounts) {
    const active = new Map(accounts.map(row => [row.id,row]));
    for (const id of this.tracked()) {
      const row = active.get(id);
      const session = this.connections.get(id);
      if (!row) this.forget(id);
      else if (session && session.key !== identity(row)) {
        this.forget(id);
        this.request(id);
      }
    }
  }

  take(account) {
    this.pending.delete(account.id);
    const session = this.connections.get(account.id);
    if (!session) return;
    if (!session.client.usable || session.key !== identity(account)) {
      this.forget(account.id);
      return;
    }
    // The next command ends the previous IDLE. Ignore its eventual completion.
    session.idle = null;
    return session;
  }

  attach(account, client, inbox) {
    const id = account.id;
    if (!supportsIdle(client) || this.pollUntil.get(id) > Date.now()) {
      this.failures.delete(id);
      return false;
    }
    this.pollUntil.delete(id);
    const session = {client, inbox, key:identity(account), since:Date.now()};
    this.connections.set(id,session);
    client.on('exists', ({path,count,prevCount}) => {
      if (this.connections.get(id) !== session || path.toUpperCase() !== 'INBOX' || count <= prevCount) return;
      this.request(id);
    });
    client.once('close', () => {
      if (this.connections.get(id) !== session) return;
      this.connections.delete(id);
      this.pending.delete(id);
      if (!session.idle) return; // syncAccount handles failures during an active command.
      if (Date.now() - session.since > 60000) this.failures.delete(id);
      this.request(id, this.backoff(id) * 1000);
    });
    return true;
  }

  listen(id) {
    const session = this.connections.get(id);
    if (!session) return;
    const {client} = session;
    if (Date.now() - session.since > 60000) this.failures.delete(id);
    const started = Date.now();
    const idle = client.idle();
    session.idle = idle;
    const ended = result => {
      if (this.connections.get(id) !== session || session.idle !== idle) return;
      if (!client.usable) return client.close();
      if (result === false || Date.now() - started < 500) {
        // Some servers advertise IDLE but reject the command. Retry capability later.
        this.forget(id);
        this.pollUntil.set(id,Date.now()+30*60000);
        return;
      }
      // Server ended IDLE itself. Recheck before listening again.
      this.request(id, 1000);
    };
    idle.then(ended, () => ended(false));
  }

  close() {
    for (const id of this.connections.keys()) this.forget(id);
    this.pending.clear();
    this.wake?.();
  }
}

module.exports = {ImapSessions};

/* global setTimeout, clearTimeout */

// The rehearsal issues exactly one CDP command at a time. Never use a
// peer-controlled response ID as a callback or method dispatch key.
const allowedCommands = new Set([
  'Target.createTarget', 'Target.attachToTarget', 'Network.enable',
  'Page.enable', 'Page.navigate', 'Runtime.evaluate',
]);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const validSession = value => typeof value === 'string' && /^[a-zA-Z0-9-]{1,128}$/.test(value);
const invalid = () => Error('Invalid Chrome protocol response');

export function createCdpCommandChannel(write, observeNetworkRequest, timeoutMs = 10000) {
  let next = 0;
  let pending;
  let closed = false;
  function take() {
    const current = pending;
    pending = undefined;
    if (current) clearTimeout(current.timeout);
    return current;
  }
  function close() {
    closed = true;
    const current = take();
    if (current) current.reject(Error('Chrome command channel closed'));
  }
  function receive(raw) {
    if (closed) return;
    let message;
    try {
      if (typeof raw !== 'string' || raw.length > 1024 * 1024) throw invalid();
      message = JSON.parse(raw);
      if (!isRecord(message)) throw invalid();
    } catch {
      close();
      return;
    }
    if (Object.hasOwn(message, 'id')) {
      // Ignore unsolicited, stale, malformed or duplicate response IDs.
      // Only the exact outstanding positive numeric ID can settle a command.
      if (!Number.isSafeInteger(message.id) || message.id <= 0 ||
          !pending || message.id !== pending.id) return;
      const current = take();
      if (message.sessionId !== current.sessionId || Object.hasOwn(message, 'error') ||
          !Object.hasOwn(message, 'result') || !isRecord(message.result)) {
        current.reject(invalid());
        return;
      }
      current.resolve(message.result);
      return;
    }
    if (message.method === 'Network.requestWillBeSent') {
      const url = message.params?.request?.url;
      if (typeof url === 'string') observeNetworkRequest(url);
    }
  }
  function send(method, params = {}, sessionId) {
    if (closed || pending || !allowedCommands.has(method) || !isRecord(params) ||
        (sessionId !== undefined && !validSession(sessionId)))
      return Promise.reject(Error('Invalid Chrome command admission'));
    return new Promise((resolve, reject) => {
      const id = ++next;
      const timeout = setTimeout(() => {
        const current = take();
        closed = true;
        if (current) current.reject(Error('Chrome command timed out'));
      }, timeoutMs);
      pending = { id, sessionId, resolve, reject, timeout };
      try {
        write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      } catch {
        close();
      }
    });
  }
  return { send, receive, close };
}

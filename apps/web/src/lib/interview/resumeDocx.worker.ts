import { readDocxXmlCandidate } from './resumeDocxCandidate';

const scope = self as unknown as {
  onmessage: ((event: MessageEvent<unknown>) => void) | null;
  postMessage(value: unknown): void;
};
let used = false;
scope.onmessage = event => {
  if (used) return;
  used = true;
  const bytes = event.data;
  if (!(bytes instanceof ArrayBuffer)) {
    scope.postMessage({ kind: 'error' });
    return;
  }
  void readDocxXmlCandidate(new Uint8Array(bytes)).then(
    parts => scope.postMessage({ kind: 'ok', parts }),
    () => scope.postMessage({ kind: 'error' }),
  );
};

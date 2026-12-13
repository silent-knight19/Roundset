/* global console, process, fetch, WebSocket, URL, setTimeout */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, mkdtempSync, rmSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(WEB_ROOT, 'dist');
const CHROME_BIN = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
};

const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "connect-src 'self'",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "style-src 'self' 'unsafe-inline'",
].join('; ');

const interviewId = 'int-built-001';
const startedAtMs = Date.now();
const startedAt = new Date(startedAtMs).toISOString();
const effectiveDeadlineAt = new Date(startedAtMs + 900_000).toISOString();
let finalizeCount = 0;

function makeSnapshot(index) {
  const qs = [
    { questionId: 'q1', turnId: 't1', type: 'CONCEPTUAL', text: 'Explain idempotency in HTTP APIs.' },
    { questionId: 'q2', turnId: 't2', type: 'CONCEPTUAL', text: 'How do you handle transaction retries?' },
  ];
  return {
    interviewId,
    status: 'ACTIVE',
    version: index + 1,
    publicSequence: index + 1,
    serverNow: new Date().toISOString(),
    startedAt,
    effectiveDeadlineAt,
    currentQuestion: qs[index] || null,
  };
}

function serveFile(res, filePath) {
  const ext = extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Security-Policy': CSP,
    'Cache-Control': 'no-store',
  });
  res.end(readFileSync(filePath));
}

const server = createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const p = url.pathname;
  if (p.startsWith('/api/v1/')) {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = (code, data) => {
        res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ data, meta: { requestId: '00000000-0000-4000-8000-000000000001' } }));
      };
      if (p === '/api/v1/auth/refresh') {
        return json(200, {
          accessToken: 'ey.built.synthetic.token',
          tokenType: 'Bearer',
          expiresInSeconds: 600,
          user: { id: '507f1f77bcf86cd799439011', email: 'built@example.test', displayName: 'Built Candidate', emailVerified: true, role: 'CANDIDATE', accountStatus: 'ACTIVE' },
          session: { id: 'sess-built-1', expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      if (p === '/api/v1/me/processing-grant') {
        return json(200, {
          version: 1,
          userId: '507f1f77bcf86cd799439011',
          sessionId: 'sess-built-1',
          serverNow: new Date().toISOString(),
          validUntil: new Date(Date.now() + 30_000).toISOString(),
          policyId: 'roundset-account-privacy',
          policyVersion: '2026-12-11-v1',
          consent: { policyId: 'roundset-account-privacy', policyVersion: '2026-12-11-v1', accepted: true },
          availability: { interview: true, evaluation: true, browserSpeechRecognition: true },
        });
      }
      if (p === '/api/v1/interviews' && req.method === 'GET') {
        return json(200, { items: [makeSnapshot(finalizeCount)], nextCursor: null });
      }
      if (p === `/api/v1/interviews/${interviewId}` && req.method === 'GET') {
        return json(200, makeSnapshot(finalizeCount));
      }
      if (p === `/api/v1/interviews/${interviewId}/integrity`) {
        return json(200, {
          integrity: {
            status: 'MONITORING', epoch: 'epoch-built-1', nextSequence: 1, yellow: 0, red: 0,
            recoveryRequired: false, recoveryReason: null, recoveryDeadlineAt: null, cooldownUntil: null,
            terminated: false, lastDecision: null, serverNow: new Date().toISOString(), version: 1,
          },
        });
      }
      if (p.endsWith('/finalize') && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        if (!parsed.answerText?.trim()) {
          res.writeHead(400); res.end(); return;
        }
        finalizeCount++;
        return json(200, {
          operationReceipt: {
            operationId: `op-fin-${finalizeCount}`,
            committedOutcome: 'ANSWER_FINALIZED',
            committedAt: new Date().toISOString(),
          },
          interview: makeSnapshot(finalizeCount),
        });
      }
      if (p.endsWith('/advance') && req.method === 'POST') {
        return json(200, {
          operationReceipt: {
            operationId: `op-adv-${finalizeCount}`,
            committedOutcome: 'NEXT_QUESTION_COMMITTED',
            committedAt: new Date().toISOString(),
          },
          interview: makeSnapshot(finalizeCount),
        });
      }
      res.writeHead(404); res.end();
    });
    return;
  }
  const clean = p === '/' ? '/index.html' : p;
  const candidate = resolve(DIST_DIR, '.' + clean);
  if (candidate.startsWith(DIST_DIR + '/') && existsSync(candidate) && statSync(candidate).isFile()) {
    return serveFile(res, candidate);
  }
  return serveFile(res, join(DIST_DIR, 'index.html'));
});

await new Promise(r => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const profileDir = mkdtempSync(join(tmpdir(), 'roundset-built-chrome-'));
const chrome = spawn(CHROME_BIN, [
  '--headless=new',
  '--remote-debugging-port=0',
  `--user-data-dir=${profileDir}`,
  '--use-fake-ui-for-media-stream',
  '--use-fake-device-for-media-stream',
  '--no-first-run',
  '--no-default-browser-check',
  '--autoplay-policy=no-user-gesture-required',
  `http://127.0.0.1:${port}/interview/${interviewId}`,
], { stdio: ['ignore', 'pipe', 'pipe'] });

let wsEndpoint = '';
chrome.stderr.on('data', chunk => {
  const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(chunk.toString());
  if (m) wsEndpoint = m[1];
});
for (let i = 0; i < 50 && !wsEndpoint; i++) await new Promise(r => setTimeout(r, 100));
if (!wsEndpoint) throw new Error('Chrome failed to start');

async function runCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let nextId = 1;
  const pending = new Map();
  const events = [];
  ws.onmessage = msg => {
    const data = JSON.parse(msg.data);
    if (data.id && pending.has(data.id)) {
      const { res, rej } = pending.get(data.id);
      pending.delete(data.id);
      if (data.error) rej(new Error(data.error.message));
      else res(data.result);
    } else if (data.method) events.push(data);
  };
  const send = (method, params = {}) => new Promise((res, rej) => {
    const id = nextId++;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evalJs = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('Eval error: ' + JSON.stringify(r.exceptionDetails));
    return r.result?.value;
  };
  return { ws, send, evalJs, events };
}

try {
  const listUrl = wsEndpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  const targets = await (await fetch(listUrl)).json();
  const pageTarget = targets.find(t => t.type === 'page');
  const cdp = await runCdp(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');

  await new Promise(r => setTimeout(r, 1500));

  const initialText = await cdp.evalJs(`document.body.innerText`);
  if (!initialText.includes('Explain idempotency in HTTP APIs.')) {
    throw new Error('Built interview page did not render Q1: ' + initialText.slice(0, 300));
  }

  // Click "Open voice workspace"
  const opened = await cdp.evalJs(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Open voice workspace'));
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 500));

  // Click "Start voice session" if shown, otherwise verify typed fallback in InterviewSession
  const voiceStarted = await cdp.evalJs(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.includes('Start voice session'));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await new Promise(r => setTimeout(r, 800));

  // Type/edit answer and explicitly submit (either in voice workspace or typed session)
  const submitted = await cdp.evalJs(`(() => {
    const ta = document.querySelector('textarea');
    if (!ta) return { ok: false, reason: 'no textarea' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Idempotency keys ensure safe retries without duplicate side effects.');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = Array.from(document.querySelectorAll('button')).find(b =>
      b.textContent?.includes('Submit answer') || b.textContent?.includes('Done answering'));
    if (!btn || btn.disabled) return { ok: false, reason: 'submit button disabled' };
    btn.click();
    return { ok: true, buttonText: btn.textContent?.trim() };
  })()`);
  await new Promise(r => setTimeout(r, 800));

  const afterSubmitText = await cdp.evalJs(`document.body.innerText`);
  const responses = cdp.events
    .filter(e => e.method === 'Network.responseReceived')
    .map(e => ({ url: e.params.response.url, status: e.params.response.status }));
  const externalResponses = responses.filter(r => !r.url.startsWith(`http://127.0.0.1:${port}/`) && !r.url.startsWith('data:') && !r.url.startsWith('blob:'));

  console.log(JSON.stringify({
    q1Rendered: initialText.includes('Explain idempotency in HTTP APIs.'),
    integrityMonitoringActive: initialText.includes('Monitoring active.'),
    openedVoiceWorkspace: opened,
    voiceStarted,
    submitted,
    finalizeCount,
    q2RenderedAfterSubmit: afterSubmitText.includes('How do you handle transaction retries?'),
    externalResponsesCount: externalResponses.length,
  }, null, 2));

  cdp.ws.close();
  if (finalizeCount !== 1 || !afterSubmitText.includes('How do you handle transaction retries?')) {
    process.exitCode = 1;
  }
} catch (err) {
  console.error('[BUILT CHROME ERROR]', err);
  process.exitCode = 1;
} finally {
  chrome.kill('SIGKILL');
  server.close();
  rmSync(profileDir, { recursive: true, force: true });
  process.exit(process.exitCode ?? 0);
}

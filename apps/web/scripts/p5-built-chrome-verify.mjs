/* global console, process, fetch, WebSocket, URL, setTimeout */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { join, extname, resolve, dirname, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(WEB_ROOT, 'dist');
const CHROME_BIN = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const requireLocalVoice = process.argv.includes('--require-local-voice');
if (process.argv.slice(2).some(arg => arg !== '--require-local-voice')) {
  throw new Error('Usage: p5-built-chrome-verify.mjs [--require-local-voice]');
}
const voiceAssetRoot = process.env.ROUNDSET_VOICE_ASSET_DIR
  ? realpathSync(process.env.ROUNDSET_VOICE_ASSET_DIR) : null;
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
let advanceCount = 0;

function snapshotFields() {
  return {
    interviewId,
    status: 'ACTIVE',
    version: finalizeCount + advanceCount + 1,
    publicSequence: finalizeCount + advanceCount + 1,
    serverNow: new Date().toISOString(),
    startedAt,
    effectiveDeadlineAt,
  };
}

function makeSnapshot() {
  const qs = [
    { questionId: 'q1', turnId: 't1', type: 'CONCEPTUAL', text: 'Explain idempotency in HTTP APIs.' },
    { questionId: 'q2', turnId: 't2', type: 'CONCEPTUAL', text: 'How do you handle transaction retries?' },
  ];
  return {
    ...snapshotFields(),
    currentQuestion: finalizeCount > advanceCount ? null : qs[advanceCount] ?? null,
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
        return json(200, { items: [{
          ...snapshotFields(),
          config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design',
            difficulty: 'MEDIUM', mode: requireLocalVoice ? 'VOICE' : 'TEXT', durationMinutes: 15 },
          createdAt: startedAt, overallScore: null,
        }], nextCursor: null });
      }
      if (p === `/api/v1/interviews/${interviewId}` && req.method === 'GET') {
        return json(200, makeSnapshot());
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
          interview: makeSnapshot(),
        });
      }
      if (p.endsWith('/advance') && req.method === 'POST') {
        if (finalizeCount !== advanceCount + 1) { res.writeHead(409); res.end(); return; }
        advanceCount++;
        return json(200, {
          operationReceipt: {
            operationId: `op-adv-${finalizeCount}`,
            committedOutcome: 'NEXT_QUESTION_COMMITTED',
            committedAt: new Date().toISOString(),
          },
          interview: makeSnapshot(),
        });
      }
      res.writeHead(404); res.end();
    });
    return;
  }
  if (p.startsWith('/voice-assets/v1/')) {
    const relativeAsset = p.slice('/voice-assets/v1/'.length);
    const asset = voiceAssetRoot && resolve(voiceAssetRoot, relativeAsset);
    if (requireLocalVoice && asset && asset.startsWith(voiceAssetRoot + sep) &&
        existsSync(asset) && statSync(asset).isFile() && realpathSync(asset) === asset) {
      return serveFile(res, asset);
    }
    res.writeHead(404); res.end();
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
  'about:blank',
], { stdio: ['ignore', 'pipe', 'pipe'] });

let wsEndpoint = '';
let browserStartupError;
chrome.on('error', error => { browserStartupError = error; });
chrome.stderr.on('data', chunk => {
  const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(chunk.toString());
  if (m) wsEndpoint = m[1];
});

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
  for (let i = 0; i < 100 && !wsEndpoint && !browserStartupError && chrome.exitCode === null; i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  if (!wsEndpoint) throw browserStartupError ?? new Error('Chrome failed to start');
  const listUrl = wsEndpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  const targets = await (await fetch(listUrl)).json();
  const pageTarget = targets.find(t => t.type === 'page');
  const cdp = await runCdp(pageTarget.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp.send('Runtime.enable');
  await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.roundsetVoiceEvidence = { blobPlaybackStarted: false, blockedExternalConnections: 0 };
    document.addEventListener('securitypolicyviolation', event => {
      if (event.effectiveDirective === 'connect-src' && /^https?:/.test(event.blockedURI) &&
          new URL(event.blockedURI).origin !== location.origin)
        window.roundsetVoiceEvidence.blockedExternalConnections++;
    });
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () {
      if ((this.currentSrc || this.src).startsWith('blob:')) {
        this.addEventListener('playing', () => { window.roundsetVoiceEvidence.blobPlaybackStarted = true; }, { once: true });
      }
      return play.call(this);
    };
  })()` });
  const origin = `http://127.0.0.1:${port}`;
  await cdp.send('Page.navigate', { url: `${origin}/interview/${interviewId}` });

  async function waitFor(expression, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await cdp.evalJs(expression)) return true;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return false;
  }
  await waitFor(`document.body?.innerText.includes('Explain idempotency in HTTP APIs.')`, 10_000);

  const initialText = await cdp.evalJs(`document.body.innerText`);
  if (!initialText.includes('Explain idempotency in HTTP APIs.')) {
    throw new Error('Built interview page did not render Q1: ' + initialText.slice(0, 300));
  }

  const click = (label) => cdp.evalJs(`(() => {
    const btn = Array.from(document.querySelectorAll('button')).find(
      button => button.textContent?.trim() === ${JSON.stringify(label)});
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  const waitForButton = (label, timeoutMs) => waitFor(
    `[...document.querySelectorAll('button')].some(button =>
      button.textContent?.trim() === ${JSON.stringify(label)} && !button.disabled)`, timeoutMs);
  const opened = requireLocalVoice && await waitForButton('Open voice workspace', 5_000) && await click('Open voice workspace');
  const voiceStarted = opened && await waitForButton('Enable voice', 5_000) && await click('Enable voice');
  if (voiceStarted) {
    await waitFor(`window.roundsetVoiceEvidence.blobPlaybackStarted ||
      [...document.querySelectorAll('[role=status]')].some(element =>
        /Your turn|Voice requires recovery|Voice stopped/.test(element.innerText))`, 90_000);
  }
  const playback = voiceStarted && await cdp.evalJs(`window.roundsetVoiceEvidence.blobPlaybackStarted`);
  if (playback) {
    await waitFor(`!!document.querySelector('textarea:not([disabled])')`, 20_000);
  }

  // Type/edit answer and explicitly submit (either in voice workspace or typed session)
  const submitted = requireLocalVoice && !playback ? { ok: false, reason: 'Local voice playback not observed' } : await cdp.evalJs(`(() => {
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
  if (submitted.ok && !requireLocalVoice) {
    // The typed workspace exposes a separate advance action.
    await waitForButton('Next question', 5_000);
    await click('Next question');
  }
  if (submitted.ok) await waitFor(`document.body.innerText.includes('How do you handle transaction retries?')`, 10_000);

  const afterSubmitText = await cdp.evalJs(`document.body.innerText`);
  const responses = cdp.events
    .filter(e => e.method === 'Network.responseReceived')
    .map(e => ({ url: e.params.response.url, status: e.params.response.status }));
  const successfulAssetPaths = new Set(responses.filter(response =>
    response.status === 200 && response.url.startsWith(origin + '/voice-assets/v1/'))
    .map(response => new URL(response.url).pathname));
  const externalAttempts = cdp.events.filter(event => {
    if (event.method !== 'Network.requestWillBeSent') return false;
    const url = new URL(event.params.request.url);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== origin;
  });
  const blockedExternalConnections = await cdp.evalJs(`window.roundsetVoiceEvidence.blockedExternalConnections`);
  const localVoiceObserved = [...successfulAssetPaths].some(path => path.endsWith('/voices/af_heart.bin'));
  const vadModelObserved = successfulAssetPaths.has('/voice-assets/v1/vad/silero_vad_v6.onnx');
  const vadRuntimeObserved = [...successfulAssetPaths].some(path => path.includes('/ort/vad/') && path.endsWith('.wasm'));
  const report = {
    check: requireLocalVoice ? 'local-voice' : 'typed',
    q1Rendered: initialText.includes('Explain idempotency in HTTP APIs.'),
    integrityMonitoringActive: initialText.includes('Monitoring active.'),
    openedVoiceWorkspace: opened,
    voiceStarted,
    localBlobPlaybackObserved: playback,
    localVoiceObserved, vadModelObserved, vadRuntimeObserved,
    submitted, finalizeCount, advanceCount,
    q2RenderedAfterSubmit: afterSubmitText.includes('How do you handle transaction retries?'),
    externalRequestAttempts: externalAttempts.length,
    blockedExternalConnections,
  };
  console.log(JSON.stringify(report, null, 2));

  cdp.ws.close();
  if (!report.submitted.ok || finalizeCount !== 1 || advanceCount !== 1 || !report.q2RenderedAfterSubmit ||
      report.externalRequestAttempts !== 0 || blockedExternalConnections !== 0 ||
      (requireLocalVoice && (!opened || !voiceStarted || !playback || !localVoiceObserved || !vadModelObserved || !vadRuntimeObserved))) {
    process.exitCode = 1;
  }
} catch (err) {
  console.error('[BUILT CHROME ERROR]', err);
  process.exitCode = 1;
} finally {
  if (chrome.exitCode === null) {
    const exited = new Promise(resolve => chrome.once('exit', resolve));
    chrome.kill('SIGKILL');
    await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
  }
  server.close();
  rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  process.exit(process.exitCode ?? 0);
}

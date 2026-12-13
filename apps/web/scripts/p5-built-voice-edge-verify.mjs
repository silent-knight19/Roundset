/* global console, process, fetch, WebSocket, URL, setTimeout, Buffer */
import { createServer } from 'node:http';
import { readFileSync, existsSync, statSync, realpathSync, mkdtempSync, rmSync } from 'node:fs';
import { join, extname, resolve, dirname, sep } from 'node:path';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as ort from 'onnxruntime-node';

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(WEB_ROOT, 'dist');
const CHROME_BIN = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const voiceAssetRoot = process.env.ROUNDSET_VOICE_ASSET_DIR
  ? realpathSync(process.env.ROUNDSET_VOICE_ASSET_DIR) : null;
const speechWav = process.env.ROUNDSET_SPEECH_WAV || '/tmp/speech-sample.wav';

if (!voiceAssetRoot || !existsSync(speechWav)) {
  throw new Error('Requires ROUNDSET_VOICE_ASSET_DIR and ROUNDSET_SPEECH_WAV');
}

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

let corruptVoiceMode = false;
const interviewId = 'int-built-edge-001';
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
        res.end(JSON.stringify({ data, meta: { requestId: '00000000-0000-4000-8000-000000000002' } }));
      };
      if (p === '/api/v1/auth/refresh') {
        return json(200, {
          accessToken: 'ey.built.edge.token',
          tokenType: 'Bearer',
          expiresInSeconds: 600,
          user: { id: '507f1f77bcf86cd799439011', email: 'built@example.test', displayName: 'Built Candidate', emailVerified: true, role: 'CANDIDATE', accountStatus: 'ACTIVE' },
          session: { id: 'sess-built-edge-1', expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
        });
      }
      if (p === '/api/v1/me/processing-grant') {
        return json(200, {
          version: 1,
          userId: '507f1f77bcf86cd799439011',
          sessionId: 'sess-built-edge-1',
          serverNow: new Date().toISOString(),
          validUntil: new Date(Date.now() + 30_000).toISOString(),
          policyId: 'roundset-account-privacy',
          policyVersion: '2026-12-11-v1',
          consent: { policyId: 'roundset-account-privacy', policyVersion: '2026-12-11-v1', accepted: true },
          availability: { interview: true, evaluation: true, browserSpeechRecognition: true },
        });
      }
      if (p === '/api/v1/interviews' && req.method === 'GET') {
        return json(200, {
          items: [{
            ...snapshotFields(),
            config: { role: 'backend_engineer', track: 'node_ts', topic: 'api_design', difficulty: 'MEDIUM', mode: 'VOICE', durationMinutes: 15 },
            createdAt: startedAt,
            overallScore: null,
          }],
          nextCursor: null,
        });
      }
      if (p === `/api/v1/interviews/${interviewId}` && req.method === 'GET') {
        return json(200, makeSnapshot());
      }
      if (p === `/api/v1/interviews/${interviewId}/integrity`) {
        return json(200, {
          integrity: {
            status: 'MONITORING', epoch: 'epoch-built-edge-1', nextSequence: 1, yellow: 0, red: 0,
            recoveryRequired: false, recoveryReason: null, recoveryDeadlineAt: null, cooldownUntil: null,
            terminated: false, lastDecision: null, serverNow: new Date().toISOString(), version: 1,
          },
        });
      }
      if (p.endsWith('/finalize') && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        if (!parsed.answerText?.trim()) { res.writeHead(400); res.end(); return; }
        finalizeCount++;
        return json(200, {
          operationReceipt: { operationId: `op-fin-${finalizeCount}`, committedOutcome: 'ANSWER_FINALIZED', committedAt: new Date().toISOString() },
          interview: makeSnapshot(),
        });
      }
      if (p.endsWith('/advance') && req.method === 'POST') {
        if (finalizeCount !== advanceCount + 1) { res.writeHead(409); res.end(); return; }
        advanceCount++;
        return json(200, {
          operationReceipt: { operationId: `op-adv-${advanceCount}`, committedOutcome: 'NEXT_QUESTION_COMMITTED', committedAt: new Date().toISOString() },
          interview: makeSnapshot(),
        });
      }
      res.writeHead(404); res.end();
    });
    return;
  }
  if (p.startsWith('/voice-assets/v1/')) {
    if (corruptVoiceMode && p.endsWith('/voices/af_heart.bin')) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(Buffer.from('corrupt-voice-bytes'));
      return;
    }
    const relativeAsset = p.slice('/voice-assets/v1/'.length);
    const asset = resolve(voiceAssetRoot, relativeAsset);
    if (asset.startsWith(voiceAssetRoot + sep) && existsSync(asset) && statSync(asset).isFile() && realpathSync(asset) === asset) {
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
const origin = `http://127.0.0.1:${port}`;

async function launchChrome(extraArgs = []) {
  const profileDir = mkdtempSync(join(tmpdir(), 'roundset-edge-chrome-'));
  const chrome = spawn(CHROME_BIN, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--use-fake-ui-for-media-stream',
    '--use-fake-device-for-media-stream',
    '--no-first-run',
    '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required',
    ...extraArgs,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'] });

  let wsEndpoint = '';
  let startupErr;
  chrome.on('error', err => { startupErr = err; });
  chrome.stderr.on('data', chunk => {
    const m = /DevTools listening on (ws:\/\/[^\s]+)/.exec(chunk.toString());
    if (m) wsEndpoint = m[1];
  });
  for (let i = 0; i < 100 && !wsEndpoint && !startupErr && chrome.exitCode === null; i++) {
    await new Promise(r => setTimeout(r, 100));
  }
  if (!wsEndpoint) throw startupErr ?? new Error('Chrome failed to start');
  const listUrl = wsEndpoint.replace(/^ws:/, 'http:').replace(/\/devtools\/browser\/.*$/, '/json/list');
  const targets = await (await fetch(listUrl)).json();
  const pageTarget = targets.find(t => t.type === 'page');
  const ws = new WebSocket(pageTarget.webSocketDebuggerUrl);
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
  const close = async () => {
    ws.close();
    if (chrome.exitCode === null) {
      const exited = new Promise(resolve => chrome.once('exit', resolve));
      chrome.kill('SIGKILL');
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 2000))]);
    }
    rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { send, evalJs, events, close };
}

async function waitFor(cdp, expr, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdp.evalJs(expr)) return true;
    await new Promise(r => setTimeout(r, 150));
  }
  return false;
}

async function verifySileroSpeechSample(modelPath, wavPath) {
  const wav = readFileSync(wavPath);
  let off = 12;
  while (off < wav.length - 8) {
    const id = wav.toString('ascii', off, off + 4);
    const sz = wav.readUInt32LE(off + 4);
    if (id === 'data') { off += 8; break; }
    off += 8 + sz;
  }
  const samples = new Float32Array((wav.length - off) / 2);
  for (let i = 0; i < samples.length; i++) samples[i] = wav.readInt16LE(off + i * 2) / 32768;
  const session = await ort.InferenceSession.create(modelPath);
  let state = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
  let ctx = new Float32Array(64);
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), [1]);
  let maxSpeechProb = 0;
  let speechFrames = 0;
  let totalFrames = 0;
  for (let i = 0; i + 512 <= samples.length; i += 512) {
    const buf = new Float32Array(64 + 512);
    buf.set(ctx, 0);
    const chunk = samples.subarray(i, i + 512);
    buf.set(chunk, 64);
    ctx = chunk.subarray(512 - 64);
    const out = await session.run({ input: new ort.Tensor('float32', buf, [1, 576]), state, sr });
    const prob = out.output.data[0];
    state = out.stateN;
    totalFrames++;
    if (prob > maxSpeechProb) maxSpeechProb = prob;
    if (prob >= 0.55) speechFrames++;
  }
  let silState = new ort.Tensor('float32', new Float32Array(2 * 1 * 128), [2, 1, 128]);
  let maxSilenceProb = 0;
  const sil = new Float32Array(64 + 512);
  for (let f = 0; f < 10; f++) {
    const out = await session.run({ input: new ort.Tensor('float32', sil, [1, 576]), state: silState, sr });
    silState = out.stateN;
    if (out.output.data[0] > maxSilenceProb) maxSilenceProb = out.output.data[0];
  }
  await session.release();
  return {
    totalFrames,
    speechFrames,
    maxSpeechProb: Number(maxSpeechProb.toFixed(4)),
    maxSilenceProb: Number(maxSilenceProb.toFixed(4)),
    sileroDetectedSpeech: speechFrames > 0 && maxSpeechProb >= 0.55 && maxSilenceProb < 0.1,
  };
}

try {
  // 1. Prove Silero v6 ONNX detects the known speech sample vs silence
  const sileroResult = await verifySileroSpeechSample(
    join(voiceAssetRoot, 'vad/silero_vad_v6.onnx'),
    speechWav,
  );

  // 2. Navigation cleanup in built Chrome with fake mic stream
  corruptVoiceMode = false;
  const cdp1 = await launchChrome([`--use-file-for-fake-audio-capture=${speechWav}`]);
  await cdp1.send('Page.enable');
  await cdp1.send('Network.enable');
  await cdp1.send('Runtime.enable');
  await cdp1.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__edgeObs = { tracks: [] };
    const origGUM = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const stream = await origGUM(c);
      window.__edgeObs.tracks.push(...stream.getTracks());
      return stream;
    };
  })()` });
  await cdp1.send('Page.navigate', { url: `${origin}/interview/${interviewId}` });
  await waitFor(cdp1, `document.body?.innerText.includes('Explain idempotency in HTTP APIs.')`, 10_000);
  await waitFor(cdp1, `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Open voice workspace' && !b.disabled)`, 5_000);
  await cdp1.evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Open voice workspace')?.click()`);
  await waitFor(cdp1, `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Enable voice' && !b.disabled)`, 5_000);
  await cdp1.evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Enable voice')?.click()`);

  const micActiveInBuiltChrome = await waitFor(cdp1, `
    document.body.innerText.includes('Microphone active') ||
    document.body.innerText.includes('Your turn')
  `, 90_000);

  // Navigate away cleanly to dashboard and verify media tracks stopped
  await cdp1.evalJs(`window.history.pushState({}, '', '/dashboard'); window.dispatchEvent(new PopStateEvent('popstate'));`);
  await new Promise(r => setTimeout(r, 800));
  const trackStates = await cdp1.evalJs(`window.__edgeObs.tracks.map(t => ({ kind: t.kind, readyState: t.readyState }))`);
  const allTracksEnded = Array.isArray(trackStates) && trackStates.length > 0 && trackStates.every(t => t.readyState === 'ended');
  await cdp1.close();

  // 2. Corrupt local voice asset -> fails closed, typed fallback usable
  corruptVoiceMode = true;
  finalizeCount = 0;
  advanceCount = 0;
  const cdp2 = await launchChrome();
  await cdp2.send('Page.enable');
  await cdp2.send('Network.enable');
  await cdp2.send('Runtime.enable');
  await cdp2.send('Page.navigate', { url: `${origin}/interview/${interviewId}` });
  await waitFor(cdp2, `document.body?.innerText.includes('Explain idempotency in HTTP APIs.')`, 10_000);
  await waitFor(cdp2, `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Open voice workspace' && !b.disabled)`, 5_000);
  await cdp2.evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Open voice workspace')?.click()`);
  await waitFor(cdp2, `[...document.querySelectorAll('button')].some(b => b.textContent?.trim() === 'Enable voice' && !b.disabled)`, 5_000);
  await cdp2.evalJs(`[...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Enable voice')?.click()`);

  const corruptHandled = await waitFor(cdp2, `
    document.body.innerText.includes('Corrupt local voice asset') ||
    document.body.innerText.includes('Your turn') ||
    document.body.innerText.includes('Voice requires recovery')
  `, 60_000);
  const typedFallbackReady = await waitFor(cdp2, `!!document.querySelector('textarea:not([disabled])')`, 10_000);
  const submittedFallback = typedFallbackReady && await cdp2.evalJs(`(() => {
    const ta = document.querySelector('textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, 'Fallback typed answer after corrupt voice asset.');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    const btn = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Done answering') || b.textContent?.includes('Submit answer'));
    if (!btn || btn.disabled) return false;
    btn.click();
    return true;
  })()`);
  const q2AfterCorrupt = submittedFallback && await waitFor(cdp2, `document.body.innerText.includes('How do you handle transaction retries?')`, 10_000);
  const externalAttempts2 = cdp2.events.filter(e => {
    if (e.method !== 'Network.requestWillBeSent') return false;
    const u = new URL(e.params.request.url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.origin !== origin;
  }).length;
  await cdp2.close();

  const report = {
    sileroResult,
    micActiveInBuiltChrome,
    trackStates,
    allTracksEnded,
    corruptHandled,
    typedFallbackReady,
    submittedFallback,
    q2AfterCorrupt,
    externalAttempts2,
  };
  console.log(JSON.stringify(report, null, 2));
  if (!sileroResult.sileroDetectedSpeech || !micActiveInBuiltChrome || !allTracksEnded || !corruptHandled || !typedFallbackReady || !submittedFallback || !q2AfterCorrupt || externalAttempts2 !== 0) {
    process.exitCode = 1;
  }
} finally {
  server.close();
}

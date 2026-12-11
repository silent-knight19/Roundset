/* global console, process, WebSocket, setTimeout, clearTimeout */
import { build } from 'vite';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const temp = await mkdtemp(join(tmpdir(), 'roundset-p8-rehearsal-'));
const dist = join(temp, 'dist');
const buildOnly = process.argv.includes('--build-only');
const chrome = process.env.ROUNDSET_CHROME_BIN;
const csp = "default-src 'none'; script-src 'self'; worker-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
let child, server, socket;
const wait = ms => new Promise(r => setTimeout(r, ms));
const assets = new Map();
async function inventory(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await inventory(path);
    else if (entry.isFile()) assets.set('/' + relative(dist, path).split('\\').join('/'), path);
    else throw Error('Unexpected rehearsal build entry');
  }
}
const mime = p => p.endsWith('.html') ? 'text/html; charset=utf-8' :
  /\.(m?js)$/.test(p) ? 'text/javascript; charset=utf-8' :
  p.endsWith('.wasm') ? 'application/wasm' : 'application/octet-stream';
try {
  // Separate temporary output; never change Vite application entry points,
  // production dist, CSP or router. No development server or API proxy.
  await build({ root: web, configFile: false, publicDir: false, mode: 'production', logLevel: 'warn',
    build: { outDir: dist, emptyOutDir: true, assetsInlineLimit: 0, modulePreload: { polyfill: false },
      rollupOptions: { input: resolve(web, 'rehearsals/p8-resume/index.html') } } });
  await inventory(dist);
  const page = '/rehearsals/p8-resume/index.html';
  if (!assets.has(page) || ![...assets.keys()].some(p => /pdf\.worker.*\.m?js$/.test(p)) ||
      ![...assets.keys()].some(p => /resumeDocx\.worker.*\.m?js$/.test(p)))
    throw Error('Missing bundled native parser worker');
  if (buildOnly) {
    console.log('ROUNDSET_P8_BROWSER_BUILD=' + JSON.stringify({ passed: true, assets: assets.size }));
  } else {
    if (!chrome || !chrome.startsWith('/')) throw Error('Set ROUNDSET_CHROME_BIN to an installed trusted Chrome/Chromium absolute path');
    server = createServer(async (req, res) => {
      const file = req.method === 'GET' && req.url ? assets.get(req.url) : undefined;
      const headers = { 'Content-Security-Policy': csp, 'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin' };
      if (!file) { res.writeHead(404, headers); res.end(); return; }
      try { const bytes = await readFile(file); res.writeHead(200, { ...headers, 'Content-Type': mime(file) }); res.end(bytes); }
      catch { res.writeHead(500, headers); res.end(); }
    });
    await new Promise((ok, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', ok); });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const profile = join(temp, 'chrome-profile');
    // Preserve Chrome sandbox. No --no-sandbox, no CSP bypass, no user profile,
    // credentials, extensions or external browsing.
    child = spawn(chrome, ['--headless=new', '--no-first-run', '--no-default-browser-check',
      '--disable-background-networking', '--disable-sync', '--remote-debugging-address=127.0.0.1',
      '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'],
      { stdio: 'ignore' });
    let exited = false;
    child.once('error', () => { exited = true; });
    child.once('exit', () => { exited = true; });
    let port, browserPath;
    for (let i = 0; i < 100 && !exited; i++) {
      try { [port, browserPath] = (await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).trim().split('\n'); break; }
      catch { await wait(100); }
    }
    if (!port || !/^[0-9]+$/.test(port) || !/^\/devtools\/browser\/[a-zA-Z0-9-]+$/.test(browserPath ?? ''))
      throw Error('Isolated Chrome startup failed');
    socket = new WebSocket('ws://127.0.0.1:' + port + browserPath);
    await new Promise((ok, fail) => {
      const timeout = setTimeout(() => fail(Error('Chrome connection timeout')), 5000);
      socket.addEventListener('open', () => { clearTimeout(timeout); ok(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timeout); fail(Error('Chrome connection failed')); }, { once: true });
    });
    const pending = new Map();
    let next = 0, externalRequests = 0;
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.id) {
        const callback = pending.get(message.id);
        if (callback) { pending.delete(message.id); callback(message); }
      } else if (message.method === 'Network.requestWillBeSent') {
        const url = message.params?.request?.url;
        if (typeof url === 'string' && !url.startsWith(origin + '/') && url !== 'about:blank') externalRequests++;
      }
    });
    const send = (method, params = {}, sessionId) => new Promise((ok, fail) => {
      const id = ++next;
      const timeout = setTimeout(() => { pending.delete(id); fail(Error('Chrome command timed out')); }, 10000);
      pending.set(id, message => { clearTimeout(timeout); if (message.error) fail(Error('Chrome command failed')); else ok(message.result); });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Network.enable', {}, sessionId);
    await send('Page.enable', {}, sessionId);
    await send('Page.navigate', { url: origin + page }, sessionId);
    let evidence;
    const deadline = Date.now() + 140000;
    while (Date.now() < deadline && !exited) {
      const result = await send('Runtime.evaluate', { expression: "document.getElementById('result')?.textContent", returnByValue: true }, sessionId);
      const value = result?.result?.value;
      if (typeof value === 'string' && value.startsWith('{')) { evidence = JSON.parse(value); break; }
      await wait(200);
    }
    if (!evidence || evidence.marker !== 'ROUNDSET_P8_SYNTHETIC_REHEARSAL_ONLY') throw Error('No browser evidence');
    console.log('ROUNDSET_P8_BROWSER=' + JSON.stringify({ ...evidence, externalPageRequests: externalRequests }));
    if (!evidence.passed || evidence.cases?.length !== 14 || externalRequests !== 0) throw Error('Browser rehearsal failed');
  }
} finally {
  socket?.close();
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    for (let i = 0; i < 20 && child.exitCode === null && child.signalCode === null; i++) await wait(100);
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
  if (server) await new Promise(ok => { server.closeAllConnections(); server.close(ok); });
  await rm(temp, { recursive: true, force: true });
}

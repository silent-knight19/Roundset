/* global console, process */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distRoot = path.join(webRoot, 'dist');
const distAssets = path.join(distRoot, 'assets');
const forbidden = [
  'dev/voice-lab', 'VoiceLabPage', 'Welcome to your practice interview.',
  'ROUNDSET_P8_SYNTHETIC_REHEARSAL_ONLY',
  'cdn.jsdelivr.net/npm/@ricky0123/vad-web',
  'cdn.jsdelivr.net/npm/onnxruntime-web',
];
// Exact content-addressed native runtime asset from p5-voice-asset-inventory-candidate.json.
const APPROVED_WASM_PATTERN = /^assets\/ort-wasm-simd-threaded\.jsep-[A-Za-z0-9_-]+\.wasm$/;
const APPROVED_KOKORO_JSEP_WASM = {
  bytes: 21596019,
  sha256: 'c46655e8a94afc45338d4cb2b840475f88e5012d524509916e505079c00bfa39',
};

function fail(message) { throw new Error(message); }
function walk(dir) {
  const result = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) fail('Unexpected symbolic link in production output');
    if (entry.isDirectory()) result.push(...walk(file));
    else if (entry.isFile()) result.push(file);
    else fail('Unexpected nonregular production output');
  }
  return result;
}
try {
  if (!fs.existsSync(distAssets)) fail('Production build assets missing. Run npm run build.');
  if (fs.lstatSync(distRoot).isSymbolicLink() || fs.lstatSync(distAssets).isSymbolicLink()) fail('Unexpected output root link');
  const files = walk(distRoot);
  const chunks = files.filter(file => /\.(js|mjs|cjs)$/i.test(file));
  if (!chunks.some(file => file.startsWith(distAssets + path.sep))) fail('No JS bundle chunks found');
  for (const file of files) {
    const rel = path.relative(distRoot, file).split(path.sep).join('/');
    if (/\.(onnx|ort|bin)$/i.test(file) || /(?:^|[\\/])voice-assets(?:[\\/]|$)/i.test(file)) {
      fail('Unapproved native runtime asset: ' + rel);
    }
    if (/\.wasm$/i.test(file)) {
      if (!APPROVED_WASM_PATTERN.test(rel)) {
        fail('Unapproved native runtime asset: ' + rel);
      }
      const data = fs.readFileSync(file);
      const digest = createHash('sha256').update(data).digest('hex');
      if (data.length !== APPROVED_KOKORO_JSEP_WASM.bytes || digest !== APPROVED_KOKORO_JSEP_WASM.sha256) {
        fail('Unapproved WASM digest or size: ' + rel);
      }
    }
  }
  for (const file of chunks) {
    const content = fs.readFileSync(file, 'utf8');
    for (const marker of forbidden) if (content.includes(marker)) fail('Forbidden laboratory or remote runtime marker in ' + path.relative(distRoot, file));
  }
  const source = fs.readFileSync(path.join(webRoot, 'src', 'pages', 'InterviewPage.tsx'), 'utf8');
  if (source.includes('dev/voice-lab') || source.includes('VoiceLabPage')) fail('Interview route references voice lab');
  console.log('[PASS] Production bundle isolation verified. Checked ' + files.length + ' files recursively.');
} catch (error) {
  console.error('[FAIL] ' + (error instanceof Error ? error.message : 'Bundle isolation check failed'));
  process.exit(1);
}

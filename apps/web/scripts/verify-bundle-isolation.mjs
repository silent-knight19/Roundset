/* global console, process */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const distRoot = path.join(webRoot, 'dist');
const distAssets = path.join(distRoot, 'assets');
const forbidden = [
  'dev/voice-lab', 'VoiceLabPage', 'Welcome to your practice interview.',
  'ROUNDSET_P8_SYNTHETIC_REHEARSAL_ONLY', 'roundset-resume-pdf', 'roundset-resume-docx', 'Resume document (PDF or DOCX, 2 MiB maximum)',
  'onnx-community/Kokoro-82M-v1.0-ONNX',
  'cdn.jsdelivr.net/npm/@ricky0123/vad-web',
  'cdn.jsdelivr.net/npm/onnxruntime-web',
];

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
    // Native asset permission remains empty until an exact owner-accepted,
    // content-addressed inventory is available. No wildcard WASM exceptions.
    if (/\.(wasm|onnx|ort|bin)$/i.test(file) || /(?:^|[\\/])voice-assets(?:[\\/]|$)/i.test(file)) {
      fail('Unapproved native runtime asset: ' + path.relative(distRoot, file));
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

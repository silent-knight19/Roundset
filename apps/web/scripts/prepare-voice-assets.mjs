/* global console, process, Buffer */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync, lstatSync, realpathSync, mkdirSync, copyFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';
const REV = '1939ad2a8e416c0acfeecc08a694d14ef25f2231';
const MODEL_FILES = [
  'README.md', 'config.json', 'tokenizer.json', 'tokenizer_config.json',
  'onnx/model.onnx', 'onnx/model_quantized.onnx',
  'voices/af_heart.bin', 'voices/af_bella.bin', 'voices/am_michael.bin',
];
const PINS = [
  ['node_modules/@ricky0123/vad-web', '0.0.31', 'sha512-ePVq8TvB21sdHSxVMZOEIf9JVa7MAYpaIaNXeGgsPOiMCN8xbPCdF2LS5aYj7VRR3ZxzutedgV9ZplV65IA1Fg==', 'vad'],
  ['node_modules/onnxruntime-web', '1.22.0', 'sha512-Ud/+EBo6mhuaQWt/OjaOk0iNWjXqJoeeMFr6xQEERZdIZH2OWpGzuujz7lfuOBjUa6TEE/sc4nb7Da5dNL34fg==', 'ort/vad'],
  ['node_modules/@huggingface/transformers/node_modules/onnxruntime-web', '1.22.0-dev.20250409-89f8206ba4', "sha512-0uS76OPgH0hWCPrFKlL8kYVV7ckM7t/36HfbgoFw6Nd0CZVVbQC4PkrR8mBX8LtNUFZO25IQBqV2Hx2ho3FlbQ==", 'ort/kokoro'],
];
export const sha256 = data => createHash('sha256').update(data).digest('hex');
export function parseLfsPointer(data) {
  const match = /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\noid sha256:([a-f0-9]{64})\r?\nsize (\d+)\r?\n?$/.exec(data.toString('utf8'));
  if (!match) return null;
  const size = Number(match[2]);
  if (!Number.isSafeInteger(size) || size <= 0) throw Error('Invalid LFS size');
  return { sha256: match[1], bytes: size };
}
export function safeRelative(name) {
  if (typeof name !== 'string' || !name || !/^[A-Za-z0-9_./-]+$/.test(name) ||
      name.split('/').some(x => !x || x === '.' || x === '..') || isAbsolute(name)) throw Error('Unsafe asset path');
  return name;
}
function within(root, name) {
  const file = resolve(root, safeRelative(name));
  if (!file.startsWith(root + sep)) throw Error('Asset path escapes root');
  return file;
}
function regular(root, name) {
  const file = within(root, name);
  if (!lstatSync(file).isFile() || realpathSync(file) !== file) throw Error('Asset must be a regular, non-symlink file: ' + name);
  return file;
}
function bytes(file) {
  const data = readFileSync(file);
  return { bytes: data.length, sha256: sha256(data) };
}
function git(hf, args) {
  return execFileSync('git', ['--no-replace-objects', '-C', hf, ...args], { maxBuffer: 8 * 1024 * 1024 });
}
function collectNpm(add) {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  for (const [pkg, version, integrity, dest] of PINS) {
    const entry = lock.packages?.[pkg];
    if (!entry || entry.version !== version || entry.integrity !== integrity || !entry.resolved?.startsWith('https://registry.npmjs.org/')) throw Error('Unexpected locked package: ' + pkg);
    const root = realpathSync(join(ROOT, pkg));
    const meta = JSON.parse(readFileSync(regular(root, 'package.json'), 'utf8'));
    if (meta.version !== version) throw Error('Installed package mismatch: ' + pkg);
    const origin = { source: entry.resolved, revision: version, packageIntegrity: integrity, declaredPackageLicense: meta.license,
      runtimeConsumer: dest === 'ort/kokoro' ? 'transformers@3.8.1' : '@ricky0123/vad-web@0.0.31' };
    const names = dest === 'vad' ? ['silero_vad_v6.onnx', 'vad.worklet.bundle.min.js'] :
      readdirSync(join(root, 'dist')).filter(n => /^ort-wasm-[A-Za-z0-9_.-]+\.(wasm|mjs)$/.test(n)).sort();
    if (dest !== 'vad') {
      if (!names.includes('ort-wasm-simd-threaded.wasm') || !names.includes('ort-wasm-simd-threaded.mjs')) throw Error('Missing matching ORT runtime: ' + pkg);
      for (const name of names.filter(n => n.endsWith('.wasm'))) {
        if (!names.includes(name.replace(/\.wasm$/, '.mjs'))) throw Error('Missing ORT JS pair: ' + name);
      }
    }
    for (const name of names) add(dest + '/' + name, regular(root, 'dist/' + name), { ...origin, sourceFile: 'dist/' + name,
      declaredAssetLicense: name === 'silero_vad_v6.onnx' ? 'MIT (upstream Silero; review packaged notice)' : meta.license });
  }
}
/** Reviewable npm asset inventory from this exact installed lock graph. */
export function npmAssetInventory() {
  const assets = [];
  collectNpm((path, file, origin) => assets.push({ path, ...bytes(file), ...origin }));
  return assets.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}
function collect(hfArg) {
  const hf = realpathSync(hfArg);
  if (git(hf, ['rev-parse', 'HEAD']).toString().trim() !== REV) throw Error('Wrong model revision');
  if (git(hf, ['remote', 'get-url', 'origin']).toString().trim() !== 'https://huggingface.co/' + MODEL) throw Error('Wrong model origin');
  const files = new Map();
  function add(name, file, origin, expected) {
    const actual = bytes(file);
    if (expected && (expected.bytes !== actual.bytes || expected.sha256 !== actual.sha256)) throw Error('Asset digest mismatch: ' + name);
    if (files.has(name)) throw Error('Duplicate asset path');
    files.set(name, { file, record: { path: name, ...actual, ...origin } });
  }
  for (const name of MODEL_FILES) {
    const blob = git(hf, ['show', REV + ':' + name]);
    const pointer = parseLfsPointer(blob);
    if ((name.endsWith('.onnx') || name.endsWith('.bin')) && !pointer) throw Error('Expected pinned LFS pointer: ' + name);
    const expected = pointer ?? { bytes: blob.length, sha256: sha256(blob) };
    add('kokoro/' + MODEL + '/' + name, regular(hf, name), { source: 'https://huggingface.co/' + MODEL + '/blob/' + REV + '/' + name, revision: REV, declaredLicense: 'Apache-2.0', runtimeConsumer: 'kokoro-js@1.2.1 / transformers@3.8.1' }, expected);
  }
  collectNpm(add);
  const manifest = { schema: 'RoundsetVoiceAssets.v1', modelRevision: REV, servingPrefix: '/voice-assets/v1/',
    assets: [...files.values()].map(x => x.record).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0) };
  return { files, encoded: JSON.stringify(manifest, null, 2) + '\n' };
}
function externalNew(out) {
  const target = resolve(out), parent = realpathSync(dirname(target));
  const actual = join(parent, relative(dirname(target), target));
  const rel = relative(realpathSync(ROOT), actual);
  if (!rel || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))) throw Error('Staging must be outside repository');
  if (existsSync(actual)) throw Error('Staging directory already exists');
  return actual;
}
function approve(encoded, path, digest) {
  if (!/^[a-f0-9]{64}$/.test(digest)) throw Error('Reviewed manifest SHA-256 required');
  const reviewed = readFileSync(path);
  if (sha256(reviewed) !== digest || !reviewed.equals(Buffer.from(encoded))) throw Error('Reviewed manifest does not match current verified sources');
}
function verifyTree(root, files) {
  const seen = [];
  function walk(dir, prefix = '') {
    for (const name of readdirSync(dir)) {
      const rel = prefix + name;
      const full = within(root, rel);
      const info = lstatSync(full);
      if (info.isDirectory()) walk(full, rel + '/');
      else {
        const expected = files.get(rel)?.record;
        if (!expected || !info.isFile() || realpathSync(full) !== full) throw Error('Unexpected staged file: ' + rel);
        const actual = bytes(full);
        if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) throw Error('Staged asset mismatch: ' + rel);
        seen.push(rel);
      }
    }
  }
  if (!statSync(root).isDirectory()) throw Error('Not a directory');
  walk(root);
  if (seen.length !== files.size) throw Error('Incomplete asset tree');
}
function main() {
  const [mode, hf, manifest, digest, out] = process.argv.slice(2);
  if (mode === 'npm-inventory') { process.stdout.write(JSON.stringify(npmAssetInventory(), null, 2) + '\n'); return; }
  if (!['inventory', 'provision', 'verify'].includes(mode) || !hf || (mode !== 'inventory' && (!manifest || !digest || !out))) {
    throw Error('Usage: prepare-voice-assets.mjs inventory <model-checkout> | provision/verify <model-checkout> <reviewed-manifest> <sha256> <external-dir>');
  }
  const { files, encoded } = collect(hf);
  if (mode === 'inventory') { process.stdout.write(encoded); return; }
  approve(encoded, manifest, digest);
  if (mode === 'verify') { verifyTree(realpathSync(out), files); console.log('Verified approved asset tree'); return; }
  const target = externalNew(out);
  const tmp = target + '.staging-' + process.pid;
  mkdirSync(tmp);
  try {
    for (const [name, item] of files) {
      const file = within(tmp, name);
      mkdirSync(dirname(file), { recursive: true });
      copyFileSync(item.file, file);
    }
    verifyTree(tmp, files);
    if (existsSync(target)) throw Error('Target appeared during staging');
    renameSync(tmp, target);
  } catch (error) { rmSync(tmp, { recursive: true, force: true }); throw error; }
  console.log('Verified staged assets; no deployment or activation performed');
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

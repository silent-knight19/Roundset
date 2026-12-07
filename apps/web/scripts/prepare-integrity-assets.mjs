/* global console, process */
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, lstatSync, realpathSync, mkdirSync, copyFileSync, renameSync, rmSync, existsSync } from 'node:fs';
import { dirname, resolve, relative, isAbsolute, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const MEDIAPIPE_PKG = 'node_modules/@mediapipe/tasks-vision';
const MEDIAPIPE_VERSION = '1.3.0';
const MEDIAPIPE_INTEGRITY = 'sha512-o6WLaHNBATRfbPJxK/gtsE8qpl4FWyyXNnDBERwRWymZ7Ep+/IcDdvj9hq0OYxotTgW1g8c2HCPRJwkFRVD1qA==';

export const BLAZEFACE_MODEL = Object.freeze({
  path: 'blaze_face_short_range.tflite',
  source: 'https://storage.googleapis.com/mediapipe-models/face_detector/blaze_face_short_range/float16/1/blaze_face_short_range.tflite',
  bytes: 229746,
  sha256: 'b4578f35940bf5a1a655214a1cce5cab13eba73c1297cd78e1a04c2380b0152f',
  declaredLicense: 'Apache-2.0',
  runtimeConsumer: `@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`,
});

export const sha256 = data => createHash('sha256').update(data).digest('hex');

export function safeRelative(name) {
  if (typeof name !== 'string' || !name || !/^[A-Za-z0-9_./-]+$/.test(name) ||
      name.split('/').some(x => !x || x === '.' || x === '..') || isAbsolute(name)) {
    throw Error('Unsafe asset path');
  }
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

export function npmIntegrityAssetInventory() {
  const lock = JSON.parse(readFileSync(join(ROOT, 'package-lock.json'), 'utf8'));
  const entry = lock.packages?.[MEDIAPIPE_PKG];
  if (!entry || entry.version !== MEDIAPIPE_VERSION || entry.integrity !== MEDIAPIPE_INTEGRITY ||
      !entry.resolved?.startsWith('https://registry.npmjs.org/')) {
    throw Error('Unexpected locked package: ' + MEDIAPIPE_PKG);
  }
  const root = realpathSync(join(ROOT, MEDIAPIPE_PKG));
  const meta = JSON.parse(readFileSync(regular(root, 'package.json'), 'utf8'));
  if (meta.version !== MEDIAPIPE_VERSION) throw Error('Installed package mismatch: ' + MEDIAPIPE_PKG);
  const wasmNames = readdirSync(join(root, 'wasm'))
    .filter(n => /^vision_wasm(?:_module)?_internal\.(js|wasm)$/.test(n))
    .sort();
  if (!wasmNames.includes('vision_wasm_internal.wasm') || !wasmNames.includes('vision_wasm_internal.js')) {
    throw Error('Missing required MediaPipe WASM runtime files');
  }
  return wasmNames.map(name => {
    const file = regular(root, 'wasm/' + name);
    return {
      path: 'wasm/' + name,
      file,
      ...bytes(file),
      source: entry.resolved,
      revision: MEDIAPIPE_VERSION,
      packageIntegrity: MEDIAPIPE_INTEGRITY,
      declaredPackageLicense: meta.license,
      sourceFile: 'wasm/' + name,
      runtimeConsumer: `@mediapipe/tasks-vision@${MEDIAPIPE_VERSION}`,
    };
  });
}

function collect(modelFileArg) {
  const files = new Map();
  for (const item of npmIntegrityAssetInventory()) {
    const { file, ...record } = item;
    files.set(item.path, { file, record });
  }
  const modelFile = realpathSync(modelFileArg);
  if (!lstatSync(modelFile).isFile()) throw Error('Model file must be a regular file');
  const actual = bytes(modelFile);
  if (actual.bytes !== BLAZEFACE_MODEL.bytes || actual.sha256 !== BLAZEFACE_MODEL.sha256) {
    throw Error('BlazeFace model digest mismatch');
  }
  files.set(BLAZEFACE_MODEL.path, {
    file: modelFile,
    record: {
      path: BLAZEFACE_MODEL.path,
      ...actual,
      source: BLAZEFACE_MODEL.source,
      declaredLicense: BLAZEFACE_MODEL.declaredLicense,
      runtimeConsumer: BLAZEFACE_MODEL.runtimeConsumer,
    },
  });
  const manifest = {
    schema: 'RoundsetIntegrityAssets.v1',
    servingPrefix: '/integrity-assets/v1/',
    assets: [...files.values()].map(x => x.record).sort((a, b) => String(a.path) < String(b.path) ? -1 : 1),
  };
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
  const [mode, modelPath, out] = process.argv.slice(2);
  if (mode === 'npm-inventory') {
    process.stdout.write(JSON.stringify(npmIntegrityAssetInventory().map(item => {
      const copy = { ...item };
      delete copy.file;
      return copy;
    }), null, 2) + '\n');
    return;
  }
  if (!['inventory', 'provision', 'verify'].includes(mode ?? '') || !modelPath || (mode !== 'inventory' && !out)) {
    throw Error('Usage: prepare-integrity-assets.mjs npm-inventory | inventory <model-file> | provision/verify <model-file> <external-dir>');
  }
  const { files, encoded } = collect(modelPath);
  if (mode === 'inventory') { process.stdout.write(encoded); return; }
  if (mode === 'verify') { verifyTree(realpathSync(out), files); console.log('Verified approved integrity asset tree'); return; }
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
  console.log('Verified staged integrity assets');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(); } catch (error) { console.error(error.message); process.exitCode = 1; }
}

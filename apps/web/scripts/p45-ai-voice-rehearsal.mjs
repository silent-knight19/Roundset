/* global console, process */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const run = promisify(execFile);
const [checkout, reviewedManifest, digest, staged] = process.argv.slice(2);
if (process.env.ROUNDSET_P45_REHEARSAL_ENABLED !== 'true' ||
    process.env.ROUNDSET_GROQ_SYNTHETIC_ENABLED !== 'true' ||
    process.env.ROUNDSET_GROQ_BENCHMARK_ENABLED !== 'true' ||
    process.env.ROUNDSET_GROQ_PRIVATE_ENABLED === 'true' ||
    !checkout || !reviewedManifest || !/^[a-f0-9]{64}$/.test(digest ?? '') || !staged) {
  throw Error('Explicit synthetic rehearsal, reviewed asset manifest and staged tree required');
}
const temp = await mkdtemp(join(tmpdir(), 'roundset-p45-'));
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'SYSTEMROOT', 'LANG', 'LC_ALL'].includes(key)));
const common = { cwd: root, maxBuffer: 1024 * 1024, timeout: 180000 };
const cli = 'apps/api/src/modules/ai/providers/syntheticBenchmarkCli.ts';
try {
  await run(process.execPath, ['apps/web/scripts/prepare-voice-assets.mjs', 'verify',
    resolve(checkout), resolve(reviewedManifest), digest, resolve(staged)], { ...common, env: cleanEnv });
  const lifecycle = await run(process.execPath, ['--import', 'tsx', cli, '--voice-handoff'], common);
  const data = JSON.parse(lifecycle.stdout);
  if (data.failures !== 0 || data.requestedCases !== 4 || data.attemptedDispatches !== 4 ||
      data.knownUsageSampleSize !== 4 || !data.voiceHandoff) throw Error('Synthetic lifecycle evidence incomplete');
  const handoff = join(temp, 'handoff.json');
  await writeFile(handoff, JSON.stringify(data.voiceHandoff), { mode: 0o600, flag: 'wx' });
  const native = await run(process.execPath, ['apps/web/scripts/p5-native-kokoro-smoke.mjs',
    join(resolve(staged), 'kokoro/onnx-community/Kokoro-82M-v1.0-ONNX'), handoff],
    { ...common, env: cleanEnv });
  const line = native.stdout.split('\n').find(l => l.startsWith('ROUNDSET_P5_NATIVE_CPU='));
  if (!line) throw Error('Native voice evidence missing');
  const voice = JSON.parse(line.slice('ROUNDSET_P5_NATIVE_CPU='.length));
  if (voice.syntheticHandoff !== true || voice.timings?.length !== 3 ||
      !voice.timings.every(t => Number.isFinite(t.elapsedMs) && t.elapsedMs >= 0 && t.wavBytes >= 1024))
    throw Error('Native voice evidence invalid');
  const qualityRun = await run(process.execPath, ['--import', 'tsx', cli, '--quality'], common);
  const quality = JSON.parse(qualityRun.stdout);
  if (quality.failures !== 0 || quality.requestedCases !== 5 || quality.attemptedDispatches !== 5 ||
      quality.knownUsageSampleSize !== 5) throw Error('Synthetic quality evidence incomplete');
  // No transcripts, provider wire bodies, credentials or audio files emitted.
  console.log('ROUNDSET_P45=' + JSON.stringify({ passed: true, scope: 'SYNTHETIC_GROQ_AND_NATIVE_CPU_ONLY',
    lifecycle: data.results, voice, quality: quality.results }));
} catch {
  console.error('ROUNDSET_P45_FAILED: verify asset, provider budget, quality and native CPU prerequisites; no retries performed');
  process.exitCode = 1;
} finally { await rm(temp, { recursive: true, force: true }); }

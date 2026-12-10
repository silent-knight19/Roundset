/* global console, process, Buffer */
import { resolve } from 'node:path';
import { existsSync, realpathSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

// Synthetic native CPU smoke only; not an actual browser or interview.
// The runner must already have entered an isolated network namespace.
const [checkout] = process.argv.slice(2);
if (!checkout || !existsSync(resolve(checkout, 'onnx/model_quantized.onnx'))) throw Error('Missing pinned model checkout');
const model = realpathSync(checkout);
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = '/';
env.useFSCache = false;
env.useBrowserCache = false;
const cold = performance.now();
const tts = await KokoroTTS.from_pretrained(model, { device: 'cpu', dtype: 'q8' });
const initializedMs = Math.round(performance.now() - cold);
const timings = [];
for (const text of ['This is a synthetic voice validation sentence.', 'Explain the purpose of a queue.']) {
  const started = performance.now();
  const audio = await tts.generate(text, { voice: 'af_heart' });
  const bytes = Buffer.from(await audio.toBlob().arrayBuffer());
  if (bytes.length < 1024 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw Error('Native Kokoro did not return a valid nonempty WAV container');
  }
  timings.push({ elapsedMs: Math.round(performance.now() - started), wavBytes: bytes.length });
}
console.log('ROUNDSET_P5_NATIVE_CPU=' + JSON.stringify({ initializedMs, timings, rssBytes: process.memoryUsage().rss }));

/* global console, process, Buffer */
import { resolve } from 'node:path';
import { existsSync, realpathSync, readFileSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { KokoroTTS } from 'kokoro-js';
import { env } from '@huggingface/transformers';

// Synthetic native CPU smoke only; not an actual browser or interview.
// The runner must already have entered an isolated network namespace.
const [checkout, handoffPath] = process.argv.slice(2);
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
const expected = [
  { case: 'QUESTION', text: 'How would you make a retried API mutation idempotent?' },
  { case: 'FOLLOW_UP', text: 'What happens when the same key is reused with a different payload?' },
  { case: 'NEXT_QUESTION', text: 'How would you validate input at an API boundary?' },
];
let texts = ['This is a synthetic voice validation sentence.', 'Explain the purpose of a queue.'];
if (handoffPath) {
  if (statSync(handoffPath).size > 65536) throw Error('Oversized synthetic handoff');
  const handoff = JSON.parse(readFileSync(handoffPath, 'utf8'));
  if (handoff?.schemaVersion !== 'SyntheticGroqVoiceHandoff.v1' || handoff.modelId !== 'qwen/qwen3.8-27b' ||
      !Array.isArray(handoff.questions) || handoff.questions.length !== expected.length ||
      handoff.questions.some((q, i) => q?.case !== expected[i].case || q.text !== expected[i].text))
    throw Error('Invalid synthetic handoff');
  texts = expected.map(q => q.text);
}
for (const text of texts) {
  const started = performance.now();
  const audio = await tts.generate(text, { voice: 'af_heart' });
  const bytes = Buffer.from(await audio.toBlob().arrayBuffer());
  if (bytes.length < 1024 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') {
    throw Error('Native Kokoro did not return a valid nonempty WAV container');
  }
  timings.push({ elapsedMs: Math.round(performance.now() - started), wavBytes: bytes.length });
}
console.log('ROUNDSET_P5_NATIVE_CPU=' + JSON.stringify({ initializedMs, timings, rssBytes: process.memoryUsage().rss, syntheticHandoff: !!handoffPath }));

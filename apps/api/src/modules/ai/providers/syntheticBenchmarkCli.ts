import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { RuntimeProviderBudgetLedger } from '../budget/ledger.js';
import { SyntheticProviderRuntime, syntheticVoiceHandoff, type SyntheticBenchmarkResult } from './groqRuntime.js';
import { SanitizedAiError } from '../contracts.js';

/** Operator-only harness. Never called by app startup or ordinary CI.
 * The evidence/config JSON must be verified by the owner, not invented here. */
async function main() {
  const openRouter = process.argv.includes('--openrouter');
  const voice = process.argv.includes('--voice-handoff');
  const quality = process.argv.includes('--quality');
  const benchmarkEnabled = openRouter ? process.env.ROUNDSET_OPENROUTER_BENCHMARK_ENABLED : process.env.ROUNDSET_GROQ_BENCHMARK_ENABLED;
  if (process.env.NODE_ENV === 'test' || benchmarkEnabled !== 'true' ||
      process.env.ROUNDSET_GROQ_PRIVATE_ENABLED === 'true' ||
      (voice && (openRouter || quality)))
    throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Synthetic benchmark disabled');
  const uri = process.env.ROUNDSET_BENCHMARK_MONGODB_URI;
  const budget = openRouter ? process.env.ROUNDSET_OPENROUTER_BUDGET_CONFIG_JSON : process.env.ROUNDSET_GROQ_BUDGET_CONFIG_JSON;
  const protocol = openRouter ? process.env.ROUNDSET_OPENROUTER_PROTOCOL_CONFIG_JSON : process.env.ROUNDSET_GROQ_PROTOCOL_CONFIG_JSON;
  if (!uri || !budget || !protocol) throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Benchmark configuration absent');
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    const ledger = await RuntimeProviderBudgetLedger.create(conn, JSON.parse(budget));
    if (ledger.provider !== (openRouter ? 'OPENROUTER' : 'GROQ')) {
      throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Incorrect benchmark provider');
    }
    const runtime = SyntheticProviderRuntime.create(ledger, JSON.parse(protocol));
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    try {
      const results = quality ? await runtime.runQualitySuite(controller.signal) : await runtime.run(controller.signal);
      const passed = !controller.signal.aborted && results.length === (quality ? 5 : 4) &&
        results.every(v => v.outcome === 'SUCCESS');
      const handoff = voice && passed ? syntheticVoiceHandoff(results) : null;
      const dispatched = results.filter((v: SyntheticBenchmarkResult) => v.dispatchStarted);
      const known = dispatched.filter(v => v.tokens !== null);
      // Four/five observations cannot establish a useful tail-latency estimate.
      // The per-operation end-to-end latency stays in results.
      process.stdout.write(JSON.stringify({ provider: ledger.provider, modelId: ledger.modelId, results, attemptedDispatches: dispatched.length,
        httpResponses: dispatched.filter(v => v.httpStatus !== null).length,
        latencySampleSize: dispatched.filter(v => v.latencyMs !== null).length,
        knownUsageSampleSize: known.length, unknownUsageDispatches: dispatched.length - known.length,
        knownInputTokens: known.reduce((n,v) => n+(v.inputTokens ?? 0),0),
        knownOutputTokens: known.reduce((n,v) => n+(v.outputTokens ?? 0),0),
        knownTokens: known.reduce((n,v) => n+(v.tokens ?? 0),0), failures: results.filter(v=>v.outcome !== 'SUCCESS').length,
        requestedCases: quality ? 5 : 4, ...(voice ? { voiceHandoff: handoff } : {}) }, null, 2) + '\n');
      if (!passed) process.exitCode = 1;
    } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
  } finally { await conn.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(JSON.stringify({ outcome: error instanceof SanitizedAiError ? error.code : 'AI_CONFIGURATION_INVALID' }) + '\n');
    process.exitCode = 1;
  });
}

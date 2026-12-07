import { pathToFileURL } from 'node:url';
import mongoose from 'mongoose';
import { RuntimeProviderBudgetLedger } from '../budget/ledger.js';
import { SyntheticGroqRuntime, type SyntheticBenchmarkResult } from './groqRuntime.js';
import { SanitizedAiError } from '../contracts.js';

/** Operator-only harness. Never called by app startup or ordinary CI.
 * The evidence/config JSON must be verified by the owner, not invented here. */
async function main() {
  if (process.env.NODE_ENV === 'test' || process.env.ROUNDSET_GROQ_BENCHMARK_ENABLED !== 'true' ||
      process.env.ROUNDSET_GROQ_SYNTHETIC_ENABLED !== 'true' || process.env.ROUNDSET_GROQ_PRIVATE_ENABLED === 'true')
    throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Synthetic benchmark disabled');
  const uri = process.env.ROUNDSET_BENCHMARK_MONGODB_URI;
  const budget = process.env.ROUNDSET_GROQ_BUDGET_CONFIG_JSON;
  const protocol = process.env.ROUNDSET_GROQ_PROTOCOL_CONFIG_JSON;
  if (!uri || !budget || !protocol) throw new SanitizedAiError('AI_CONFIGURATION_INVALID', 'Benchmark configuration absent');
  const conn = await mongoose.createConnection(uri, { serverSelectionTimeoutMS: 5000 }).asPromise();
  try {
    const ledger = await RuntimeProviderBudgetLedger.create(conn, JSON.parse(budget));
    const runtime = SyntheticGroqRuntime.create(ledger, JSON.parse(protocol));
    const controller = new AbortController();
    const cancel = () => controller.abort();
    process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
    try {
      const results = process.argv.includes('--quality') ? await runtime.runQualitySuite(controller.signal) :
        await runtime.run(controller.signal);
      const completed = results.filter((v: SyntheticBenchmarkResult) => v.latencyMs !== null);
      const sorted = completed.map(v => v.latencyMs!).sort((a,b) => a-b);
      const percentile = (p: number) => sorted.length ? sorted[Math.ceil(p * sorted.length)-1] : null;
      process.stdout.write(JSON.stringify({ results, p50Ms: percentile(0.5), p95Ms: percentile(0.95),
        knownTokens: completed.reduce((n,v) => n+(v.tokens ?? 0),0), failures: results.filter(v=>v.outcome !== 'SUCCESS').length,
        requestedCases: process.argv.includes('--quality') ? 5 : 4 }, null, 2) + '\n');
      if (controller.signal.aborted || results.length !== (process.argv.includes('--quality') ? 5 : 4) ||
          results.some(v => v.outcome !== 'SUCCESS')) process.exitCode = 1;
    } finally { process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel); }
  } finally { await conn.close(); }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(JSON.stringify({ outcome: error instanceof SanitizedAiError ? error.code : 'AI_CONFIGURATION_INVALID' }) + '\n');
    process.exitCode = 1;
  });
}

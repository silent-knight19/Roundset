import { describe, expect, it } from 'vitest';
import { RepositoryLiveCandidate } from '../src/modules/personalization/repositoryLiveCandidate.js';

// Explicit opt-in; fixed, public GitHub teaching repository only. No token,
// user data, arbitrary target, raw source logging, or default CI egress.
describe.skipIf(process.env.RUN_PUBLIC_GITHUB_REHEARSAL !== 'true')('P8 public GitHub live rehearsal', () => {
  it('retrieves a public regular README and revalidates the cached summary', async () => {
    const scanner = RepositoryLiveCandidate.createNetworkFixture(() => [], true);
    try {
      const input = { owner: 'octocat', repository: 'Spoon-Knife' };
      const first = await scanner.scan(input);
      expect(first).toMatchObject({ ...input, execution: 'NOT_EXECUTED', reviewRequired: true });
      expect(first.files.some(f => f.path === 'README.md')).toBe(true);
      expect(first.commit).toMatch(/^[a-f0-9]{40}$/);
      const second = await scanner.scan(input);
      expect(second).toEqual(first);
    } finally { scanner.clear(); }
  }, 22000);
});

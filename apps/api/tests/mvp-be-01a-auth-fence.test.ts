import { describe, expect, it } from 'vitest';
import type { ClientSession, Connection } from 'mongoose';
import type { AccessTokenPayload } from '../src/modules/auth/session/types.js';
import { fenceAuthorizedMutation } from '../src/modules/auth/authorizationFence.js';

function claims(): AccessTokenPayload {
  return { sub: '0123456789abcdef01234567', sid: '12345678-1234-1234-1234-123456789abc',
    epoch: 1, exp: Math.floor(Date.now() / 1000) + 60, iat: 0, jti: 'test', iss: 'test', aud: 'test' };
}

describe('shared authorization fence input guards', () => {
  const conn = { readyState: 1 } as Connection;
  const tx = { inTransaction: () => true } as ClientSession;

  it('rejects absence of active transaction before any database operation', async () => {
    await expect(fenceAuthorizedMutation(conn, claims(), { inTransaction: () => false } as ClientSession, null))
      .rejects.toMatchObject({ statusCode: 503 });
  });

  it.each([{ sub: 'invalid' }, { sid: 'invalid' }, { epoch: 0 }, { epoch: NaN },
    { exp: 0 }, { exp: NaN }])('rejects invalid or stale access claims: %j', async patch => {
    await expect(fenceAuthorizedMutation(conn, { ...claims(), ...patch }, tx, null))
      .rejects.toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it.each([{ policyId: '', version: 'v1' }, { policyId: 'p1', version: '' }])
    ('rejects malformed consent prerequisite: %j', async required => {
      await expect(fenceAuthorizedMutation(conn, claims(), tx, required))
        .rejects.toMatchObject({ code: 'CONSENT_REQUIRED' });
    });
});

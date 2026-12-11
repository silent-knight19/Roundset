import type { Model } from 'mongoose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { createBrevoEmailSender } from '../src/modules/auth/email/brevo-email.sender.js';
import type { EmailSendRequest } from '../src/modules/auth/email/types.js';
import type { IEmailSendBudget } from '../src/modules/identity/models/email-send-budget.model.js';

const apiKey = 'synthetic-test-key-not-a-credential';
const input: EmailSendRequest = {
  purpose: 'REGISTER_VERIFY', toEmail: ' Candidate@Example.test ', otpCode: '123456',
  correlationId: 'private-correlation', generation: 1,
};
function fixture() {
  const execute = vi.fn().mockResolvedValue({ generalUsed: 1, recoveryUsed: 1 });
  const findOneAndUpdate = vi.fn().mockReturnValue({ exec: execute });
  const exists = vi.fn().mockReturnValue({ exec: vi.fn().mockResolvedValue({ _id: 'day' }) });
  const create = vi.fn().mockResolvedValue({});
  const accountReady = vi.fn(() => true);
  const transport = vi.fn<typeof fetch>().mockImplementation(async () =>
    new Response(JSON.stringify({ messageId: 'synthetic-provider-id' }), { status: 201 }));
  const options = { apiKey, senderEmail: 'sender@example.test',
    budgetModel: { findOneAndUpdate, exists, create } as unknown as Model<IEmailSendBudget>,
    transport, accountReady, now: () => new Date('2026-12-05T12:00:00Z') };
  return { sender: createBrevoEmailSender(options), options, execute, findOneAndUpdate, exists, create, transport, accountReady };
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('P2-AUTH-04b offline Brevo transport', () => {
  it.each([['REGISTER_VERIFY','generalUsed',180], ['LINK_PASSWORD','generalUsed',180], ['RESET_PASSWORD','recoveryUsed',60]] as const)(
    'spends the correct durable quota for %s before the HTTPS request', async (purpose, key, cap) => {
      const f = fixture();
      expect(await f.sender.sendOtpEmail({ ...input, purpose })).toEqual({ accepted: true, provider: 'brevo' });
      expect(f.findOneAndUpdate).toHaveBeenCalledWith({ dateKey: '2026-12-05', [key]: { $lt: cap } }, { $inc: { [key]: 1 } }, { new: true });
      expect(f.execute.mock.invocationCallOrder[0]).toBeLessThan(f.transport.mock.invocationCallOrder[0]!);
      expect(f.transport).toHaveBeenCalledOnce();
      const [url, init] = f.transport.mock.calls[0]!;
      expect(url).toBe('https://api.brevo.com/v3/smtp/email');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'api-key': apiKey } });
      const body = JSON.parse(String(init?.body));
      expect(body.to).toEqual([{ email: 'candidate@example.test' }]);
      expect(body.sender).toEqual({ name: 'Roundset', email: 'sender@example.test' });
      expect(body.textContent).toContain('123456');
      expect(body.textContent).toContain('5 minutes');
      expect(String(init?.body)).not.toContain('private-correlation');
      expect(String(init?.body)).not.toContain(apiKey);
      expect(body).not.toHaveProperty('htmlContent');
      expect(body).not.toHaveProperty('scheduledAt');
    });

  it('fails closed before database/provider work when account evidence is unavailable', async () => {
    const f = fixture();
    f.accountReady.mockReturnValue(false);
    expect(await f.sender.sendOtpEmail(input)).toMatchObject({ accepted: false, failureCode: 'EMAIL_PROVIDER_UNAVAILABLE' });
    f.accountReady.mockImplementation(() => { throw Error('private account data'); });
    expect(await f.sender.sendOtpEmail(input)).toMatchObject({ accepted: false, failureCode: 'EMAIL_PROVIDER_UNAVAILABLE' });
    expect(f.findOneAndUpdate).not.toHaveBeenCalled();
    expect(f.transport).not.toHaveBeenCalled();
  });

  it('never attempts a send when quota cannot be reserved', async () => {
    const f = fixture();
    f.execute.mockResolvedValue(null);
    expect(await f.sender.sendOtpEmail(input)).toMatchObject({ accepted: false, failureCode: 'EMAIL_BUDGET_UNAVAILABLE' });
    expect(f.transport).not.toHaveBeenCalled();
  });

  it.each([400, 401, 403, 429, 500, 302, 200])('rejects provider status %i without retry or exposing provider details', async status => {
    const f = fixture();
    f.transport.mockResolvedValue(new Response('private body containing 123456', { status }));
    const outcome = await f.sender.sendOtpEmail(input);
    expect(outcome.accepted).toBe(false);
    expect(JSON.stringify(outcome)).not.toContain('123456');
    expect(f.transport).toHaveBeenCalledOnce();
    expect(f.findOneAndUpdate).toHaveBeenCalledOnce();
  });

  it.each(['not json', '{}', '{"messageId":""}', JSON.stringify({ messageId: 'x'.repeat(5000) })])(
    'rejects malformed or oversized acceptance without a second send', async body => {
      const f = fixture();
      f.transport.mockResolvedValue(new Response(body, { status: 201 }));
      expect(await f.sender.sendOtpEmail(input)).toMatchObject({ accepted: false, failureCode: 'EMAIL_PROVIDER_UNCONFIRMED' });
      expect(f.transport).toHaveBeenCalledOnce();
      expect(f.findOneAndUpdate).toHaveBeenCalledOnce();
    });

  it('sanitizes rejected transport promises without retry or refund', async () => {
    const f = fixture();
    f.transport.mockRejectedValue(new Error('private provider message including ' + apiKey));
    expect(await f.sender.sendOtpEmail(input)).toEqual({
      accepted: false, provider: 'brevo', failureCode: 'EMAIL_PROVIDER_UNCONFIRMED',
    });
    expect(f.transport).toHaveBeenCalledOnce();
    expect(f.findOneAndUpdate).toHaveBeenCalledOnce();
  });

  it.each([{ toEmail: 'bad\n@example.test' }, { otpCode: '12345' }, { purpose: 'UNSUPPORTED' }])(
    'rejects invalid internal email request %j without external work', async override => {
      const f = fixture();
      expect(await f.sender.sendOtpEmail({ ...input, ...override } as EmailSendRequest)).toMatchObject({ accepted: false });
      expect(f.transport).not.toHaveBeenCalled();
    });

  it('does not reveal a malformed configured key or sender', () => {
    const f = fixture();
    expect(() => createBrevoEmailSender({ ...f.options, apiKey: 'private\nvalue' })).toThrow('Invalid Brevo server configuration');
    expect(() => createBrevoEmailSender({ ...f.options, senderEmail: 'bad\n@example.test' })).toThrow('Invalid Brevo server configuration');
  });

  it('retains timed-out slots until actual work settles and aborts the transport', async () => {
    vi.useFakeTimers();
    const f = fixture();
    const finishes: Array<(response: Response) => void> = [];
    f.transport.mockImplementation(() => new Promise(resolve => { finishes.push(resolve); }));
    const first = f.sender.sendOtpEmail(input);
    const second = f.sender.sendOtpEmail(input);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.transport).toHaveBeenCalledTimes(2);
    expect(await f.sender.sendOtpEmail(input)).toMatchObject({ failureCode: 'EMAIL_PROVIDER_CAPACITY' });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await first).toMatchObject({ failureCode: 'EMAIL_PROVIDER_UNCONFIRMED' });
    expect(await second).toMatchObject({ failureCode: 'EMAIL_PROVIDER_UNCONFIRMED' });
    expect(f.transport.mock.calls.every(([,init]) => init?.signal?.aborted)).toBe(true);
    expect(await f.sender.sendOtpEmail(input)).toMatchObject({ failureCode: 'EMAIL_PROVIDER_CAPACITY' });
    for (const finish of finishes) finish(new Response('{}', { status: 201 }));
    await vi.advanceTimersByTimeAsync(0);
    f.transport.mockImplementation(async () => new Response('{"messageId":"synthetic"}', { status: 201 }));
    expect(await f.sender.sendOtpEmail(input)).toEqual({ accepted: true, provider: 'brevo' });
  });

  it('rechecks account readiness after reservation and never refunds that reservation', async () => {
    const f = fixture();
    f.accountReady.mockReturnValueOnce(true).mockReturnValueOnce(false);
    expect(await f.sender.sendOtpEmail(input)).toMatchObject({ accepted: false, failureCode: 'EMAIL_PROVIDER_UNAVAILABLE' });
    expect(f.findOneAndUpdate).toHaveBeenCalledOnce();
    expect(f.transport).not.toHaveBeenCalled();
  });

  it('never starts a provider request after a delayed database reservation exceeds the deadline', async () => {
    vi.useFakeTimers();
    const f = fixture();
    let finish!: (value: unknown) => void;
    f.execute.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const work = f.sender.sendOtpEmail(input);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await work).toMatchObject({ failureCode: 'EMAIL_PROVIDER_UNCONFIRMED' });
    finish({ generalUsed: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.transport).not.toHaveBeenCalled();
  });
});

describe('Brevo environment configuration validation', () => {
  it('rejects EMAIL_PROVIDER_LIVE_READY=true without non-placeholder Brevo credentials', () => {
    expect(() => loadEnv({
      NODE_ENV: 'development',
      MOCK_DATABASE: 'false',
      EMAIL_PROVIDER: 'brevo',
      EMAIL_PROVIDER_LIVE_READY: 'true',
      BREVO_API_KEY: 'placeholder-brevo-key',
      BREVO_SENDER_EMAIL: 'no-reply@example.test',
      AUTH_CHALLENGE_HMAC_KEY: 'a'.repeat(64),
    })).toThrow(/EMAIL_PROVIDER_LIVE_READY/);
  });

  it('rejects EMAIL_PROVIDER=mock in production', () => {
    expect(() => loadEnv({
      NODE_ENV: 'production',
      MOCK_DATABASE: 'false',
      MONGODB_URI: 'mongodb+srv://user:pass@cluster.example.mongodb.net/roundset',
      INGRESS_MODE: 'SINGLE_ORIGIN',
      POLICY_ID: 'roundset-account-privacy',
      POLICY_CONSENT_VERSION: '2026-12-11-v1',
      JWT_PRIVATE_KEY_PEM: 'synthetic-pem-private',
      JWT_PUBLIC_KEY_PEM: 'synthetic-pem-public',
      REFRESH_HMAC_KEY: '1'.repeat(64),
      REFRESH_DIGEST_KEY: '2'.repeat(64),
      CSRF_HMAC_KEY: '3'.repeat(64),
      EMAIL_PROVIDER: 'mock',
    })).toThrow(/EMAIL_PROVIDER=mock is forbidden in production/);
  });

  it('accepts valid live Brevo configuration', () => {
    const env = loadEnv({
      NODE_ENV: 'development',
      MOCK_DATABASE: 'false',
      EMAIL_PROVIDER: 'brevo',
      EMAIL_PROVIDER_LIVE_READY: 'true',
      BREVO_API_KEY: 'xkeysib-synthetic-valid-key-format-0001',
      BREVO_SENDER_EMAIL: 'verified-sender@roundset.test',
      AUTH_CHALLENGE_HMAC_KEY: 'a'.repeat(64),
    });
    expect(env.EMAIL_PROVIDER).toBe('brevo');
    expect(env.EMAIL_PROVIDER_LIVE_READY).toBe(true);
  });
});

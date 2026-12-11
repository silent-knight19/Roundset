import type { Model } from 'mongoose';
import { performance } from 'node:perf_hooks';
import { EmailNormalizedSchema, OtpCodeSchema } from '@roundset/contracts';
import { z } from 'zod';
import type { IEmailSendBudget } from '../../identity/models/email-send-budget.model.js';
import { BudgetedEmailSender, type EmailDailyCaps } from './budgeted-email.sender.js';
import type { EmailPurpose, EmailSender, EmailSendRequest, EmailSendOutcome } from './types.js';

const ENDPOINT = 'https://api.resend.com/emails';
const DEADLINE_MS = 5_000;
const MAX_IN_FLIGHT = 2;
const MAX_RESPONSE_BYTES = 4096;

/**
 * Resend free tier allows 100 emails/day (3,000/month).
 * Reserve 60 general + 20 recovery = 80/day conservative ceiling with 20/day margin.
 */
export const RESEND_FREE_TIER_CAPS: EmailDailyCaps = { general: 60, recovery: 20 };

const subjects: Record<EmailPurpose, string> = {
  REGISTER_VERIFY: 'Verify your Roundset email',
  RESET_PASSWORD: 'Reset your Roundset password',
  LINK_PASSWORD: 'Confirm your Roundset password link',
};

const configSchema = z.object({
  apiKey: z.string().min(20).max(512).regex(/^[A-Za-z0-9_-]+$/),
  senderEmail: EmailNormalizedSchema.pipe(z.string().email()),
}).strict();

function failure(failureCode: string): EmailSendOutcome {
  return { accepted: false, provider: 'resend', failureCode };
}

const acceptedResponse = z.object({ id: z.string().min(1).max(512) });

/** Bound provider response bytes; never surface its body or message ID. */
async function readAcceptance(response: Response): Promise<boolean> {
  if (!response.body) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let bytes = 0;
  let body = '';
  let done = false;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) { done = true; break; }
      bytes += chunk.value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) return false;
      body += decoder.decode(chunk.value, { stream: true });
    }
    body += decoder.decode();
    return acceptedResponse.safeParse(JSON.parse(body)).success;
  } catch {
    return false;
  } finally {
    if (!done) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/** Private transport: callers can obtain only a budgeted sender, not raw sends. */
class ResendTransport implements EmailSender {
  readonly providerName = 'resend' as const;
  constructor(
    private readonly config: z.infer<typeof configSchema>,
    private readonly transport: typeof fetch,
    private readonly signal: AbortSignal,
    private readonly deadline: number,
    private readonly accountReady: () => boolean,
  ) {}

  async sendOtpEmail(input: EmailSendRequest): Promise<EmailSendOutcome> {
    const recipient = EmailNormalizedSchema.pipe(z.string().email()).safeParse(input.toEmail);
    const code = OtpCodeSchema.safeParse(input.otpCode);
    if (!recipient.success || !code.success || !Object.hasOwn(subjects, input.purpose)) {
      return failure('EMAIL_INVALID_REQUEST');
    }
    if (this.signal.aborted || performance.now() >= this.deadline) return failure('EMAIL_PROVIDER_UNCONFIRMED');
    try {
      if (!this.accountReady()) return failure('EMAIL_PROVIDER_UNAVAILABLE');
    } catch { return failure('EMAIL_PROVIDER_UNAVAILABLE'); }
    if (this.signal.aborted || performance.now() >= this.deadline) return failure('EMAIL_PROVIDER_UNCONFIRMED');
    try {
      const response = await this.transport(ENDPOINT, {
        method: 'POST',
        redirect: 'error',
        signal: this.signal,
        headers: {
          authorization: `Bearer ${this.config.apiKey}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          from: `Roundset <${this.config.senderEmail}>`,
          to: [recipient.data],
          subject: subjects[input.purpose],
          text: 'Your Roundset verification code is ' + code.data +
            '. It expires in 5 minutes. If you did not request this, ignore this email.',
        }),
      });
      if (response.status !== 200) {
        await response.body?.cancel().catch(() => undefined);
        if (response.status === 429) return failure('EMAIL_PROVIDER_RATE_LIMITED');
        if (response.status === 401 || response.status === 403) return failure('EMAIL_PROVIDER_UNAVAILABLE');
        return failure('EMAIL_PROVIDER_REJECTED');
      }
      if (!(await readAcceptance(response))) return failure('EMAIL_PROVIDER_UNCONFIRMED');
      if (this.signal.aborted || performance.now() >= this.deadline) return failure('EMAIL_PROVIDER_UNCONFIRMED');
      // Provider acceptance is NOT inbox delivery. Do not retain provider metadata.
      return { accepted: true, provider: 'resend' };
    } catch {
      return failure('EMAIL_PROVIDER_UNCONFIRMED');
    }
  }
}

export interface ResendSenderOptions {
  /** Server-only configuration. Never from request bodies or browser storage. */
  apiKey: string;
  senderEmail: string;
  budgetModel: Model<IEmailSendBudget>;
  /**
   * Trusted, account-global release/readiness gate supplied by the integrator.
   * Must remain false until verified sender domain, reset boundary, allowance
   * and inbox evidence are approved. Not a user-controlled opt-in.
   */
  accountReady: () => boolean;
  transport?: typeof fetch;
  now?: () => Date;
}

/**
 * Resend HTTPS API email sender (free tier: 3,000/month, 100/day).
 * Every actual attempt spends the durable UTC-day quota first (60 general + 20 recovery).
 * Two slots bound both DB and network work. A timed-out operation retains
 * its slot until actual settlement, so timeouts cannot create unbounded work.
 */
export function createResendEmailSender(options: ResendSenderOptions): EmailSender {
  const parsed = configSchema.safeParse({ apiKey: options.apiKey, senderEmail: options.senderEmail });
  if (!parsed.success) throw new Error('Invalid Resend server configuration');
  const config = parsed.data;
  const transport = options.transport ?? fetch;
  let active = 0;
  return {
    providerName: 'resend',
    async sendOtpEmail(input) {
      try {
        if (!options.accountReady()) return failure('EMAIL_PROVIDER_UNAVAILABLE');
      } catch { return failure('EMAIL_PROVIDER_UNAVAILABLE'); }
      if (active >= MAX_IN_FLIGHT) return failure('EMAIL_PROVIDER_CAPACITY');
      active += 1;
      // Snapshot immutable values before the asynchronous budget reservation.
      const request: EmailSendRequest = {
        purpose: input.purpose, toEmail: input.toEmail, otpCode: input.otpCode,
        correlationId: input.correlationId, generation: input.generation,
      };
      const controller = new AbortController();
      const deadline = performance.now() + DEADLINE_MS;
      const budgeted = new BudgetedEmailSender(
        options.budgetModel,
        new ResendTransport(config, transport, controller.signal, deadline, options.accountReady),
        options.now,
        RESEND_FREE_TIER_CAPS,
      );
      const work = Promise.resolve().then(() => budgeted.sendOtpEmail(request))
        .then(outcome => performance.now() < deadline && !controller.signal.aborted ? outcome : failure('EMAIL_PROVIDER_UNCONFIRMED'))
        .catch(() => failure('EMAIL_PROVIDER_UNCONFIRMED'))
        .finally(() => { active -= 1; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          work,
          new Promise<EmailSendOutcome>(resolve => {
            timer = setTimeout(() => {
              controller.abort();
              resolve(failure('EMAIL_PROVIDER_UNCONFIRMED'));
            }, DEADLINE_MS);
          }),
        ]);
      } finally { if (timer !== undefined) clearTimeout(timer); }
    },
  };
}

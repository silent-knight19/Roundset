import { ForbiddenError } from '../../../core/errors.js';

export interface SmsSendRequest {
  phoneE164: string;
  otpCode: string;
  correlationId: string;
  generation: number;
}
export interface SmsSender {
  readonly providerName: 'mock';
  sendOtpSms(request: SmsSendRequest): Promise<{ accepted: boolean }>;
}

/** No transport, network, phone retention or credential logging.
 * Test capture is explicitly opt-in, test-only, bounded and short-lived. */
export class MockSmsSender implements SmsSender {
  readonly providerName = 'mock' as const;
  private readonly nodeEnv: string;
  private readonly capture: boolean;
  private readonly accept: boolean;
  private readonly codes = new Map<string, { code: string; expiresAt: number }>();

  constructor(options: { nodeEnv?: string; enableTestOtpCapture?: boolean; shouldAccept?: boolean } = {}) {
    this.nodeEnv = options.nodeEnv ?? process.env.NODE_ENV ?? 'development';
    this.assertAllowed();
    this.capture = options.enableTestOtpCapture === true;
    if (this.capture && (this.nodeEnv !== 'test' || process.env.NODE_ENV !== 'test')) {
      throw new ForbiddenError('Mock SMS capture is test-only');
    }
    this.accept = options.shouldAccept ?? true;
  }

  private assertAllowed(): void {
    if (!['test', 'development'].includes(this.nodeEnv) || process.env.NODE_ENV === 'production') {
      throw new ForbiddenError('Mock SMS is forbidden outside development and test');
    }
  }

  async sendOtpSms(request: SmsSendRequest): Promise<{ accepted: boolean }> {
    this.assertAllowed();
    if (this.accept && this.capture) {
      this.prune();
      if (this.codes.size >= 100) {
        const oldest = this.codes.keys().next().value;
        if (oldest !== undefined) this.codes.delete(oldest);
      }
      this.codes.set(request.correlationId, { code: request.otpCode, expiresAt: Date.now() + 300_000 });
    }
    return { accepted: this.accept };
  }

  private prune(): void {
    const now = Date.now();
    for (const [key, value] of this.codes) if (value.expiresAt <= now) this.codes.delete(key);
  }

  getTestOtp(correlationId: string): string | undefined {
    this.assertAllowed();
    if (!this.capture || process.env.NODE_ENV !== 'test') return undefined;
    this.prune();
    return this.codes.get(correlationId)?.code;
  }
}

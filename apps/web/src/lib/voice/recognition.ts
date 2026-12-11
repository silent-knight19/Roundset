export interface SpeechRecognitionResultItem {
  transcript: string;
}

export interface SpeechRecognitionResultLike {
  isFinal: boolean;
  length: number;
  0: SpeechRecognitionResultItem;
  [index: number]: SpeechRecognitionResultItem;
}

export interface SpeechRecognitionEventLike {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

export interface BrowserSpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

export interface RecognitionTranscript {
  final: string;
  interim: string;
  display: string;
}

export function isSpeechRecognitionSupported(): boolean {
  if (typeof window === 'undefined') return false;
  const win = window as unknown as {
    SpeechRecognition?: unknown;
    webkitSpeechRecognition?: unknown;
  };
  return Boolean(win.SpeechRecognition || win.webkitSpeechRecognition);
}

export function createBrowserSpeechRecognition(options?: {
  lang?: string;
}): BrowserSpeechRecognition | null {
  if (typeof window === 'undefined') return null;
  const win = window as unknown as {
    SpeechRecognition?: new () => BrowserSpeechRecognition;
    webkitSpeechRecognition?: new () => BrowserSpeechRecognition;
  };
  const Constructor = win.SpeechRecognition || win.webkitSpeechRecognition;
  if (!Constructor) return null;

  try {
    const recognizer = new Constructor();
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.lang = options?.lang || 'en-IN';
    return recognizer;
  } catch {
    return null;
  }
}

export function combineRecognitionResults(
  results: ArrayLike<SpeechRecognitionResultLike>,
): RecognitionTranscript {
  let final = '';
  let interim = '';

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (!result) continue;
    const text = result[0]?.transcript?.trim() || '';
    if (!text) continue;

    if (result.isFinal) {
      final += (final ? ' ' : '') + text;
    } else {
      interim += (interim ? ' ' : '') + text;
    }
  }

  const display = [final, interim].filter(Boolean).join(' ').trim();
  return { final, interim, display };
}

export interface VoiceRecognitionCallbacks {
  onTranscript?: (transcript: RecognitionTranscript) => void;
  onError?: (error: string, isPermissionDenied: boolean) => void;
  onStart?: () => void;
  onEnd?: () => void;
  canContinue?: () => boolean;
}

const EMPTY: RecognitionTranscript = { final: '', interim: '', display: '' };
const join = (a: string, b: string) => [a, b].filter(Boolean).join(' ');
const MAX_DRAFT = 4000;
const MAX_EMPTY_RESTARTS = 4;
const START_TIMEOUT_MS = 8000;
const STOP_TIMEOUT_MS = 2000;

/** One adapter owns one editable answer. Each native recognition cycle
 * supplies a cumulative result list, not a delta. Freeze that list once
 * at end and start a new native instance to fence late events. */
export class VoiceRecognitionAdapter {
  private recognition: BrowserSpeechRecognition | null = null;
  private isBusy = false;
  private isWanted = false;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private startTimer: ReturnType<typeof setTimeout> | null = null;
  private stopTimer: ReturnType<typeof setTimeout> | null = null;
  private callbacks: VoiceRecognitionCallbacks = {};
  private options?: { lang?: string };
  private generation = 0;
  private prefix: RecognitionTranscript = EMPTY;
  private current: RecognitionTranscript = EMPTY;
  private emptyRestarts = 0;

  constructor(callbacks?: VoiceRecognitionCallbacks) {
    if (callbacks) this.callbacks = callbacks;
  }

  public setCallbacks(callbacks: VoiceRecognitionCallbacks): void {
    this.callbacks = { ...this.callbacks, ...callbacks };
  }

  public initialize(options?: { lang?: string }): boolean {
    this.cleanup();
    this.options = options;
    return this.attach();
  }

  private allowed(): boolean {
    return this.callbacks.canContinue?.() !== false;
  }

  private attach(): boolean {
    const rec = createBrowserSpeechRecognition(this.options);
    if (!rec) return false;
    this.recognition = rec;
    const generation = ++this.generation;
    const current = () => this.recognition === rec && generation === this.generation;
    const authorized = () => {
      if (!current()) return false;
      if (!this.allowed()) { this.cleanup(); return false; }
      return true;
    };
    rec.onstart = () => {
      if (!authorized()) return;
      this.clearStartTimer();
      this.isBusy = true;
      this.callbacks.onStart?.();
    };
    rec.onresult = event => {
      if (!authorized() || !this.isBusy) return;
      const next = combineRecognitionResults(event.results);
      const display = join(this.prefix.display, next.display);
      if (display.length > MAX_DRAFT) {
        this.fail('transcript-limit');
        return;
      }
      this.current = next;
      this.callbacks.onTranscript?.({
        final: join(this.prefix.final, next.final),
        interim: join(this.prefix.interim, next.interim),
        display,
      });
    };
    rec.onend = () => {
      if (!authorized()) return;
      this.clearStartTimer();
      this.clearStopTimer();
      this.isBusy = false;
      // Preserve unconfirmed interim words as editable draft, not final
      // evidence. Never guess overlap by comparing words across cycles:
      // a candidate can legitimately repeat the same phrase.
      this.prefix = {
        final: join(this.prefix.final, this.current.final),
        interim: join(this.prefix.interim, this.current.interim),
        display: join(this.prefix.display, this.current.display),
      };
      this.emptyRestarts = this.current.display ? 0 : this.emptyRestarts + 1;
      this.current = EMPTY;
      this.detach(false);
      this.callbacks.onEnd?.();
      if (!this.isWanted) return;
      if (this.emptyRestarts >= MAX_EMPTY_RESTARTS) {
        this.fail('restart-limit');
        return;
      }
      this.clearRestartTimer();
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        if (this.isWanted && !this.isBusy) this.startNative();
      }, 350);
    };
    rec.onerror = event => {
      if (!authorized()) return;
      const denied = event.error === 'not-allowed' || event.error === 'service-not-allowed';
      if (denied || ['network', 'audio-capture', 'language-not-supported', 'bad-grammar'].includes(event.error)) {
        this.fail(event.error, denied);
        return;
      }
      this.callbacks.onError?.(event.error, false);
    };
    return true;
  }

  private startNative(): void {
    if (!this.allowed()) { this.cleanup(); return; }
    if (!this.recognition && !this.attach()) { this.fail('unavailable'); return; }
    const rec = this.recognition!;
    const generation = this.generation;
    this.isBusy = true;
    this.clearStartTimer();
    this.startTimer = setTimeout(() => {
      if (this.recognition === rec && this.generation === generation) this.fail('start-timeout');
    }, START_TIMEOUT_MS);
    try { rec.start(); } catch { this.fail('start-failed'); }
  }

  public start(): void {
    if (!this.allowed()) { this.cleanup(); return; }
    this.isWanted = true;
    if (this.isBusy || this.restartTimer) return;
    this.startNative();
  }

  public stop(flush = false): void {
    this.isWanted = false;
    this.clearRestartTimer();
    this.clearStartTimer();
    if (flush && this.isBusy && this.recognition) {
      if (this.stopTimer !== null) return;
      const rec = this.recognition, generation = this.generation;
      this.stopTimer = setTimeout(() => {
        if (this.recognition === rec && this.generation === generation) this.fail('stop-timeout');
      }, STOP_TIMEOUT_MS);
      try { rec.stop(); } catch { this.fail('stop-failed'); }
      return;
    }
    this.clearStopTimer();
    if (!flush) {
      this.detach(true);
      this.prefix = EMPTY;
      this.current = EMPTY;
      this.emptyRestarts = 0;
    }
  }

  public abort(): void { this.stop(false); }

  public cleanup(): void {
    this.isWanted = false;
    this.clearRestartTimer();
    this.clearStartTimer();
    this.detach(true);
    this.prefix = EMPTY;
    this.current = EMPTY;
    this.emptyRestarts = 0;
  }

  private fail(error: string, denied = false): void {
    this.isWanted = false;
    this.clearRestartTimer();
    this.clearStartTimer();
    this.detach(true);
    this.callbacks.onError?.(error, denied);
  }

  private detach(abort: boolean): void {
    this.clearStopTimer();
    ++this.generation;
    const rec = this.recognition;
    this.recognition = null;
    this.isBusy = false;
    if (!rec) return;
    rec.onstart = null;
    rec.onend = null;
    rec.onerror = null;
    rec.onresult = null;
    if (abort) {
      try { rec.abort(); } catch { /* native instance may already be closed */ }
    }
  }

  private clearRestartTimer(): void {
    if (this.restartTimer !== null) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }
  private clearStopTimer(): void {
    if (this.stopTimer !== null) clearTimeout(this.stopTimer);
    this.stopTimer = null;
  }

  private clearStartTimer(): void {
    if (this.startTimer !== null) clearTimeout(this.startTimer);
    this.startTimer = null;
  }

  public getStatus(): { isBusy: boolean; isWanted: boolean; hasInstance: boolean } {
    return { isBusy: this.isBusy, isWanted: this.isWanted, hasInstance: Boolean(this.recognition) };
  }
}

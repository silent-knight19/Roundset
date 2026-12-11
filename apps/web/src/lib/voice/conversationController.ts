import {
  VoiceRecognitionAdapter,
  isSpeechRecognitionSupported,
  type RecognitionTranscript,
} from './recognition';
import { VADAdapter, type VADAdapterOptions } from './vad';
import {
  synthesizeKokoro,
  playAudioBlob,
  cancelAudio,
  getActiveKokoroDevice,
  type ActiveAudio,
} from './tts';
import type { TurnSource, TurnRequest } from './turnSource';

import { TERMINAL_VOICE_TURN } from './turnOutcome';

export type VoiceStage =
  | 'idle'
  | 'setup'
  | 'generating'
  | 'speaking'
  | 'listening'
  | 'processing'
  | 'requesting'
  | 'stopped'
  | 'completed'
  | 'error';

export type VoiceInputMode = 'voice' | 'typed_only';

export const VOICE_STAGE_LABELS: Record<VoiceStage, string> = {
  idle: 'Ready to start',
  setup: 'Initializing laboratory session',
  generating: 'Preparing interviewer voice',
  speaking: 'AI interviewer speaking',
  listening: 'Listening for your answer',
  processing: 'Processing your answer',
  requesting: 'Waiting for interviewer question',
  stopped: 'Session stopped',
  completed: 'Interview finished',
  error: 'Session error',
};

export interface VoiceMessage {
  id: number;
  role: 'interviewer' | 'candidate';
  text: string;
}

export interface VoiceControllerState {
  stage: VoiceStage;
  status: string;
  voice: string;
  inputMode: VoiceInputMode;
  draft: string;
  messages: VoiceMessage[];
  interruptedCount: number;
  latencyMs: number | null;
  vadSpeech: boolean;
  microphoneActive: boolean;
  modelDevice: string;
  eventLog: string[];
}

export class ConversationController {
  private stage: VoiceStage = 'idle';
  private status =
    'Desktop Chrome or Edge recommended. External network required on first load for models. Wear headphones for interruptions.';
  private voice = 'af_heart';
  private inputMode: VoiceInputMode = 'voice';
  private draft = '';
  private messages: VoiceMessage[] = [];
  private interruptedCount = 0;
  private latencyMs: number | null = null;
  private vadSpeech = false;
  private microphoneActive = false;
  private eventLog: string[] = [];

  private isRunning = false;
  private sessionId = 0;
  private playbackToken = 0;
  private messageSeq = 0;
  private turnCount = 0;
  private answerSentAt: number | null = null;

  private recognitionAdapter: VoiceRecognitionAdapter | null = null;
  private vadAdapter: VADAdapter | null = null;
  private recognitionEpoch = 0;
  private pendingRequest: AbortController | null = null;
  private disposed = false;
  private readonly turnSource: TurnSource;
  private readonly autoSubmitOnPause: boolean;
  private readonly canContinue: () => boolean;
  private readonly vadOptions?: VADAdapterOptions;
  private draftEdited = false;
  private audioEnabled = true;
  private currentAudio: ActiveAudio | null = null;
  private synthesisAbort: AbortController | null = null;
  private playbackTimer: ReturnType<typeof setTimeout> | null = null;
  private finalizeTimer: ReturnType<typeof setTimeout> | null = null;

  private onStateChange?: (state: VoiceControllerState) => void;

  constructor(options: {
    onStateChange?: (state: VoiceControllerState) => void;
    turnSource: TurnSource;
    vadOptions?: VADAdapterOptions;
    autoSubmitOnPause?: boolean;
    canContinue?: () => boolean;
  }) {
    this.onStateChange = options.onStateChange;
    this.turnSource = options.turnSource;
    this.autoSubmitOnPause = options.autoSubmitOnPause ?? false;
    this.canContinue = options.canContinue ?? (() => true);
    this.vadOptions = options.vadOptions;
  }

  private isCurrent(session: number): boolean {
    return this.isRunning && !this.disposed && this.sessionId === session && this.canContinue();
  }

  private prepareRecognition(): boolean {
    const session = this.sessionId;
    const epoch = ++this.recognitionEpoch;
    const isCurrent = () => this.isCurrent(session) && this.recognitionEpoch === epoch;
    const adapter = new VoiceRecognitionAdapter({
      canContinue: isCurrent,
      onTranscript: (t: RecognitionTranscript) => {
        if (isCurrent()) this.handleTranscript(t);
      },
      onError: (err: string, isDenied: boolean) => {
        if (isCurrent()) this.handleRecognitionError(err, isDenied);
      },
    });
    this.recognitionAdapter = adapter;
    return adapter.initialize();
  }

  private releaseRecognition(): void {
    ++this.recognitionEpoch;
    const adapter = this.recognitionAdapter;
    this.recognitionAdapter = null;
    adapter?.stop(false);
    adapter?.cleanup();
  }

  private startRecognition(): void {
    if (!this.isCurrent(this.sessionId) || this.inputMode !== 'voice' || this.draftEdited) return;
    if (!this.recognitionAdapter && !this.prepareRecognition()) {
      this.handleRecognitionError('unavailable', true);
      return;
    }
    this.recognitionAdapter?.start();
  }

  public setVoice(voice: string): void {
    this.voice = voice;
    this.emitState();
  }

  public getState(): VoiceControllerState {
    return {
      stage: this.stage,
      status: this.status,
      voice: this.voice,
      inputMode: this.inputMode,
      draft: this.draft,
      messages: [...this.messages],
      interruptedCount: this.interruptedCount,
      latencyMs: this.latencyMs,
      vadSpeech: this.vadSpeech,
      microphoneActive: this.microphoneActive,
      modelDevice: getActiveKokoroDevice(),
      eventLog: [...this.eventLog],
    };
  }

  private emitState(): void {
    this.onStateChange?.(this.getState());
  }

  private setStage(stage: VoiceStage): void {
    this.stage = stage;
    this.emitState();
  }

  private setStatus(status: string): void {
    this.status = status;
    this.emitState();
  }

  private logEvent(event: string): void {
    const time = new Date().toLocaleTimeString();
    this.eventLog = [`${time}  ${event}`, ...this.eventLog].slice(0, 16);
    this.emitState();
  }

  private appendMessage(role: 'interviewer' | 'candidate', text: string): void {
    this.messages = [...this.messages, { id: ++this.messageSeq, role, text }];
    this.emitState();
  }

  private clearTimers(): void {
    if (this.finalizeTimer) {
      clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
    }
  }

  private clearActiveAudio(): void {
    if (this.currentAudio) {
      cancelAudio(this.currentAudio);
      this.currentAudio = null;
    }
  }

  private cancelPlayback(): void {
    ++this.playbackToken;
    this.synthesisAbort?.abort(); this.synthesisAbort = null;
    if (this.playbackTimer !== null) clearTimeout(this.playbackTimer);
    this.playbackTimer = null;
    this.clearActiveAudio();
  }

  public async startSession(): Promise<void> {
    if (this.isRunning || this.disposed || !this.canContinue()) return;

    this.isRunning = true;
    const currentSession = ++this.sessionId;
    this.interruptedCount = 0;
    this.latencyMs = null;
    this.messages = [];
    this.eventLog = [];
    this.turnCount = 0;
    this.answerSentAt = null;
    this.inputMode = 'voice';
    this.draftEdited = false;
    this.audioEnabled = true;
    this.draft = '';
    this.vadSpeech = false;
    this.microphoneActive = false;

    this.setStage('setup');
    this.setStatus('Initializing voice pipeline and testing audio input capabilities…');
    this.logEvent(`Session #${currentSession} starting`);

    if (!this.isCurrent(currentSession)) return;
    const hasSpeechRecognition = isSpeechRecognitionSupported();
    let voiceInputAvailable = false;
    const vad = new VADAdapter({
      onSpeechStart: () => {
        if (this.isCurrent(currentSession)) this.handleVoiceStart();
      },
      onSpeechEnd: () => {
        if (this.isCurrent(currentSession)) this.handleVoiceEnd();
      },
      onVADMisfire: () => {
        if (!this.isCurrent(currentSession)) return;
        this.vadSpeech = false;
        this.emitState();
      },
    });
    this.vadAdapter = vad;

    if (hasSpeechRecognition) {
      try {
        const recOk = this.prepareRecognition();
        if (recOk) {
          const vadOk = await vad.initialize(this.vadOptions);
          if (!this.isCurrent(currentSession)) {
            // Obsolete or stopped session: do not touch resources owned by subsequent sessions
            return;
          }

          if (vadOk) {
            const currentVadGen = vad.getStatus().generation;
            const started = await vad.start(currentVadGen);
            if (!this.isCurrent(currentSession)) {
              return;
            }

            if (started) {
              this.microphoneActive = true;
              voiceInputAvailable = true;
              this.logEvent('Silero VAD initialized · microphone active');
            } else {
              this.microphoneActive = false;
              voiceInputAvailable = false;
              this.logEvent('Silero VAD start failed; falling back to typed-only mode');
            }
          } else {
            this.logEvent('VAD initialization returned false; falling back to typed-only mode');
          }
        }
      } catch {
        if (!this.isCurrent(currentSession)) {
          // Late rejection belonging to an obsolete/stopped session must not alter state
          return;
        }
        this.logEvent('Voice input initialization failed; falling back to typed mode');
      }
    } else {
      this.logEvent('Browser SpeechRecognition unsupported; operating in typed-only mode');
    }

    if (!this.isCurrent(currentSession)) {
      return;
    }

    if (voiceInputAvailable) {
      this.inputMode = 'voice';
    } else {
      this.inputMode = 'typed_only';
      this.microphoneActive = false;
      this.releaseRecognition();
      void vad.destroy(vad.getStatus().generation);
      this.setStatus(
        'Microphone / SpeechRecognition unavailable. Running in typed-answer mode. Type your answers below.',
      );
    }

    await this.requestQuestion({ kind: 'initial', sessionId: currentSession });
  }

  private releaseSession(): void {
    // Invalidate ownership before any adapter callback or abort listener can run.
    ++this.sessionId;
    this.isRunning = false;
    const request = this.pendingRequest;
    this.pendingRequest = null;
    request?.abort();
    this.cancelPlayback();
    this.clearTimers();
    this.releaseRecognition();
    const vad = this.vadAdapter;
    this.vadAdapter = null;
    if (vad) void vad.cleanup(vad.getStatus().generation);
    this.vadSpeech = false;
    this.microphoneActive = false;
    this.answerSentAt = null;
  }

  public stopSession(): void {
    if (this.disposed) return;
    this.releaseSession();
    this.setStage('stopped');
    this.setStatus('Session stopped. Local voice resources released.');
    this.logEvent('Session stopped');
  }

  public manualInterrupt(): void {
    if (!this.isCurrent(this.sessionId)) return;
    if (this.stage === 'speaking' || this.stage === 'generating') {
      this.interruptedCount++;
      this.logEvent('Manual interruption');
      this.cancelPlayback();
      this.draft = '';
      this.setStage('listening');
      this.setStatus(
        this.inputMode === 'voice'
          ? 'Audio stopped. You may speak or type.'
          : 'Audio stopped. Please type your answer below.',
      );
      if (this.inputMode === 'voice') {
        this.startRecognition();
      }
    }
  }

  public reset(): void {
    if (this.disposed) return;
    if (this.isRunning) {
      this.stopSession();
    }
    this.messages = [];
    this.eventLog = [];
    this.draft = '';
    this.interruptedCount = 0;
    this.latencyMs = null;
    this.vadSpeech = false;
    this.microphoneActive = false;
    this.inputMode = 'voice';
    this.setStage('idle');
    this.setStatus('Ready to start a new conversation.');
  }

  public updateDraft(text: string): void {
    if (!this.isCurrent(this.sessionId) || (this.stage !== 'listening' && this.stage !== 'processing')) return;
    // An explicitly edited candidate answer is authoritative for this turn.
    // Never overwrite it with a late browser recognition callback.
    if (!this.autoSubmitOnPause && this.inputMode === 'voice') {
      this.draftEdited = true;
      this.releaseRecognition();
      this.setStatus('Dictation paused for this answer. Edit the transcript and submit when ready.');
    }
    this.draft = text;
    this.emitState();
  }

  /** Switch input/output to text without cancelling an already-dispatched turn. */
  public useTypedFallback(): void {
    if (!this.isCurrent(this.sessionId) || this.stage === 'setup') return;
    this.audioEnabled = false;
    this.inputMode = 'typed_only';
    this.vadSpeech = false;
    this.microphoneActive = false;
    this.releaseRecognition();
    const vad = this.vadAdapter;
    this.vadAdapter = null;
    if (vad) void vad.cleanup(vad.getStatus().generation);
    this.clearTimers();
    this.cancelPlayback();
    if (this.stage === 'speaking' || this.stage === 'generating' || this.stage === 'processing') {
      this.setStage('listening');
    }
    this.setStatus('Voice disabled. Continue with typed answers in this interview.');
  }

  /** Explicit finalization: capture one immutable answer before awaiting the source. */
  public async submitAnswer(text: string): Promise<void> {
    const answer = this.autoSubmitOnPause ? text.trim() : text;
    if (
      !this.isCurrent(this.sessionId) ||
      !answer.trim() ||
      this.pendingRequest ||
      (this.stage !== 'listening' && this.stage !== 'processing')
    ) {
      return;
    }

    const sessionId = this.sessionId;
    // Lock immediately, including against timer/manual-send races and stale STT events.
    this.stage = 'requesting';
    this.clearTimers();
    this.releaseRecognition();
    this.cancelPlayback();
    this.vadSpeech = false;
    this.draft = '';
    this.draftEdited = false;
    this.answerSentAt = performance.now();
    const turnNumber = ++this.turnCount;
    this.appendMessage('candidate', answer);
    await this.requestQuestion({ kind: 'answer', sessionId, turnNumber, answer });
  }

  private async requestQuestion(request: TurnRequest): Promise<void> {
    if (!this.isCurrent(request.sessionId) || this.pendingRequest) return;
    const operation = new AbortController();
    this.pendingRequest = operation;
    const { signal } = operation;
    // Abort is a local cancellation signal, not confirmation of remote rollback.
    // The timeout is a laboratory safety bound; future transport owns reconciliation.
    const timeout = setTimeout(() => operation.abort(), 30_000);
    let rejectOnAbort: (() => void) | undefined;
    let question: string;
    try {
      const cancelled = new Promise<never>((_, reject) => {
        rejectOnAbort = () => reject(new Error('Turn request cancelled'));
        signal.addEventListener('abort', rejectOnAbort, { once: true });
      });
      this.setStage('requesting');
      this.setStatus('Waiting for interviewer question…');
      if (signal.aborted || !this.isCurrent(request.sessionId)) {
        // Do not wait for the request timer after ownership has been lost.
        operation.abort();
        await cancelled;
        return;
      }
      const response = await Promise.race([
        Promise.resolve().then(() => {
          if (signal.aborted) throw new Error('Turn request cancelled');
          return this.turnSource.request(request, signal);
        }),
        cancelled,
      ]);
      if (!this.isCurrent(request.sessionId) || this.pendingRequest !== operation) return;
      if (signal.aborted) throw new Error('Turn request cancelled');
      if (response === TERMINAL_VOICE_TURN) {
        this.releaseSession();
        this.draft = '';
        this.setStage('completed');
        this.setStatus('Interview ended. Check the server-confirmed result.');
        return;
      }
      if (typeof response !== 'string' || !response.trim() || response.length > 4000) {
        throw new Error('Invalid turn response');
      }
      question = response.trim();
    } catch {
      if (this.isCurrent(request.sessionId) && this.pendingRequest === operation) {
        // Never automatically retry a possibly committed answer, or invent a question.
        this.releaseSession();
        this.setStage('error');
        this.setStatus(request.kind === 'answer'
          ? 'Interviewer question unavailable. Session stopped; answer outcome is unconfirmed. Reset or start a new conversation.'
          : 'Initial interviewer question unavailable. Session stopped. Reset or start a new conversation.');
      }
      return;
    } finally {
      clearTimeout(timeout);
      if (rejectOnAbort) signal.removeEventListener('abort', rejectOnAbort);
      if (this.pendingRequest === operation) this.pendingRequest = null;
    }
    if (!this.isCurrent(request.sessionId)) return;
    this.appendMessage('interviewer', question);
    if (!this.isCurrent(request.sessionId)) return;
    this.logEvent('Interviewer question received');
    await this.speak(question, request.sessionId);
  }

  private async speak(text: string, sessionGen: number): Promise<void> {
    if (!this.isCurrent(sessionGen)) return;
    if (!this.audioEnabled) {
      this.setStage('listening');
      this.setStatus('Your turn. Type your answer and submit when ready.');
      return;
    }
    const currentToken = ++this.playbackToken;
    const synthesis = new AbortController(); this.synthesisAbort = synthesis;

    this.setStage('generating');
    if (this.inputMode === 'voice') {
      this.recognitionAdapter?.stop(false);
    }
    this.setStatus('Synthesizing interviewer speech locally with Kokoro (ONNX)…');

    if (!this.isCurrent(sessionGen) || this.playbackToken !== currentToken) return;
    const startMs = performance.now();
    try {
      let rejectAbort: (() => void) | undefined;
      const timer = setTimeout(() => synthesis.abort(), 30_000);
      let output: Awaited<ReturnType<typeof synthesizeKokoro>>;
      try {
        const cancelled = new Promise<never>((_, reject) => {
          rejectAbort = () => reject(new Error('Synthesis cancelled'));
          synthesis.signal.addEventListener('abort', rejectAbort, { once: true });
        });
        if (synthesis.signal.aborted) throw new Error('Synthesis cancelled');
        output = await Promise.race([synthesizeKokoro(text, this.voice, synthesis.signal), cancelled]);
      } finally {
        clearTimeout(timer);
        if (rejectAbort) synthesis.signal.removeEventListener('abort', rejectAbort);
        if (this.synthesisAbort === synthesis) this.synthesisAbort = null;
      }

      if (
        !this.isCurrent(sessionGen) ||
        this.playbackToken !== currentToken
      ) {
        return;
      }

      const playbackFailed = () => {
        if (this.playbackToken !== currentToken || !this.isCurrent(sessionGen)) return;
        this.cancelPlayback();
        this.setStage('listening');
        this.setStatus('Kokoro audio playback failed or timed out. Continue with your answer.');
        if (this.inputMode === 'voice') this.startRecognition();
      };
      this.playbackTimer = setTimeout(playbackFailed, 15_000);
      const audio = playAudioBlob(output.blob, {
        onPlaying: () => {
          if (this.playbackToken !== currentToken || !this.isCurrent(sessionGen)) return;
          if (this.playbackTimer !== null) clearTimeout(this.playbackTimer);
          this.playbackTimer = setTimeout(playbackFailed, 180_000);
          this.setStage('speaking');
          this.setStatus(
            this.inputMode === 'voice'
              ? 'AI speaking. Speak into microphone to interrupt it. Use headphones.'
              : 'AI speaking. Listen or type your answer below.',
          );
          if (this.answerSentAt !== null) {
            this.latencyMs = Math.round(performance.now() - this.answerSentAt);
            this.answerSentAt = null;
          }
          this.logEvent(
            `Kokoro playback · ${Math.round(performance.now() - startMs)}ms after synthesis start`,
          );
        },
        onEnded: () => {
          if (this.playbackToken !== currentToken || !this.isCurrent(sessionGen)) {
            return;
          }
          this.cancelPlayback();
          this.setStage('listening');
          this.setStatus(
            this.inputMode === 'voice'
              ? this.autoSubmitOnPause
                ? 'Your turn. Speak naturally; pause to send your answer.'
                : 'Your turn. Speak naturally, then click Send Answer when ready.'
              : 'Your turn. Type your answer and click Send Answer.',
          );
          this.draft = '';
          if (this.inputMode === 'voice') {
            this.startRecognition();
          }
        },
        onError: playbackFailed,
      });
      if (this.playbackToken === currentToken && this.isCurrent(sessionGen)) {
        this.currentAudio = audio;
      } else {
        cancelAudio(audio);
      }
    } catch {
      if (
        this.playbackToken !== currentToken ||
        !this.isCurrent(sessionGen)
      ) {
        return;
      }
      this.cancelPlayback();
      this.setStage('listening');
      this.setStatus('Kokoro synthesis unavailable. Please type your answer below.');
      if (this.inputMode === 'voice') {
        this.startRecognition();
      }
    }
  }

  private handleVoiceStart(): void {
    if (!this.isCurrent(this.sessionId) || this.inputMode !== 'voice' || this.stage === 'requesting' || this.stage === 'setup') return;
    this.vadSpeech = true;
    this.emitState();

    if (this.stage === 'processing' && this.finalizeTimer) {
      clearTimeout(this.finalizeTimer);
      this.finalizeTimer = null;
      this.setStage('listening');
      this.setStatus('You continued speaking. Keeping your answer open…');
      this.startRecognition();
      return;
    }

    if (this.stage === 'speaking' || this.stage === 'generating') {
      this.logEvent('Barge-in detected: AI voice interrupted');
      this.interruptedCount++;
      this.cancelPlayback();
      this.recognitionAdapter?.stop(false);
      this.draft = '';
      this.setStage('listening');
      this.setStatus('Interruption detected. Listening to you now…');
      this.startRecognition();
    } else if (this.stage === 'listening') {
      this.clearTimers();
      this.startRecognition();
    }
  }

  private handleVoiceEnd(): void {
    if (!this.isCurrent(this.sessionId) || this.inputMode !== 'voice' || this.stage === 'requesting' || this.stage === 'setup') return;
    this.vadSpeech = false;
    this.emitState();

    if (this.stage !== 'listening') return;
    if (!this.autoSubmitOnPause) {
      this.setStatus('Pause detected. Continue speaking or click Send Answer when ready.');
      return;
    }

    this.setStage('processing');
    this.setStatus('Pause detected. Waiting for final transcript…');
    this.recognitionAdapter?.stop(true);

    const session = this.sessionId;
    this.finalizeTimer = setTimeout(() => {
      if (!this.isCurrent(session) || this.stage !== 'processing') return;
      this.finalizeTimer = null;

      const latest = this.draft.trim();
      if (latest) {
        void this.submitAnswer(latest);
      } else {
        this.setStage('listening');
        this.setStatus('Speech detected but no words recognized. Retry or type below.');
        this.startRecognition();
      }
    }, 650);
  }

  private handleTranscript(transcript: RecognitionTranscript): void {
    if (
      !this.isCurrent(this.sessionId) ||
      this.draftEdited ||
      (this.stage !== 'listening' && this.stage !== 'processing')
    ) {
      return;
    }
    this.draft = transcript.display;
    this.emitState();
  }

  private handleRecognitionError(error: string, isPermissionDenied: boolean): void {
    if (!this.isCurrent(this.sessionId) || this.inputMode !== 'voice') return;
    if (isPermissionDenied || ['audio-capture', 'network', 'service-not-allowed', 'language-not-supported', 'bad-grammar', 'unavailable', 'start-timeout', 'start-failed', 'stop-failed', 'stop-timeout', 'restart-limit', 'transcript-limit'].includes(error)) {
      const vad = this.vadAdapter;
      this.vadAdapter = null;
      this.inputMode = 'typed_only';
      this.microphoneActive = false;
      this.vadSpeech = false;

      // Stop speech recognition and release recognition resources
      this.releaseRecognition();
      this.clearTimers();
      if (this.stage === 'processing') this.setStage('listening');

      // Dispose only this session's detector.
      if (vad) void vad.destroy(vad.getStatus().generation);

      this.setStatus(
        isPermissionDenied ? 'Microphone/SpeechRecognition permission was denied. Switched to typed-answer mode.' : 'Speech recognition unavailable. Switched to typed-answer mode.',
      );
      this.logEvent('Voice input unavailable; pipeline disposed; switched to typed-only mode');
      this.emitState();
    } else if (error !== 'aborted' && error !== 'no-speech') {
      this.logEvent('Speech recognition warning');
    }
  }

  public cleanup(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onStateChange = undefined;
    this.releaseSession();
    this.stage = 'stopped';
    this.status = 'Session disposed.';
    this.messages = [];
    this.draft = '';
    this.eventLog = [];
  }
}

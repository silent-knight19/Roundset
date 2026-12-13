import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';
import type { VoiceControllerState, VoiceMessage } from '../voice/conversationController';
import type { TurnSource, TurnRequest } from '../voice/turnSource';
import { TERMINAL_VOICE_TURN } from '../voice/turnOutcome';

type Controller = ReturnType<VoiceRuntime['create']>;

interface BrowserSpeechRecognition extends EventTarget {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((ev: { results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((ev: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

function getSpeechRecognitionCtor(): (new () => BrowserSpeechRecognition) | null {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as Record<string, unknown>;
  return (w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null) as (new () => BrowserSpeechRecognition) | null;
}

/**
 * Zero-asset production voice runtime using native Browser SpeechSynthesis + Web Speech Recognition.
 * Preserves bundle isolation (no WASM/ONNX assets in production dist/) while supporting
 * natural conversational turn-taking, barge-in, and typed fallback.
 */
export const browserVoiceRuntime: VoiceRuntime = {
  async warmup(options) {
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Browser speech synthesis ready.');
  },
  create({ turnSource, canContinue, onStateChange }: {
    turnSource: TurnSource;
    canContinue: () => boolean;
    onStateChange: (state: VoiceControllerState) => void;
  }): Controller {
    let disposed = false;
    let recognition: BrowserSpeechRecognition | null = null;
    let draft = '';
    let messages: VoiceMessage[] = [];
    let currentStage: VoiceControllerState['stage'] = 'idle';
    let silenceTimer: number | null = null;
    let turnNumber = 0;
    let msgId = 1;
    let interruptedCount = 0;
    const sessionId = 1;
    const activeAbort = new AbortController();

    const emit = (patch: Partial<VoiceControllerState>) => {
      if (disposed) return;
      currentStage = patch.stage ?? currentStage;
      onStateChange({
        stage: currentStage,
        status: patch.status ?? 'Ready',
        voice: 'browser-default',
        inputMode: getSpeechRecognitionCtor() ? 'voice' : 'typed_only',
        draft,
        messages,
        interruptedCount,
        latencyMs: null,
        vadSpeech: false,
        microphoneActive: currentStage === 'listening',
        modelDevice: 'web-speech',
        eventLog: [],
        ...patch,
      });
    };

    const stopSpeech = () => {
      if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
    };

    const stopRec = () => {
      if (silenceTimer !== null) {
        window.clearTimeout(silenceTimer);
        silenceTimer = null;
      }
      try {
        recognition?.abort();
      } catch {
        // ignore
      }
      recognition = null;
    };

    const speak = (text: string): Promise<void> =>
      new Promise((resolve) => {
        if (disposed || typeof window === 'undefined' || !('speechSynthesis' in window)) {
          resolve();
          return;
        }
        stopSpeech();
        const utter = new SpeechSynthesisUtterance(text);
        utter.rate = 1.02;
        utter.onend = () => resolve();
        utter.onerror = () => resolve();
        emit({ stage: 'speaking', status: 'Ellis is speaking' });
        window.speechSynthesis.speak(utter);
      });

    const startListening = () => {
      if (disposed || !canContinue()) return;
      const Ctor = getSpeechRecognitionCtor();
      if (!Ctor) {
        emit({ stage: 'listening', inputMode: 'typed_only', status: 'Typed input ready' });
        return;
      }
      stopRec();
      const rec = new Ctor();
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = 'en-US';
      rec.onresult = (ev) => {
        if (disposed) return;
        let finals = '';
        let interim = '';
        for (let i = 0; i < ev.results.length; i++) {
          const r = ev.results[i];
          if (!r?.[0]) continue;
          if (r.isFinal) finals += r[0].transcript + ' ';
          else interim += r[0].transcript;
        }
        draft = (finals.trim() + (interim ? ' ' + interim : '')).trim();
        emit({ stage: 'listening', draft, vadSpeech: Boolean(interim), status: 'Listening…' });
        if (silenceTimer !== null) window.clearTimeout(silenceTimer);
        if (finals.trim().length >= 8) {
          silenceTimer = window.setTimeout(() => {
            if (!disposed && draft.trim().length >= 8) {
              void submitInternal(draft.trim());
            }
          }, 2600);
        }
      };
      rec.onerror = () => {
        if (!disposed) emit({ stage: 'listening', inputMode: 'typed_only', status: 'Typed fallback active' });
      };
      recognition = rec;
      try {
        rec.start();
        emit({ stage: 'listening', status: 'Listening for your answer' });
      } catch {
        emit({ stage: 'listening', inputMode: 'typed_only', status: 'Typed fallback active' });
      }
    };

    const handleTurn = async (req: TurnRequest) => {
      const res = await turnSource.request(req, activeAbort.signal);
      if (disposed) return;
      if (res === TERMINAL_VOICE_TURN) {
        emit({ stage: 'completed', status: 'Interview finished' });
        return;
      }
      const text = typeof res === 'string' ? res : typeof (res as { text?: unknown })?.text === 'string' ? (res as { text: string }).text : '';
      if (!text) {
        emit({ stage: 'error', status: 'Unable to load next question' });
        return;
      }
      turnNumber += 1;
      messages = [...messages, { id: msgId++, role: 'interviewer', text }];
      await speak(text);
      if (!disposed && canContinue()) startListening();
    };

    const submitInternal = async (text: string) => {
      if (disposed || !canContinue() || !text.trim()) return;
      stopRec();
      stopSpeech();
      messages = [...messages, { id: msgId++, role: 'candidate', text: text.trim() }];
      draft = '';
      emit({ stage: 'requesting', draft: '', status: 'Submitting answer…' });
      try {
        await handleTurn({ kind: 'answer', sessionId, turnNumber, answer: text.trim() });
      } catch (err) {
        if (!disposed) emit({ stage: 'error', status: err instanceof Error ? err.message : 'Turn failed' });
      }
    };

    return {
      async startSession() {
        if (disposed || !canContinue()) return;
        emit({ stage: 'requesting', status: 'Starting interview…' });
        try {
          await handleTurn({ kind: 'initial', sessionId });
        } catch (err) {
          if (!disposed) emit({ stage: 'error', status: err instanceof Error ? err.message : 'Start failed' });
        }
      },
      async submitAnswer(answerText?: string) {
        const text = (answerText ?? draft).trim();
        if (text) await submitInternal(text);
      },
      updateDraft(text: string) {
        draft = text;
        emit({ draft: text });
      },
      manualInterrupt() {
        interruptedCount += 1;
        stopSpeech();
        if (!disposed && canContinue()) startListening();
      },
      useTypedFallback() {
        stopRec();
        emit({ inputMode: 'typed_only', stage: 'listening', status: 'Typed input mode' });
      },
      cleanup() {
        disposed = true;
        activeAbort.abort();
        stopRec();
        stopSpeech();
      },
    };
  },
};

import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';
import type { VoiceControllerState, VoiceMessage } from '../voice/conversationController';
import { VoiceRecognitionAdapter } from '../voice/recognition';
import type { TurnRequest } from '../voice/turnSource';
import { TERMINAL_VOICE_TURN } from '../voice/turnOutcome';

const BROWSER_PLAYBACK_TIMEOUT_MS = 45_000;

/** Browser fallback for the authenticated voice workspace. Uses the shared
 * recognition lifecycle and only plays interviewer text through local voices. */
export const browserVoiceRuntime: VoiceRuntime = {
  async warmup(options) {
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Browser voice workspace ready.');
  },
  create({ turnSource, canContinue, onStateChange }) {
    let disposed = false;
    let recognition: VoiceRecognitionAdapter | null = null;
    let finishSpeech: (() => void) | null = null;
    let draft = '';
    let messages: VoiceMessage[] = [];
    let currentStage: VoiceControllerState['stage'] = 'idle';
    let inputMode: VoiceControllerState['inputMode'] = 'voice';
    let microphoneActive = false;
    let turnNumber = 0;
    let msgId = 1;
    let interruptedCount = 0;
    const sessionId = 1;
    const activeAbort = new AbortController();
    const current = () => !disposed && canContinue();

    const emit = (stage: VoiceControllerState['stage'], status: string) => {
      if (!current()) return;
      currentStage = stage;
      onStateChange({
        stage, status, voice: 'browser-local', inputMode, draft, messages,
        interruptedCount, latencyMs: null, vadSpeech: false, microphoneActive,
        modelDevice: 'web-speech', eventLog: [],
      });
    };

    const releaseRecognition = () => {
      recognition?.cleanup();
      recognition = null;
      microphoneActive = false;
    };

    const typedFallback = (status: string) => {
      releaseRecognition();
      inputMode = 'typed_only';
      emit('listening', status);
    };

    const startListening = () => {
      if (!current()) return;
      if (inputMode === 'typed_only') {
        emit('listening', 'Typed input ready');
        return;
      }
      releaseRecognition();
      const adapter: VoiceRecognitionAdapter = new VoiceRecognitionAdapter({
        canContinue: () => current() && recognition === adapter,
        onStart() {
          microphoneActive = true;
          emit('listening', 'Listening for your answer');
        },
        onEnd() {
          microphoneActive = false;
          emit('listening', 'Reconnecting dictation');
        },
        onTranscript(transcript) {
          draft = transcript.display;
          emit('listening', 'Listening for your answer');
        },
        onError() {
          typedFallback('Dictation unavailable. Edit or type your answer.');
        },
      });
      recognition = adapter;
      if (!adapter.initialize({ lang: 'en-US' })) {
        typedFallback('Dictation unavailable. Type your answer.');
        return;
      }
      emit('listening', 'Starting dictation');
      adapter.start();
    };

    const speak = (text: string): Promise<void> => {
      if (!current() || typeof window === 'undefined' || !window.speechSynthesis ||
          typeof SpeechSynthesisUtterance === 'undefined') return Promise.resolve();
      const synth = window.speechSynthesis;
      const voices = synth.getVoices().filter(voice => voice.localService && voice.lang.toLowerCase().startsWith('en'));
      const voice = voices.find(voice => voice.default) ?? voices[0];
      if (!voice) return Promise.resolve();
      return new Promise(resolve => {
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.voice = voice;
        utterance.rate = 1.02;
        const settle = () => {
          if (finishSpeech !== cancel) return false;
          window.clearTimeout(timer);
          utterance.onend = null;
          utterance.onerror = null;
          finishSpeech = null;
          resolve();
          return true;
        };
        const cancel = () => {
          if (!settle()) return;
          try { synth.cancel(); } catch { /* Playback is already detached. */ }
        };
        const timer = window.setTimeout(cancel, BROWSER_PLAYBACK_TIMEOUT_MS);
        finishSpeech = cancel;
        utterance.onend = settle;
        utterance.onerror = settle;
        emit('speaking', 'Ellis is speaking');
        try { synth.speak(utterance); } catch { settle(); }
      });
    };

    const handleTurn = async (request: TurnRequest) => {
      const response = await turnSource.request(request, activeAbort.signal);
      if (!current()) return;
      if (response === TERMINAL_VOICE_TURN) {
        emit('completed', 'Interview finished');
        return;
      }
      const text = typeof response === 'string' ? response
        : response && typeof response === 'object' && 'text' in response && typeof response.text === 'string'
          ? response.text : '';
      if (!text) {
        emit('error', 'Unable to load next question');
        return;
      }
      turnNumber += 1;
      draft = '';
      messages = [...messages, { id: msgId++, role: 'interviewer', text }];
      await speak(text);
      if (current()) startListening();
    };

    return {
      async startSession() {
        if (!current() || currentStage !== 'idle') return;
        emit('requesting', 'Starting interview');
        try {
          await handleTurn({ kind: 'initial', sessionId });
        } catch {
          emit('error', 'Unable to start voice. Recover the session.');
        }
      },
      async submitAnswer(answerText?: string) {
        const answer = (answerText ?? draft).trim();
        if (!current() || currentStage !== 'listening' || !answer) return;
        releaseRecognition();
        messages = [...messages, { id: msgId++, role: 'candidate', text: answer }];
        emit('requesting', 'Submitting answer');
        try {
          await handleTurn({ kind: 'answer', sessionId, turnNumber, answer });
        } catch {
          emit('error', 'Answer submission is unconfirmed. Recover the session.');
        }
      },
      updateDraft(text: string) {
        if (!current() || currentStage !== 'listening') return;
        releaseRecognition();
        draft = text;
        emit('listening', 'Editing answer');
      },
      manualInterrupt() {
        if (!current() || currentStage !== 'speaking' || !finishSpeech) return;
        interruptedCount += 1;
        finishSpeech();
      },
      useTypedFallback() {
        if (!current() || (currentStage !== 'listening' && currentStage !== 'speaking')) return;
        finishSpeech?.();
        typedFallback('Typed input ready');
      },
      cleanup() {
        disposed = true;
        activeAbort.abort();
        releaseRecognition();
        finishSpeech?.();
      },
    };
  },
};

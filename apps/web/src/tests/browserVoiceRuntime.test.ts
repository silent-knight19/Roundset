// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { browserVoiceRuntime } from '../lib/interview/browserVoiceRuntime';
import type { VoiceControllerState } from '../lib/voice/conversationController';
import type { BrowserSpeechRecognition, SpeechRecognitionEventLike } from '../lib/voice/recognition';

const grammarResult = (text: string): SpeechRecognitionEventLike => ({
  results: [{ isFinal: true, length: 1, 0: { transcript: text } }],
});

class Recognition implements BrowserSpeechRecognition {
  static instances: Recognition[] = [];
  continuous = false;
  interimResults = false;
  lang = '';
  onstart: BrowserSpeechRecognition['onstart'] = null;
  onend: BrowserSpeechRecognition['onend'] = null;
  onerror: BrowserSpeechRecognition['onerror'] = null;
  onresult: BrowserSpeechRecognition['onresult'] = null;
  start = vi.fn(() => this.onstart?.());
  stop = vi.fn();
  abort = vi.fn();
  constructor() { Recognition.instances.push(this); }
}

function fixture() {
  const request = vi.fn().mockResolvedValue('Explain the approach.');
  const state = vi.fn<(value: VoiceControllerState) => void>();
  const canContinue = vi.fn(() => true);
  return {
    request, state, canContinue,
    controller: browserVoiceRuntime.create({ turnSource: { request }, onStateChange: state, canContinue }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  Recognition.instances = [];
  vi.stubGlobal('SpeechRecognition', Recognition);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('authenticated browser voice runtime wiring', () => {
  it('preserves transcript across native restart and waits for an explicit answer', async () => {
    const { controller, request, state } = fixture();
    try {
      await controller.startSession();
      const first = Recognition.instances[0]!;
      first.onresult?.(grammarResult('First response.'));
      first.onend?.();
      await vi.advanceTimersByTimeAsync(350);
      const next = Recognition.instances[1]!;
      expect(next.start).toHaveBeenCalledOnce();
      next.onresult?.(grammarResult('Second phrase.'));
      await vi.advanceTimersByTimeAsync(3000);
      expect(request).toHaveBeenCalledTimes(1);
      expect(state.mock.lastCall?.[0].draft).toBe('First response. Second phrase.');
      await Promise.all([controller.submitAnswer(state.mock.lastCall?.[0].draft ?? ''), controller.submitAnswer(state.mock.lastCall?.[0].draft ?? '')]);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request.mock.lastCall?.[0]).toMatchObject({ kind: 'answer', answer: 'First response. Second phrase.' });
    } finally { controller.cleanup(); }
  });

  it('keeps a manual edit and ignores stale native results', async () => {
    const { controller, state, request } = fixture();
    try {
      await controller.startSession();
      const rec = Recognition.instances[0]!;
      const lateResult = rec.onresult;
      controller.updateDraft('Corrected input');
      expect(rec.abort).toHaveBeenCalledOnce();
      lateResult?.(grammarResult('A late browser result.'));
      expect(state.mock.lastCall?.[0]).toMatchObject({ draft: 'Corrected input', microphoneActive: false });
      await controller.submitAnswer(state.mock.lastCall?.[0].draft ?? '');
      expect(request.mock.lastCall?.[0]).toMatchObject({ kind: 'answer', answer: 'Corrected input' });
    } finally { controller.cleanup(); }
  });

  it('cancels local playback on interruption and ignores its delayed completion', async () => {
    const local = { localService: true, lang: 'en-US', default: false };
    const remote = { localService: false, lang: 'en-US', default: true };
    let complete: (() => void) | undefined;
    const speechSynthesis = {
      getVoices: () => [remote, local],
      speak: vi.fn((utterance: SpeechSynthesisUtterance) => {
        const end = utterance.onend;
        complete = () => end?.call(utterance, new Event('end') as SpeechSynthesisEvent);
      }),
      cancel: vi.fn(),
    };
    vi.stubGlobal('speechSynthesis', speechSynthesis);
    vi.stubGlobal('SpeechSynthesisUtterance', class {
      onend: (() => void) | null = null;
      onerror: (() => void) | null = null;
    });
    const { controller, state } = fixture();
    try {
      const starting = controller.startSession();
      await Promise.resolve();
      expect(speechSynthesis.speak.mock.lastCall?.[0].voice).toBe(local);
      expect(Recognition.instances).toHaveLength(0);
      controller.manualInterrupt();
      await starting;
      const previousCompletion = complete;
      const nextTurn = controller.submitAnswer('Continue to the next question');
      await Promise.resolve();
      previousCompletion?.();
      controller.manualInterrupt();
      await nextTurn;
      expect(speechSynthesis.cancel).toHaveBeenCalledTimes(2);
      expect(Recognition.instances).toHaveLength(2);
      expect(state.mock.lastCall?.[0]).toMatchObject({
        stage: 'listening', microphoneActive: true, interruptedCount: 2,
      });
    } finally { controller.cleanup(); }
  });

  it('stops recognition when processing permission expires', async () => {
    const { controller, state, canContinue } = fixture();
    try {
      await controller.startSession();
      const rec = Recognition.instances[0]!;
      const count = state.mock.calls.length;
      canContinue.mockReturnValue(false);
      rec.onresult?.(grammarResult('A stale result.'));
      expect(rec.abort).toHaveBeenCalledOnce();
      expect(state).toHaveBeenCalledTimes(count);
    } finally { controller.cleanup(); }
  });
});

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ConversationController } from '../lib/voice/conversationController';
import * as recognitionModule from '../lib/voice/recognition';
import * as vadModule from '../lib/voice/vad';
import * as ttsModule from '../lib/voice/tts';
import { INITIAL_QUESTION } from '../lib/voice/scriptedInterviewer';
import { TERMINAL_VOICE_TURN } from '../lib/voice/turnOutcome';
import { createScriptedTurnSource } from '../lib/voice/scriptedTurnSource';
import type { TurnSource } from '../lib/voice/turnSource';

describe('ConversationController', () => {
  let mockRecognitionAdapter: {
    initialize: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    stop: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
    getStatus: ReturnType<typeof vi.fn>;
    callbacks?: recognitionModule.VoiceRecognitionCallbacks;
  };

  let mockVADAdapter: {
    initialize: ReturnType<typeof vi.fn>;
    start: ReturnType<typeof vi.fn>;
    pause: ReturnType<typeof vi.fn>;
    destroy: ReturnType<typeof vi.fn>;
    cleanup: ReturnType<typeof vi.fn>;
    getStatus: ReturnType<typeof vi.fn>;
    callbacks?: vadModule.VADCallbacks;
  };

  let mockActiveAudio: ttsModule.ActiveAudio;
  let audioCallbacks: {
    onPlaying?: () => void;
    onEnded?: () => void;
    onError?: (err: unknown) => void;
  };

  beforeEach(() => {
    vi.useFakeTimers();

    vi.spyOn(recognitionModule, 'isSpeechRecognitionSupported').mockReturnValue(true);

    mockRecognitionAdapter = {
      initialize: vi.fn().mockReturnValue(true),
      start: vi.fn(),
      stop: vi.fn(),
      cleanup: vi.fn(),
      getStatus: vi.fn().mockReturnValue({ isBusy: false, isWanted: false, hasInstance: true }),
    };

    vi.spyOn(recognitionModule, 'VoiceRecognitionAdapter').mockImplementation(
      function (this: unknown, cbs?: recognitionModule.VoiceRecognitionCallbacks) {
        mockRecognitionAdapter.callbacks = cbs;
        return mockRecognitionAdapter as unknown as recognitionModule.VoiceRecognitionAdapter;
      },
    );

    mockVADAdapter = {
      initialize: vi.fn().mockResolvedValue(true),
      start: vi.fn().mockResolvedValue(true),
      pause: vi.fn().mockResolvedValue(undefined),
      destroy: vi.fn().mockResolvedValue(undefined),
      cleanup: vi.fn().mockResolvedValue(undefined),
      getStatus: vi.fn().mockReturnValue({
        isRunning: false,
        isInitializing: false,
        hasInstance: true,
        generation: 1,
        detectorGeneration: 1,
      }),
    };

    vi.spyOn(vadModule, 'VADAdapter').mockImplementation(
      function (this: unknown, cbs?: vadModule.VADCallbacks) {
        mockVADAdapter.callbacks = cbs;
        return mockVADAdapter as unknown as vadModule.VADAdapter;
      },
    );

    vi.spyOn(ttsModule, 'synthesizeKokoro').mockResolvedValue({
      blob: new Blob(['audio']),
      device: 'wasm',
      modelLoadMs: 50,
    });

    mockActiveAudio = {
      player: {
        pause: vi.fn(),
        play: vi.fn().mockResolvedValue(undefined),
      } as unknown as HTMLAudioElement,
      url: 'blob:test-audio-url',
    };

    vi.spyOn(ttsModule, 'playAudioBlob').mockImplementation((_blob, cbs) => {
      audioCallbacks = cbs || {};
      return mockActiveAudio;
    });

    vi.spyOn(ttsModule, 'cancelAudio').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('runs normal scripted question/answer flow (Requirement 5)', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    // 1. Setup completed, AI asks initial Java question
    const msgs1 = controller.getState().messages;
    expect(msgs1).toHaveLength(1);
    expect(msgs1[0]?.text).toBe(INITIAL_QUESTION);
    expect(controller.getState().stage).toBe('generating');

    // 2. Audio plays
    audioCallbacks.onPlaying?.();
    expect(controller.getState().stage).toBe('speaking');

    // 3. Audio finishes, transitions to listening
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');
    expect(mockRecognitionAdapter.start).toHaveBeenCalled();

    // 4. Candidate speaks
    mockVADAdapter.callbacks?.onSpeechStart?.();
    expect(controller.getState().vadSpeech).toBe(true);

    mockRecognitionAdapter.callbacks?.onTranscript?.({
      final: 'Interfaces provide full abstraction and multiple inheritance',
      interim: '',
      display: 'Interfaces provide full abstraction and multiple inheritance',
    });
    expect(controller.getState().draft).toBe(
      'Interfaces provide full abstraction and multiple inheritance',
    );

    // 5. Candidate stops speaking -> processing -> 650ms timer
    mockVADAdapter.callbacks?.onSpeechEnd?.();
    expect(controller.getState().stage).toBe('processing');

    // Advance 650ms timer to trigger answer submission
    await vi.advanceTimersByTimeAsync(650);

    // 6. Scripted follow-up question is selected and spoken
    const msgs2 = controller.getState().messages;
    expect(msgs2).toHaveLength(3);
    expect(msgs2[1]?.role).toBe('candidate');
    expect(msgs2[2]?.role).toBe('interviewer');
    expect(msgs2[2]?.text).toContain(
      'Can you describe a real Java design where using an interface was preferable',
    );
  });

  it('handles user interruption during speech playback (Requirement 6)', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();
    audioCallbacks.onPlaying?.();
    expect(controller.getState().stage).toBe('speaking');

    // User interrupts by speaking while AI is speaking
    mockVADAdapter.callbacks?.onSpeechStart?.();

    expect(controller.getState().interruptedCount).toBe(1);
    expect(controller.getState().stage).toBe('listening');
    expect(ttsModule.cancelAudio).toHaveBeenCalled();
    expect(mockRecognitionAdapter.start).toHaveBeenCalled();
  });

  it('handles repeated interruptions without breaking state (Requirement 7)', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    // Interruption 1
    audioCallbacks.onPlaying?.();
    mockVADAdapter.callbacks?.onSpeechStart?.();
    expect(controller.getState().interruptedCount).toBe(1);
    expect(controller.getState().stage).toBe('listening');

    // Candidate speaks and submits answer
    mockRecognitionAdapter.callbacks?.onTranscript?.({
      final: 'Interruption answer 1',
      interim: '',
      display: 'Interruption answer 1',
    });
    mockVADAdapter.callbacks?.onSpeechEnd?.();
    await vi.advanceTimersByTimeAsync(650);

    // Interruption 2 while next reply is speaking
    audioCallbacks.onPlaying?.();
    mockVADAdapter.callbacks?.onSpeechStart?.();
    expect(controller.getState().interruptedCount).toBe(2);
    expect(controller.getState().stage).toBe('listening');

    // Interruption 3
    controller.manualInterrupt();
    // In listening stage, manual interrupt is a no-op; only active during speaking/generating
    expect(controller.getState().interruptedCount).toBe(2);
  });

  it('aborts cleanly if stop is requested during initialization (Requirement 8)', async () => {
    let resolveInit: (val: boolean) => void = () => {};
    mockVADAdapter.initialize.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInit = resolve;
        }),
    );

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    const startPromise = controller.startSession();

    expect(controller.getState().stage).toBe('setup');

    // User clicks stop while still initializing
    controller.stopSession();
    expect(controller.getState().stage).toBe('stopped');

    // Now async VAD resolves late
    resolveInit(true);
    await startPromise;

    // Must remain stopped; must not start speaking
    expect(controller.getState().stage).toBe('stopped');
    expect(mockVADAdapter.cleanup).toHaveBeenCalled();
  });

  it('discards generated audio if stop occurs during TTS generation (Requirement 9 & 11)', async () => {
    let resolveTTS: (output: ttsModule.TTSOutput) => void = () => {};
    vi.spyOn(ttsModule, 'synthesizeKokoro').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTTS = resolve as unknown as typeof resolveTTS;
        }),
    );

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    const startPromise = controller.startSession();

    // Allow microtasks so startSession reaches TTS synthesis
    await vi.waitFor(() => {
      expect(controller.getState().stage).toBe('generating');
    });

    // Stop session while TTS is in flight
    controller.stopSession();
    expect(controller.getState().stage).toBe('stopped');

    // Stale TTS promise resolves after cancellation
    resolveTTS({
      blob: new Blob(['stale audio']),
      device: 'wasm',
      modelLoadMs: 100,
    });
    await startPromise;

    // Stale audio should never have been played
    expect(ttsModule.playAudioBlob).not.toHaveBeenCalled();
    expect(controller.getState().stage).toBe('stopped');
  });

  it('keeps candidate turn open if speech resumes during the 650ms finalize window', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();

    mockRecognitionAdapter.callbacks?.onTranscript?.({
      final: 'First part of my thought',
      interim: '',
      display: 'First part of my thought',
    });

    // Pause detected -> processing
    mockVADAdapter.callbacks?.onSpeechEnd?.();
    expect(controller.getState().stage).toBe('processing');

    // Candidate speaks again 200ms into the pause window
    vi.advanceTimersByTime(200);
    mockVADAdapter.callbacks?.onSpeechStart?.();

    // Turn is kept open, stage reverts to listening
    expect(controller.getState().stage).toBe('listening');
    expect(controller.getState().status).toContain('Keeping your answer open');

    // Advance beyond 650ms from original pause; turn was NOT submitted
    await vi.advanceTimersByTimeAsync(700);
    expect(controller.getState().messages).toHaveLength(1); // Only initial question
  });

  it('supports manual interruption and manual typed answer submission', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    // Manual interrupt during speaking
    audioCallbacks.onPlaying?.();
    controller.manualInterrupt();
    expect(controller.getState().interruptedCount).toBe(1);
    expect(controller.getState().stage).toBe('listening');

    // Manual typed answer
    controller.updateDraft('Manually typed architectural explanation');
    await controller.submitAnswer('Manually typed architectural explanation');

    const msgs = controller.getState().messages;
    expect(msgs).toHaveLength(3);
    expect(msgs[1]?.text).toBe(
      'Manually typed architectural explanation',
    );
  });

  it('stop during pending initialization does NOT transition to ERROR on late rejection (R2)', async () => {
    let rejectInit: (err: unknown) => void = () => {};
    mockVADAdapter.initialize.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectInit = reject;
        }),
    );

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    const startPromise = controller.startSession();

    expect(controller.getState().stage).toBe('setup');

    // User clicks stop while still initializing
    controller.stopSession();
    expect(controller.getState().stage).toBe('stopped');

    // Late rejection occurs
    rejectInit(new Error('Microphone permission denied'));
    await startPromise;

    // Must remain stopped; must NOT transition to error
    expect(controller.getState().stage).toBe('stopped');
  });

  it('stop followed by immediate restart: previous session late failure does NOT terminate new session (R2)', async () => {
    let rejectFirstInit: (err: unknown) => void = () => {};
    mockVADAdapter.initialize
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirstInit = reject;
          }),
      )
      .mockResolvedValueOnce(true);

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    const session1Promise = controller.startSession();
    expect(controller.getState().stage).toBe('setup');

    controller.stopSession();
    expect(controller.getState().stage).toBe('stopped');

    // Start session 2 immediately
    const session2Promise = controller.startSession();
    await vi.waitFor(() => {
      expect(controller.getState().stage).toBe('generating');
    });

    // Session 1 rejects late
    rejectFirstInit(new Error('Stale failure from session 1'));
    await session1Promise;

    // Session 2 is unaffected and still healthy
    expect(controller.getState().stage).toBe('generating');
    expect(controller.getState().messages).toHaveLength(1);
    await session2Promise;
  });

  it('treats VADAdapter.initialize() === false as failure and enters typed-only mode (R2/R3)', async () => {
    mockVADAdapter.initialize.mockResolvedValueOnce(false);

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    expect(controller.getState().inputMode).toBe('typed_only');
    expect(controller.getState().microphoneActive).toBe(false);
    expect(mockVADAdapter.start).not.toHaveBeenCalled();
    // Still speaks the initial question using Kokoro TTS
    expect(controller.getState().messages[0]?.text).toBe(INITIAL_QUESTION);

    // When audio finishes, status prompts for typed response
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');
    expect(controller.getState().status).toContain('Type your answer');
  });

  it('starts in typed-only mode when SpeechRecognition is unsupported (R3)', async () => {
    vi.spyOn(recognitionModule, 'isSpeechRecognitionSupported').mockReturnValue(false);

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    expect(controller.getState().inputMode).toBe('typed_only');
    expect(controller.getState().microphoneActive).toBe(false);
    expect(mockRecognitionAdapter.initialize).not.toHaveBeenCalled();
    expect(mockVADAdapter.initialize).not.toHaveBeenCalled();

    // Speaks initial question
    audioCallbacks.onPlaying?.();
    expect(controller.getState().stage).toBe('speaking');
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');

    // Candidate types and submits answer
    await controller.submitAnswer('Typed architectural response');
    expect(controller.getState().messages[1]?.text).toBe('Typed architectural response');
    expect(controller.getState().stage).toBe('generating');
  });

  it('handles microphone permission denial gracefully by switching to typed-only mode (R3)', async () => {
    mockVADAdapter.initialize.mockRejectedValueOnce(
      new Error('NotAllowedError: Permission denied'),
    );

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    expect(controller.getState().stage).toBe('generating');
    expect(controller.getState().inputMode).toBe('typed_only');
    expect(controller.getState().microphoneActive).toBe(false);

    // Audio finishes, status prompts for typed response
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');
    expect(controller.getState().status).toContain('Type your answer');
  });

  it('R2-01: Session A initialization resolution never destroys Session B detector', async () => {
    let resolveSessionAInit: (val: boolean) => void = () => {};
    const pendingSessionAPromise = new Promise<boolean>((resolve) => {
      resolveSessionAInit = resolve;
    });

    mockVADAdapter.initialize
      .mockReturnValueOnce(pendingSessionAPromise)
      .mockResolvedValueOnce(true);

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });

    // 1. Begin Session A with VAD initialization pending
    const sessionAPromise = controller.startSession();
    expect(controller.getState().stage).toBe('setup');

    // 2. Stop A
    controller.stopSession();
    expect(controller.getState().stage).toBe('stopped');

    // 3. Start Session B and successfully initialize its detector
    const sessionBPromise = controller.startSession();
    await vi.waitFor(() => {
      expect(controller.getState().stage).toBe('generating');
    });

    // Reset destroy mock call history after session A's stop
    mockVADAdapter.destroy.mockClear();
    mockVADAdapter.cleanup.mockClear();

    // 4. Resolve A's initialization
    resolveSessionAInit(false);
    await sessionAPromise;

    // 5. Assert B's detector remains active, destruction was not called on B, and B continues
    expect(mockVADAdapter.destroy).not.toHaveBeenCalled();
    expect(mockVADAdapter.cleanup).not.toHaveBeenCalled();
    expect(controller.getState().stage).toBe('generating');
    expect(controller.getState().microphoneActive).toBe(true);

    // B continues receiving speech callbacks
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');

    mockVADAdapter.callbacks?.onSpeechStart?.();
    expect(controller.getState().vadSpeech).toBe(true);

    await sessionBPromise;
  });

  it('R2-02: handles VAD startup failure when start() throws or rejects', async () => {
    mockVADAdapter.start.mockRejectedValueOnce(new Error('AudioContext failed to start'));

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    // Must fall back to typed-only mode with microphoneActive = false
    expect(controller.getState().inputMode).toBe('typed_only');
    expect(controller.getState().microphoneActive).toBe(false);
    expect(controller.getState().stage).toBe('generating');

    // Speaks initial question
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');

    // Candidate submits typed answer and receives follow-up
    await controller.submitAnswer('Typed fallback response after start failure');
    expect(controller.getState().messages[1]?.text).toBe(
      'Typed fallback response after start failure',
    );
  });

  it('R2-02: does not mark session active if stopped during pending VAD start', async () => {
    let resolveStart: (val: boolean) => void = () => {};
    mockVADAdapter.start.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveStart = resolve;
      }),
    );

    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    const startPromise = controller.startSession();
    expect(controller.getState().stage).toBe('setup');

    // Stop while start() is in flight
    controller.stopSession();
    expect(controller.getState().stage).toBe('stopped');

    // Late start resolution
    resolveStart(true);
    await startPromise;

    // Must remain stopped; microphoneActive must be false
    expect(controller.getState().stage).toBe('stopped');
    expect(controller.getState().microphoneActive).toBe(false);
  });

  it('R2-03: releases VAD detector and recognition on runtime permission denial while preserving typed flow and draft', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();

    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    expect(controller.getState().stage).toBe('listening');
    expect(controller.getState().microphoneActive).toBe(true);

    // Candidate entered draft text before permission error
    controller.updateDraft('Candidate partially typed text');

    // Trigger runtime permission denial
    mockRecognitionAdapter.callbacks?.onError?.('not-allowed', true);

    // Assert typed-only mode is entered
    expect(controller.getState().inputMode).toBe('typed_only');
    expect(controller.getState().microphoneActive).toBe(false);

    // Assert user-entered draft text is preserved
    expect(controller.getState().draft).toBe('Candidate partially typed text');

    // Assert VAD destruction and recognition cleanup occurred
    expect(mockVADAdapter.destroy).toHaveBeenCalled();
    expect(mockRecognitionAdapter.cleanup).toHaveBeenCalled();

    // Confirm candidate can still submit answer and receive scripted follow-up
    await controller.submitAnswer('Candidate partially typed text');
    const msgs = controller.getState().messages;
    expect(msgs).toHaveLength(3);
    expect(msgs[1]?.text).toBe('Candidate partially typed text');
    expect(msgs[2]?.role).toBe('interviewer');
  });

  it('resets session metrics and state cleanly', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource(), autoSubmitOnPause: true });
    await controller.startSession();
    controller.stopSession();

    controller.reset();
    expect(controller.getState().stage).toBe('idle');
    expect(controller.getState().messages).toHaveLength(0);
    expect(controller.getState().interruptedCount).toBe(0);
    expect(controller.getState().draft).toBe('');
  });

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  function injectedSource() {
    const request = vi.fn<TurnSource['request']>().mockResolvedValueOnce('Initial server-style question');
    return { request };
  }

  async function listeningController(source: TurnSource) {
    const controller = new ConversationController({ turnSource: source });
    await controller.startSession();
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    return controller;
  }

  it('locks one immutable answer during a delayed request, including stale recognition and interruption', async () => {
    const delayed = deferred<unknown>();
    const source = injectedSource();
    source.request.mockReturnValueOnce(delayed.promise);
    const controller = await listeningController(source);
    const oldRecognition = mockRecognitionAdapter.callbacks;
    const first = controller.submitAnswer('One answer');
    const duplicate = controller.submitAnswer('Duplicate');
    controller.manualInterrupt();
    mockVADAdapter.callbacks?.onSpeechStart?.();
    mockVADAdapter.callbacks?.onSpeechEnd?.();
    oldRecognition?.onTranscript?.({ final: 'Late words', interim: '', display: 'Late words' });
    await duplicate;
    expect(controller.getState().stage).toBe('requesting');
    expect(controller.getState().draft).toBe('');
    expect(source.request).toHaveBeenCalledTimes(2);
    const [request, signal] = source.request.mock.calls[1]!;
    expect(request).toMatchObject({ kind: 'answer', turnNumber: 1, answer: 'One answer' });
    expect(signal.aborted).toBe(false);
    delayed.resolve('Next question');
    await first;
    expect(controller.getState().messages.map(m => m.text)).toEqual(['Initial server-style question', 'One answer', 'Next question']);
    controller.cleanup();
  });

  it('manual send wins the automatic pause timer race exactly once', async () => {
    const source = injectedSource();
    const delayed = deferred<unknown>();
    source.request.mockReturnValueOnce(delayed.promise);
    const controller = new ConversationController({ turnSource: source, autoSubmitOnPause: true });
    await controller.startSession();
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    mockRecognitionAdapter.callbacks?.onTranscript?.({ final: 'Synthetic speech', interim: '', display: 'Synthetic speech' });
    mockVADAdapter.callbacks?.onSpeechEnd?.();
    expect(controller.getState().stage).toBe('processing');
    const manual = controller.submitAnswer('Corrected speech');
    await vi.advanceTimersByTimeAsync(700);
    expect(source.request).toHaveBeenCalledTimes(2);
    expect(source.request.mock.calls[1]![0]).toMatchObject({ kind: 'answer', answer: 'Corrected speech' });
    delayed.resolve('Next question');
    await manual;
    expect(controller.getState().messages.filter(m => m.role === 'candidate')).toHaveLength(1);
    controller.cleanup();
  });

  it('stop aborts pending source and restart ignores late success and old speech callbacks', async () => {
    const delayed = deferred<unknown>();
    const source = injectedSource();
    source.request.mockReturnValueOnce(delayed.promise).mockResolvedValueOnce('New session question');
    const controller = await listeningController(source);
    const oldRecognition = mockRecognitionAdapter.callbacks;
    const oldVad = mockVADAdapter.callbacks;
    const first = controller.submitAnswer('First session answer');
    await Promise.resolve();
    const signal = source.request.mock.calls[1]![1];
    controller.stopSession();
    expect(signal.aborted).toBe(true);
    await first; // settles even if the source ignores abort
    await controller.startSession();
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    oldRecognition?.onTranscript?.({ final: 'Old', interim: '', display: 'Old' });
    oldVad?.onSpeechStart?.();
    delayed.resolve('Obsolete response');
    await Promise.resolve();
    expect(controller.getState().messages.map(m => m.text)).toEqual(['New session question']);
    expect(controller.getState().draft).toBe('');
    expect(controller.getState().vadSpeech).toBe(false);
    expect(ttsModule.playAudioBlob).toHaveBeenCalledTimes(2);
    controller.cleanup();
  });

  it('explicit mode keeps pauses open and ignores stale speech after explicit finalization', async () => {
    const source = injectedSource();
    source.request.mockResolvedValueOnce('Second question');
    const controller = await listeningController(source);
    mockRecognitionAdapter.callbacks?.onTranscript?.({ final: 'First thought', interim: '', display: 'First thought' });
    mockVADAdapter.callbacks?.onSpeechEnd?.();
    await vi.advanceTimersByTimeAsync(2000);
    expect(source.request).toHaveBeenCalledTimes(1);
    expect(controller.getState().stage).toBe('listening');
    const oldRecognition = mockRecognitionAdapter.callbacks;
    await controller.submitAnswer('First thought, continued');
    audioCallbacks.onPlaying?.();
    audioCallbacks.onEnded?.();
    oldRecognition?.onTranscript?.({ final: 'Old turn', interim: '', display: 'Old turn' });
    expect(controller.getState().draft).toBe('');
    expect(controller.getState().messages[1]?.text).toBe('First thought, continued');
    controller.cleanup();
  });

  it('does not cancel a completed source operation when interrupting pending synthesis', async () => {
    const source = injectedSource();
    const pendingAudio = deferred<ttsModule.TTSOutput>();
    vi.spyOn(ttsModule, 'synthesizeKokoro').mockReturnValueOnce(pendingAudio.promise);
    const controller = new ConversationController({ turnSource: source });
    const start = controller.startSession();
    await vi.waitFor(() => expect(controller.getState().stage).toBe('generating'));
    const signal = source.request.mock.calls[0]![1];
    controller.manualInterrupt();
    expect(signal.aborted).toBe(false);
    pendingAudio.resolve({ blob: new Blob(['obsolete']), device: 'wasm', modelLoadMs: 1 });
    await start;
    expect(ttsModule.playAudioBlob).not.toHaveBeenCalled();
    expect(controller.getState().stage).toBe('listening');
    controller.cleanup();
  });

  it('invalidates late playback callbacks after the active audio has ended', async () => {
    const controller = await listeningController(injectedSource());
    const endedAudio = audioCallbacks;
    endedAudio.onPlaying?.();
    endedAudio.onError?.(new Error('late playback failure'));
    expect(controller.getState().stage).toBe('listening');
    controller.cleanup();
  });

  it('fails closed and releases resources on asynchronous generation rejection without retry', async () => {
    const source = injectedSource();
    source.request.mockRejectedValueOnce(new Error('private provider diagnostic'));
    const controller = await listeningController(source);
    await controller.submitAnswer('Synthetic answer');
    expect(controller.getState().stage).toBe('error');
    expect(controller.getState().status).not.toContain('private provider diagnostic');
    expect(controller.getState().microphoneActive).toBe(false);
    expect(mockRecognitionAdapter.cleanup).toHaveBeenCalled();
    expect(mockVADAdapter.cleanup).toHaveBeenCalled();
    await controller.submitAnswer('Retry');
    expect(source.request).toHaveBeenCalledTimes(2);
    expect(controller.getState().messages).toHaveLength(2);
    controller.cleanup();
  });

  it.each([null, {}, '', '   ', 'x'.repeat(4001)])('rejects malformed initial question %# before playback', async (value) => {
    const source = { request: vi.fn<TurnSource['request']>().mockResolvedValue(value) };
    const controller = new ConversationController({ turnSource: source });
    await controller.startSession();
    expect(controller.getState().stage).toBe('error');
    expect(controller.getState().messages).toHaveLength(0);
    expect(ttsModule.synthesizeKokoro).not.toHaveBeenCalled();
    controller.cleanup();
  });

  it('times out a hung turn source, aborts it and ignores late resolution', async () => {
    const pending = deferred<unknown>();
    const source = { request: vi.fn<TurnSource['request']>().mockReturnValue(pending.promise) };
    const controller = new ConversationController({ turnSource: source });
    const start = controller.startSession();
    await vi.waitFor(() => expect(source.request).toHaveBeenCalledTimes(1));
    await vi.advanceTimersByTimeAsync(30_000);
    await start;
    expect(source.request.mock.calls[0]![1].aborted).toBe(true);
    expect(controller.getState().stage).toBe('error');
    pending.resolve('Too late');
    await Promise.resolve();
    expect(controller.getState().messages).toHaveLength(0);
    controller.cleanup();
  });

  it('unmount cleanup aborts a pending initial turn, suppresses callbacks and forbids restart', async () => {
    const pending = deferred<unknown>();
    const source = { request: vi.fn<TurnSource['request']>().mockReturnValue(pending.promise) };
    const onStateChange = vi.fn();
    const controller = new ConversationController({ turnSource: source, onStateChange });
    const start = controller.startSession();
    await vi.waitFor(() => expect(source.request).toHaveBeenCalledTimes(1));
    onStateChange.mockClear();
    controller.cleanup();
    expect(source.request.mock.calls[0]![1].aborted).toBe(true);
    expect(mockVADAdapter.cleanup).toHaveBeenCalled();
    expect(mockRecognitionAdapter.cleanup).toHaveBeenCalled();
    pending.reject(new Error('Late rejected request'));
    await start;
    await controller.startSession();
    expect(onStateChange).not.toHaveBeenCalled();
    expect(source.request).toHaveBeenCalledTimes(1);
    expect(controller.getState().stage).toBe('stopped');
  });

  it('handles server-confirmed terminal completion without synthesis or error', async () => {
    const source = { request: vi.fn<TurnSource['request']>().mockResolvedValueOnce('Synthetic first question').mockResolvedValueOnce(TERMINAL_VOICE_TURN) };
    const controller = new ConversationController({ turnSource: source });
    await controller.startSession();
    audioCallbacks.onEnded?.();
    await controller.submitAnswer('Synthetic answer');
    expect(controller.getState().stage).toBe('completed');
    expect(ttsModule.synthesizeKokoro).toHaveBeenCalledTimes(1);
    expect(mockVADAdapter.cleanup).toHaveBeenCalled();
    expect(mockRecognitionAdapter.cleanup).toHaveBeenCalled();
    controller.cleanup();
  });

  it('does not overwrite an explicitly edited transcript with stale recognition', async () => {
    const source = { request: vi.fn<TurnSource['request']>().mockResolvedValue('Synthetic question') };
    const controller = new ConversationController({ turnSource: source });
    await controller.startSession();
    audioCallbacks.onEnded?.();
    const old = mockRecognitionAdapter.callbacks;
    old?.onTranscript?.({ final: 'Before edit', interim: '', display: 'Before edit' });
    controller.updateDraft('  Corrected synthetic answer  ');
    old?.onTranscript?.({ final: 'Stale transcript', interim: '', display: 'Stale transcript' });
    expect(controller.getState().draft).toBe('  Corrected synthetic answer  ');
    await controller.submitAnswer(controller.getState().draft);
    expect(source.request.mock.calls[1]?.[0]).toMatchObject({ kind: 'answer', answer: '  Corrected synthetic answer  ' });
    controller.cleanup();
  });

  it('typed fallback releases microphone but does not abort a pending turn request', async () => {
    const delayed = deferred<unknown>();
    const source = { request: vi.fn<TurnSource['request']>().mockResolvedValueOnce('Synthetic question').mockReturnValueOnce(delayed.promise) };
    const controller = new ConversationController({ turnSource: source });
    await controller.startSession();
    audioCallbacks.onEnded?.();
    const pending = controller.submitAnswer('Synthetic answer');
    await Promise.resolve();
    const signal = source.request.mock.calls[1]![1];
    controller.useTypedFallback();
    expect(signal.aborted).toBe(false);
    expect(controller.getState().inputMode).toBe('typed_only');
    delayed.resolve('Synthetic next question');
    await pending;
    expect(controller.getState().stage).toBe('listening');
    expect(ttsModule.synthesizeKokoro).toHaveBeenCalledTimes(1);
    expect(mockVADAdapter.cleanup).toHaveBeenCalled();
    controller.cleanup();
  });

  it('recovers from hung synthesis without playing late audio', async () => {
    let settle!: (value: ttsModule.TTSOutput) => void;
    vi.spyOn(ttsModule, 'synthesizeKokoro').mockReturnValueOnce(new Promise(r => { settle = r; }));
    const controller = new ConversationController({ turnSource: createScriptedTurnSource() });
    const start = controller.startSession();
    await vi.advanceTimersByTimeAsync(30_000);
    await start;
    expect(controller.getState().stage).toBe('listening');
    expect(ttsModule.playAudioBlob).not.toHaveBeenCalled();
    settle({ blob: new Blob(['late']), device: 'wasm', modelLoadMs: 0 });
    await Promise.resolve();
    expect(ttsModule.playAudioBlob).not.toHaveBeenCalled();
    controller.cleanup();
  });
  it('recovers from a playback startup stall and ignores obsolete onplaying', async () => {
    const controller = new ConversationController({ turnSource: createScriptedTurnSource() });
    await controller.startSession();
    const late = audioCallbacks.onPlaying;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(controller.getState().stage).toBe('listening');
    expect(ttsModule.cancelAudio).toHaveBeenCalled();
    late?.();
    expect(controller.getState().stage).toBe('listening');
    controller.cleanup();
  });
  it('suppresses synthesis that completes after an authorization or deadline fence changes', async () => {
    let allowed = true;
    const delayed = deferred<ttsModule.TTSOutput>();
    vi.spyOn(ttsModule, 'synthesizeKokoro').mockReturnValueOnce(delayed.promise);
    const source = { request: vi.fn<TurnSource['request']>().mockResolvedValue('Synthetic question') };
    const controller = new ConversationController({ turnSource: source, canContinue: () => allowed });
    const start = controller.startSession();
    await vi.waitFor(() => expect(controller.getState().stage).toBe('generating'));
    allowed = false;
    delayed.resolve({ blob: new Blob(['stale']), device: 'wasm', modelLoadMs: 1 });
    await start;
    expect(ttsModule.playAudioBlob).not.toHaveBeenCalled();
    controller.cleanup();
  });
});

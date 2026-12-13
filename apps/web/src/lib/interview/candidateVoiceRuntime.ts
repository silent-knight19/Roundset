import { ConversationController } from '../voice/conversationController';
import { initializeKokoro } from '../voice/tts';
import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';

/**
 * Lazy-loaded voice runtime adapter connecting Kokoro local TTS, Silero VAD,
 * and Browser Speech Recognition to the authenticated interview controller.
 */
export const SELF_HOSTED_KOKORO_OPTIONS = {
  modelId: 'onnx-community/Kokoro-82M-v1.0-ONNX',
  localModelPath: '/voice-assets/v1/kokoro/',
  wasmPaths: '/voice-assets/v1/ort/kokoro/',
  allowRemoteModels: false,
} as const;

export const SELF_HOSTED_VAD_OPTIONS = {
  baseAssetPath: '/voice-assets/v1/vad/',
  onnxWASMBasePath: '/voice-assets/v1/ort/vad/',
} as const;

export const candidateVoiceRuntime: VoiceRuntime = {
  async warmup(options) {
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Preparing local Kokoro model…');
    const result = await initializeKokoro(SELF_HOSTED_KOKORO_OPTIONS);
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Local voice ready (' + result.device + ').');
  },
  create(options) {
    return new ConversationController({
      ...options,
      autoSubmitOnPause: false,
      vadOptions: SELF_HOSTED_VAD_OPTIONS,
    });
  },
};

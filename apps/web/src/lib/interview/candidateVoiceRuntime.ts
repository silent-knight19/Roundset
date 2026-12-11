import { ConversationController } from '../voice/conversationController';
import { initializeKokoro } from '../voice/tts';
import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';

/**
 * Lazy-loaded voice runtime adapter connecting Kokoro local TTS, Silero VAD,
 * and Browser Speech Recognition to the authenticated interview controller.
 */
export const candidateVoiceRuntime: VoiceRuntime = {
  async warmup(options) {
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Preparing local Kokoro model…');
    const result = await initializeKokoro();
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Local voice ready (' + result.device + ').');
  },
  create(options) {
    return new ConversationController({ ...options, autoSubmitOnPause: false });
  },
};

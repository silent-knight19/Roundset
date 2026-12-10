import { ConversationController } from '../voice/conversationController';
import { initializeKokoro } from '../voice/tts';
import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';

/**
 * Isolated adapter wiring for offline verification. No production caller or
 * dynamic import exists until the shared voice asset/privacy gate is accepted.
 */
export const candidateVoiceRuntime: VoiceRuntime = {
  async warmup(options) {
    if (!import.meta.env.DEV || options?.signal.aborted) throw new Error('Voice runtime activation is not approved');
    options?.onProgress('Preparing local Kokoro model…');
    const result = await initializeKokoro();
    if (options?.signal.aborted) throw new Error('Voice initialization cancelled');
    options?.onProgress('Local voice ready (' + result.device + ').');
  },
  create(options) {
    if (!import.meta.env.DEV) throw new Error('Voice runtime activation is not approved');
    return new ConversationController({ ...options, autoSubmitOnPause: false });
  },
};

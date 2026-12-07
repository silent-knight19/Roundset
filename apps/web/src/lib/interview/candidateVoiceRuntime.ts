import { ConversationController } from '../voice/conversationController';
import { initializeKokoro } from '../voice/tts';
import type { VoiceRuntime } from '../../components/interview/VoiceInterviewConsumer';

/**
 * Isolated adapter wiring for offline verification. No production caller or
 * dynamic import exists until the shared voice asset/privacy gate is accepted.
 */
export const candidateVoiceRuntime: VoiceRuntime = {
  async warmup() {
    if (!import.meta.env.DEV) throw new Error('Voice runtime activation is not approved');
    await initializeKokoro();
  },
  create(options) {
    if (!import.meta.env.DEV) throw new Error('Voice runtime activation is not approved');
    return new ConversationController({ ...options, autoSubmitOnPause: false });
  },
};

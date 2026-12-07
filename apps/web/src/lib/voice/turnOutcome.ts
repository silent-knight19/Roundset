/** Internal, non-wire marker produced only after a validated terminal snapshot.
 * A random string/object from a provider cannot masquerade as completion.
 */
export const TERMINAL_VOICE_TURN = Symbol('terminal-voice-turn');

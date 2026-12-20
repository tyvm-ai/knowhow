/**
 * Pure helpers for manual (command-bias) voice control: local acknowledgements
 * for "are you following my instructions?"-style check-ins, conversational
 * lead-in stripping for arrow runs, and the lowered directional voiced gate.
 * Kept out of VoiceSession so it can be tested and edited independently.
 */

/** Default per-command voiced gate (ms) used by VoiceSession's F1 gate. */
export const DEFAULT_MIN_VOICED_MS = 250;
/** Voiced gate for arrow-key commands once manual control is on. */
export const KEY_MIN_VOICED_MS = 100;
/** Lowered voiced gate for MANUAL directional (left/right/up/down) runs only. */
export const MANUAL_DIRECTIONAL_MIN_VOICED_MS = 80;
/** Minimum voiced audio for a local acknowledgement (same bar as a normal command). */
export const ACK_MIN_VOICED_MS = DEFAULT_MIN_VOICED_MS;
/** Don't acknowledge more often than this. */
export const ACK_COOLDOWN_MS = 1500;

const LEAD_IN = /^(?:(?:hello|hey|okay|ok) )+/;
const DIRECTIONAL_RUN = /^(?:left|right|up|down)(?: (?:left|right|up|down)){0,15}$/;

/** "hello down" -> "down". Only for manual-control arrow detection, never for dispatch of other text. */
export function stripManualLeadIn(normalized: string): string {
  const stripped = normalized.replace(LEAD_IN, "");
  return stripped || normalized;
}

/** True when the (already normalised) text is nothing but directional words. */
export function isDirectionalRun(normalized: string): boolean {
  return DIRECTIONAL_RUN.test(normalized);
}

/** Gate (ms) for a manual directional run, else undefined (use the normal gate). */
export function manualDirectionalMinVoicedMs(manual: boolean, normalized: string): number | undefined {
  return manual && isDirectionalRun(normalized) ? MANUAL_DIRECTIONAL_MIN_VOICED_MS : undefined;
}

const PREFIX = "(?:(?:okay|ok|hey|alright|all right) )*";
const FOLLOWING = "(?:are you|were you) (?:still )?following(?: (?:me|my instructions?|my instruction))?";
const LISTENING = "(?:are you )?still (?:listening|there|following(?: (?:me|my instructions?))?)|are you (?:listening|there|with me)";
const HEARD = "(?:did|do|can) you (?:hear|get) (?:me|that)(?: (?:just )?(?:now|there))?";
const HELLO = "(?:hello|hi|hey)(?: there)?";
const ACK_RE = new RegExp(`^${PREFIX}(?:${FOLLOWING}|${LISTENING}|${HEARD}|${HELLO})$`);

/**
 * Local reply for a pure check-in utterance (normalised text), or undefined.
 * Never matches anything with a command or request attached ("hello down").
 */
export function localAcknowledgement(normalized: string): string | undefined {
  if (!ACK_RE.test(normalized)) return undefined;
  if (/\bfollowing\b/.test(normalized)) return "Yes, I'm following your instructions.";
  if (/\b(?:hear|get)\b/.test(normalized)) return "Yes, I heard you.";
  if (/\blistening\b/.test(normalized)) return "Yes, I'm still listening.";
  return "I'm here.";
}

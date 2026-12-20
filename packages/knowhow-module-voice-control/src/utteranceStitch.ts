/**
 * Conversational utterance stitching.
 *
 * A request that ends on a dangling verb/preposition ("hey knowhow can you
 * open?") is held instead of dispatched. The next confident, short, unaddressed
 * fragment completes it ("notes" → "… open notes"). Low-confidence fragments
 * ("48." with 100ms of voice) never complete or alter it: we never guess.
 * Pure logic only — VoiceSession owns the timer and event emission.
 */
import { addressedRequest, handoff } from "./voiceTeam";
import { isMeaningfulTranscript } from "./audio/transcriptText";

/** Same floor as the command F1 gate: a fragment must be this voiced to count. */
export const STITCH_MIN_VOICED_MS = 250;
export const STITCH_MAX_CONTINUATION_WORDS = 6;
export const STITCH_DEFAULT_TIMEOUT_MS = 5_000;

const DANGLING = /\b(?:open|launch|close|search for|find|click|type|switch to|go to|navigate to|to|for|the|a|an|and|with|into|of)$/;
/** Complete requests that merely end in a verb/particle ("can you play", "take over"). */
const COMPLETE = /\b(?:take over|take control|take back control|play|play it|go ahead|do that)$/;
const CANCEL = /^(?:(?:ok|okay|please|hey|know ?how|actually|yeah) )*(?:never ?mind|cancel(?: that| it)?|forget (?:it|that)|scratch that|stop(?: that)?|abort|nothing)$/;

function norm(text: string): string {
  return text.toLowerCase().replace(/[\u2018\u2019\u02BC]/g, "'").replace(/[^a-z0-9'\s]/g, " ").replace(/\s+/g, " ").trim();
}
function intentOf(text: string): string {
  return norm(text).replace(/^(?:(?:okay|ok|alright|all right|hello|hey|now) )+/, "");
}

/** True when a conversational (addressed) request stops mid-thought. */
export function isIncompleteRequest(text: string, wakeMatched = false): boolean {
  const intent = intentOf(text);
  if (!intent || COMPLETE.test(intent) || handoff(intent) || !DANGLING.test(intent)) return false;
  return wakeMatched || addressedRequest(intent, false);
}

export function isCancellation(text: string): boolean {
  return CANCEL.test(norm(text));
}

export interface StitchInput {
  text: string;
  utteranceId: string;
  timestamp: number;
  wakeMatched?: boolean;
  spokenAt?: number;
  voicedMs?: number;
}

export type StitchDecision =
  | { kind: "pass" }
  | { kind: "hold" }
  | { kind: "ignore"; reason: string }
  | { kind: "cancel"; held: StitchInput }
  | { kind: "join"; text: string; held: StitchInput }
  /** The held request was abandoned; process this utterance normally. */
  | { kind: "supersede"; held: StitchInput };

export class UtteranceStitcher {
  held?: StitchInput;

  /** Decide for a final transcript. `matchesCommand` guards complete commands. */
  decide(input: StitchInput, matchesCommand: (text: string) => boolean): StitchDecision {
    const held = this.held;
    if (!held) {
      // Unconfident fragments are rejected by the normal gates; never hold them.
      if (input.voicedMs !== undefined && input.voicedMs < STITCH_MIN_VOICED_MS) return { kind: "pass" };
      if (isIncompleteRequest(input.text, input.wakeMatched) && !matchesCommand(input.text)) {
        this.held = input;
        return { kind: "hold" };
      }
      return { kind: "pass" };
    }
    // Cancellation is the safe direction: never confidence-gated.
    if (isCancellation(input.text)) {
      this.held = undefined;
      return { kind: "cancel", held };
    }
    const words = norm(input.text).split(" ").filter(Boolean);
    if (input.wakeMatched || addressedRequest(intentOf(input.text), false) ||
        words.length > STITCH_MAX_CONTINUATION_WORDS || matchesCommand(input.text)) {
      this.held = undefined;
      return { kind: "supersede", held };
    }
    if (!isMeaningfulTranscript(input.text)) return { kind: "ignore", reason: "non-meaningful fragment" };
    if (input.voicedMs !== undefined && input.voicedMs < STITCH_MIN_VOICED_MS) {
      return { kind: "ignore", reason: `voicedMs=${input.voicedMs} < ${STITCH_MIN_VOICED_MS}` };
    }
    this.held = undefined;
    const head = held.text.trim().replace(/[\s.?!,;:]+$/, "");
    const tail = input.text.trim().replace(/^[\s.,;:]+/, "");
    return { kind: "join", text: `${head} ${tail}`, held };
  }

  clear(): StitchInput | undefined {
    const held = this.held;
    this.held = undefined;
    return held;
  }
}

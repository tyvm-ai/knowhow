/**
 * Pure helpers for short key words ("up", "press up", "left left") and the
 * session context in which they are expected. Used by VoiceSession's voiced-ms
 * gate and by the Whisper recognizer's contextual prompt-bias guard.
 *
 * Nothing here relaxes anything by itself: callers only get a relaxed answer
 * when the session context says key words are expected (manual control, a key
 * was just dispatched, or the last user turn was about playing / pressing keys).
 */

/** What the session tells the recognizer about what the user is likely to say next. */
export interface RecognitionContext {
  /** Key words ("up", "left", "press up") are expected next. */
  expectKeys: boolean;
  recentDirection?: boolean;
  /** Why (for logs/tests): "manual" | "recent-key" | "conversation". */
  reason?: string;
  /** Last user turn from the conversation history, if any. */
  lastUserText?: string;
}

export type RecognitionContextProvider = () => RecognitionContext | undefined;

/** A key was dispatched this recently => the user is mid-run ("up", "up", "left"). */
export const RECENT_KEY_MS = 20_000;
/** Lowered voiced gate (ms) for bare / "press" arrows when key words are expected. */
export const CONTEXT_KEY_MIN_VOICED_MS = 80;

const DIRECTIONS = new Set(["left", "right", "up", "down"]);

/**
 * Whisper mishears of the arrow words. Deliberately tiny and trusted only in
 * manual control (see contextAcceptsShortKey); anything wider is speculation.
 */
const HOMOPHONES: Record<string, string> = {
  app: "up", op: "up", write: "right", rite: "right",
};

const PRESS_VERBS = new Set(["press", "tap", "hit", "push", "hits"]);
const GAME_KEYS = new Set(["a", "b", "start", "enter"]);

function tokens(text: string): string[] {
  return text.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
}

/** Canonical arrow/game key for a spoken word (maps known mishears), or undefined. */
export function canonicalKeyWord(word: string, allowHomophones = false): string | undefined {
  const w = word.toLowerCase();
  if (DIRECTIONS.has(w) || GAME_KEYS.has(w)) return w;
  return allowHomophones ? HOMOPHONES[w] : undefined;
}

/**
 * Keys named by a transcript that is nothing but key words, optionally led by
 * a press verb ("press up", "tap left left"). Undefined for anything else, so
 * prose never yields keys. Homophones are mapped only when asked.
 */
export function keyWordsOf(text: string, allowHomophones = false): string[] | undefined {
  let words = tokens(text);
  if (words.length && PRESS_VERBS.has(words[0])) words = words.slice(1);
  if (!words.length || words.length > 16) return undefined;
  const keys: string[] = [];
  for (const w of words) {
    const k = canonicalKeyWord(w, allowHomophones);
    if (!k) return undefined;
    keys.push(k);
  }
  return keys;
}

/**
 * Normalised session text -> arrow run (optionally "press"-led) the voiced-ms
 * gate should treat as a key run. "press up" is an arrow run; "press start" /
 * "press new game" are NOT (those are hint clicks and keep their own gate).
 */
export function pressedArrows(normalized: string): string[] | undefined {
  // Same verbs the grammar normaliser rewrites to "press" (grammar/normalise.ts).
  const m = /^(?:press|tap|hit|hits|push) (.+)$/.exec(normalized);
  if (!m) return undefined;
  const words = m[1].split(" ");
  if (words.length > 16 || !words.every(w => DIRECTIONS.has(w))) return undefined;
  return words;
}

/** Direction words of a transcript that is nothing but directions (optionally press-led), else undefined. */
export function directionWordsOf(text: string): string[] | undefined {
  const keys = keyWordsOf(text);
  return keys && keys.every(k => DIRECTIONS.has(k)) ? keys : undefined;
}

/**
 * "press the up arrow" / "tap up arrow key" / "hit the left key" -> "press up".
 * Only a single direction; anything else (prose, "press the up button") is undefined.
 */
export function arrowPressPhrase(normalized: string): string | undefined {
  const m = /^(?:press|tap|hit|hits|push) (?:the )?(left|right|up|down)(?: arrow)?(?: key)?$/.exec(normalized.trim().toLowerCase());
  return m ? `press ${m[1]}` : undefined;
}

export interface PassFacts {
  /** The prompted pass came with verbose_json segments that are all high-confidence. */
  confident?: boolean;
  /** The plain pass ran fine and returned truly nothing (not a blank marker, not a confidence rejection). */
  plainEmpty?: boolean;
}

/**
 * Contextual prompt-bias guard. The unprompted re-check rejects short prompted
 * results whose plain pass disagrees. Two narrow exceptions, both only for a
 * prompted lone direction ("up" / "press up"):
 *  - plain pass EMPTY (the clip was too short for the unprompted pass): needs a
 *    confident prompted pass and manual control during a recent direction sequence.
 *    "[BLANK_AUDIO]" markers and conflicting words ("down", "thank you") fail.
 *  - plain pass a known mishear of the same direction ("app" for "up"): manual only.
 */
export function contextAcceptsShortKey(
  ctx: RecognitionContext | undefined,
  prompted: string,
  plain: string,
  facts: PassFacts = {},
): boolean {
  if (!ctx?.expectKeys) return false;
  const want = directionWordsOf(prompted);
  if (!want || want.length !== 1) return false;
  if (plain.trim() === "") {
    return !!facts.confident && !!facts.plainEmpty && ctx.reason === "manual" && !!ctx.recentDirection;
  }
  if (ctx.reason !== "manual") return false;
  const heard = keyWordsOf(plain, true);
  return !!heard && heard.includes(want[0]);
}

const KEYISH_TOPIC = /\b(?:arrow|arrows|keys?|keyboard|press|move|play|game|direction|controls?)\b/;

/** Is the last user turn about keys / playing (so a short "up" is plausible next)? */
export function conversationExpectsKeys(lastUserText: string | undefined): boolean {
  return !!lastUserText && KEYISH_TOPIC.test(lastUserText.toLowerCase());
}

/**
 * Automation-SDK extensions contributed by knowhow-module-voice-control (Contract 3).
 *
 * These are registered on `voiceControlModule.extensions` as type
 * "computer-use.automation-sdk" and exposed as `sdk.ext.gaze` and
 * `sdk.ext.voice` inside automations.
 *
 * The contract types (`AutomationSdkExtension`, `AutomationExtensionContext`)
 * are owned by @tyvm/knowhow-module-computer-use. They're imported type-only,
 * so there is no runtime dependency on that module.
 */

import type { AutomationExtensionContext, AutomationSdkExtension } from "@tyvm/knowhow-module-computer-use";

/** computer-use's extension type; checked against its contract at compile time. */
export const AUTOMATION_SDK_EXTENSION: AutomationSdkExtension["type"] = "computer-use.automation-sdk";
import { createVoiceServices } from "./services";
import { GazeSample } from "./eyeTracking";
import {
  VoiceCommandSpec,
  VoiceCommandEvent,
  resolveHubUrl,
  fetchRegisteredCommands,
  registerPhrases,
  subscribeHubEvents,
  postVoiceCommand,
} from "./voiceHub";
import { GazeClient, GAZE_TIMEOUT, GAZE_ERROR_RADIUS } from "./gaze";
import { HandsClient, GestureDef, GestureEvent, HandsLive, HandsLibrary, HandHistoryFrame } from "./hands";
import { randomUUID } from "crypto";

// ─── Gaze extension ──────────────────────────────────────────────────────────

/** The API returned by `sdk.ext.gaze`. */
export interface GazeExtensionApi {
  current(opts?: { maxAgeMs?: number }): Promise<GazeSample | null>;
  at(epochMs: number): Promise<GazeSample | null>;
  history(sinceMs: number): Promise<GazeSample[]>;
  errorRadius(): { x: number; y: number };
  correct(target: { x: number; y: number }): Promise<void>;
}

function createGazeApi(ctx: AutomationExtensionContext): GazeExtensionApi {
  const gaze = new GazeClient({ hubUrl: resolveHubUrl() });

  return {
    current: (opts?: { maxAgeMs?: number }) =>
      gaze.current({ maxAgeMs: opts?.maxAgeMs ?? 2000, timeoutMs: GAZE_TIMEOUT.normal }),
    at: (epochMs: number) => gaze.at(epochMs, { timeoutMs: GAZE_TIMEOUT.slow }),
    history: (sinceMs: number) => gaze.history(sinceMs, { timeoutMs: GAZE_TIMEOUT.slow }),
    errorRadius: () => gaze.errorRadius(),
    correct: (target: { x: number; y: number }) => gaze.correct(target, { timeoutMs: GAZE_TIMEOUT.slow }),
  };
}

export const gazeExtension: AutomationSdkExtension = {
  type: AUTOMATION_SDK_EXTENSION,
  name: "gaze",
  description:
    "Provides access to live eye-tracking gaze data via the knowhow eye-tracking hub. " +
    "Use `sdk.ext.gaze.current()` for the latest sample, `sdk.ext.gaze.at(epochMs)` for a " +
    "historical sample nearest a given time (e.g. speech onset), and `sdk.ext.gaze.history(sinceMs)` " +
    "for a window of samples. `errorRadius()` returns the expected pixel error (default 200×260). " +
    "`correct({x,y})` submits a confirmed target to improve live drift correction.",
  typings: `
interface GazeSample {
  x: number; y: number;
  normalized: { x: number; y: number };
  confidence: number; phase: string;
  monitor: { x: number; y: number; width: number; height: number };
  timestamp: number;
}
interface GazeExtension {
  current(opts?: { maxAgeMs?: number }): Promise<GazeSample | null>;
  at(epochMs: number): Promise<GazeSample | null>;
  history(sinceMs: number): Promise<GazeSample[]>;
  errorRadius(): { x: number; y: number };
  correct(target: { x: number; y: number }): Promise<void>;
}
`,
  create(ctx: AutomationExtensionContext): GazeExtensionApi {
    return createGazeApi(ctx);
  },
};

// ─── Hands extension ─────────────────────────────────────────────────────────

/** Options for `sdk.ext.hands.registerGesture`. */
export interface RegisterGestureOptions {
  /**
   * Remove the gesture when the automation ends. Default false: registrations are persistent
   * (hub-side library) until you call `unregister()`. Even when true, a gesture whose name
   * already existed before this call is never removed automatically (same-name posts append
   * examples to it).
   */
  temporary?: boolean;
}

/** Result of `sdk.ext.hands.registerGesture`. */
export interface GestureRegistration {
  name: string;
  /** The gesture library after registration. */
  library: HandsLibrary;
  /** Explicitly delete the gesture by name (idempotent). Never called automatically unless `temporary`. */
  unregister(): Promise<void>;
}

/** The API returned by `sdk.ext.hands`. */
export interface HandsExtensionApi {
  registerGesture(def: GestureDef, opts?: RegisterGestureOptions): Promise<GestureRegistration>;
  live(): Promise<HandsLive | null>;
  /** Recent hand frames, oldest first (match against gaze/speech time for deictic commands). */
  history(): Promise<HandHistoryFrame[]>;
  library(): Promise<HandsLibrary | null>;
  onGesture(name: string, handler: (e: GestureEvent) => void | Promise<void>): () => void;
}

/** How often recent gesture events are polled while at least one onGesture handler is active. */
export const HANDS_POLL_MS = 100;

export function createHandsApi(
  ctx: AutomationExtensionContext,
  client: HandsClient = new HandsClient({ hubUrl: resolveHubUrl() }),
  pollMs: number = HANDS_POLL_MS,
): HandsExtensionApi {
  /** Names to auto-remove on dispose (temporary registrations that this automation created). */
  const temporary = new Set<string>();
  const subs = new Set<{ name: string; deliver: (e: GestureEvent) => void }>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let polling = false;
  let disposed = false;
  let lastId = -1;
  const startedAt = Date.now();
  let baselined = false;

  async function poll(): Promise<void> {
    if (polling || disposed) return;
    polling = true;
    try {
      const live = await client.live({ timeoutMs: GAZE_TIMEOUT.fast });
      if (!live || disposed) return;
      const events = live.events;
      const maxId = events.reduce((m, e) => Math.max(m, e.id), -1);
      // The hub restarted and its event ids started over.
      if (maxId < lastId) lastId = -1;
      const fresh = events
        .filter((e) => e.id > lastId && (baselined || e.timestamp >= startedAt))
        .sort((a, b) => a.id - b.id);
      baselined = true;
      if (maxId > lastId) lastId = maxId;
      for (const e of fresh) {
        const target = e.name.toLowerCase();
        for (const s of Array.from(subs)) {
          if (s.name === "*" || s.name === target) s.deliver(e);
        }
      }
    } finally {
      polling = false;
    }
  }

  function ensurePolling(): void {
    if (timer || disposed) return;
    timer = setInterval(() => { void poll(); }, pollMs);
    timer.unref?.();
  }

  function stopPolling(): void {
    if (timer) clearInterval(timer);
    timer = undefined;
  }

  ctx.onDispose(async () => {
    disposed = true;
    stopPolling();
    subs.clear();
    const names = Array.from(temporary);
    temporary.clear();
    await Promise.all(names.map((n) => client.remove(n).catch(() => undefined)));
  });

  return {
    async registerGesture(def, opts = {}) {
      if (disposed) throw new Error("hands extension disposed");
      const name = String(def.name).trim();
      // Only a gesture this call creates may be auto-removed; an existing one just gains examples.
      const before = opts.temporary ? await client.library() : null;
      if (opts.temporary && !before) throw new Error("Cannot verify temporary gesture ownership");
      const existed = before?.custom.some((s) => s.name.toLowerCase() === name.toLowerCase());
      const library = await client.register(def);
      if (opts.temporary && !existed) temporary.add(name);
      return {
        name,
        library,
        async unregister() {
          temporary.delete(name);
          await client.remove(name);
        },
      };
    },
    live: () => client.live(),
    history: () => client.history(),
    library: () => client.library(),
    onGesture(name, handler) {
      const key = String(name).toLowerCase().trim();
      let chain: Promise<void> = Promise.resolve();
      const sub = {
        name: key,
        deliver: (e: GestureEvent) => {
          // Serialise handler calls for this subscription.
          chain = chain.then(async () => {
            try { await handler(e); }
            catch (err) { ctx.log({ error: "hands onGesture handler threw", err }); }
          });
        },
      };
      subs.add(sub);
      ensurePolling();
      return () => {
        subs.delete(sub);
        if (!subs.size) stopPolling();
      };
    },
  };
}

export const handsExtension: AutomationSdkExtension = {
  type: AUTOMATION_SDK_EXTENSION,
  name: "hands",
  description:
    "Hand-gesture recognition via the knowhow eye-tracking hub (webcam hands). " +
    "`sdk.ext.hands.registerGesture({ name, mask })` defines a custom gesture (mask = five 0/1/* chars, thumb→little; " +
    "or `hand: i` to learn live hand i, or a `template`) and resolves to `{ name, library, unregister() }`; " +
    "Registrations persist in the hub library (same-name template/recording posts append examples) until you call `unregister()`; " +
    "pass `{ temporary: true }` to auto-remove a gesture this automation newly created when it ends. " +
    "Definitions: {name,mask}|{name,hand}|{name,template}, {name,type:'compound',hands:[a,b]}, {name,type:'motion',pose,motion}, " +
    "{name,type:'sequence',steps,withinMs}, {name,type:'recording',frames}. " +
    "`live()` returns { timestamp, hands, active, events } (each hand has a mirrored normalized wrist `position`); " +
    "`history()` returns recent frames [{ timestamp, hands: [{ id, name, feature, template, position }] }] for deictic voice requests; `library()` returns { builtins, custom }. " +
    "`onGesture('Fist', handler)` (or '*') calls handler({ name, id, timestamp }) for each new gesture event and returns an unsubscribe fn. " +
    "Overlay pages also receive these as `window.addEventListener('knowhow:gesture', e => e.detail)`.",
  typings: `
type GestureDef =
  | { name: string; type?: undefined; mask?: string; hand?: number; template?: number[] }
  | { name: string; type: 'compound'; hands: [string, string] }
  | { name: string; type: 'motion'; pose: string; motion: string }
  | { name: string; type: 'sequence'; steps: string[]; withinMs: number }
  | { name: string; type: 'recording'; frames: number[][] }
interface GestureEvent { name: string; id: number; timestamp: number }
interface HandHistoryFrame { timestamp: number; hands: { id: number; name: string; feature: number[]; template: number[]; position: { x: number; y: number } }[] }
interface HandsLive { timestamp: number; hands: ({ position?: { x: number; y: number }; [k: string]: any })[]; active: string[]; events: GestureEvent[] }
interface HandsLibrary { builtins: { name: string; mask: string }[]; custom: { name: string; mask?: string; template?: number[] }[] }
interface GestureRegistration { name: string; library: HandsLibrary; unregister(): Promise<void> }
interface HandsExtension {
  registerGesture(def: GestureDef, opts?: { temporary?: boolean }): Promise<GestureRegistration>;
  live(): Promise<HandsLive | null>;
  history(): Promise<HandHistoryFrame[]>;
  library(): Promise<HandsLibrary | null>;
  onGesture(name: string, handler: (e: GestureEvent) => void | Promise<void>): () => void;
}
`,
  create(ctx: AutomationExtensionContext): HandsExtensionApi {
    return createHandsApi(ctx);
  },
};

// ─── Voice extension ─────────────────────────────────────────────────────────

/** The API returned by `sdk.ext.voice`. */
export interface VoiceExtensionApi {
  onCommand(
    spec: string | VoiceCommandSpec | Array<string | VoiceCommandSpec>,
    handler: (e: VoiceCommandEvent) => void | Promise<void>,
  ): () => void;
  nextCommand(
    spec: string | VoiceCommandSpec | Array<string | VoiceCommandSpec>,
    opts?: { timeoutMs?: number },
  ): Promise<VoiceCommandEvent | null>;
}

function normaliseSpecs(spec: string | VoiceCommandSpec | Array<string | VoiceCommandSpec>): VoiceCommandSpec[] {
  const arr = Array.isArray(spec) ? spec : [spec];
  return arr.map((s) => (typeof s === "string" ? { phrase: s } : s));
}

const STALE_MS = 3000;

function eventMatchesSpecs(event: VoiceCommandEvent, specs: VoiceCommandSpec[]): boolean {
  const phrase = event.phrase.toLowerCase().trim();
  for (const s of specs) {
    if (s.phrase.toLowerCase().trim() === phrase) return true;
    for (const alias of s.aliases ?? []) {
      if (alias.toLowerCase().trim() === phrase) return true;
    }
  }
  return false;
}

function createVoiceApi(ctx: AutomationExtensionContext, owner: string): VoiceExtensionApi {
  const hubUrl = resolveHubUrl();
  const registrations = new Map<string, { specs: VoiceCommandSpec[]; unregister: () => void }>();
  const sseListeners: Array<(event: VoiceCommandEvent) => void> = [];

  // Single SSE subscription shared across all onCommand calls.
  let sseDispose: (() => void) | undefined;

  function ensureSSE(): void {
    if (sseDispose) return;
    sseDispose = subscribeHubEvents((hubEvent) => {
      if (hubEvent.type !== "voice.command") return;
      const event = hubEvent as VoiceCommandEvent;
      // Ignore stale events.
      if (Date.now() - event.recognizedAt > STALE_MS) return;
      for (const listener of sseListeners.slice()) {
        try { void listener(event); } catch { /* errors logged, not fatal */ }
      }
    }, ctx.signal, hubUrl);
  }

  ctx.onDispose(() => {
    sseDispose?.();
    for (const { unregister } of registrations.values()) unregister();
    registrations.clear();
    sseListeners.length = 0;
  });

  const api: VoiceExtensionApi = {
    onCommand(spec, handler) {
      const specs = normaliseSpecs(spec);
      const regId = randomUUID();

      // Register phrases with hub + heartbeat.
      const unregister = registerPhrases(specs, `${owner}/${regId}`, hubUrl);
      registrations.set(regId, { specs, unregister });

      ensureSSE();

      // Serialise handler calls for this subscription.
      let chain = Promise.resolve();
      const listener = (event: VoiceCommandEvent) => {
        if (!eventMatchesSpecs(event, specs)) return;
        chain = chain.then(() => {
          try { return Promise.resolve(handler(event)) ?? Promise.resolve(); }
          catch (err) { ctx.log({ error: "voice onCommand handler threw", err }); return Promise.resolve(); }
        }).catch((err) => { ctx.log({ error: "voice onCommand handler rejected", err }); });
      };
      sseListeners.push(listener);

      return () => {
        const reg = registrations.get(regId);
        if (reg) { reg.unregister(); registrations.delete(regId); }
        const idx = sseListeners.indexOf(listener);
        if (idx !== -1) sseListeners.splice(idx, 1);
      };
    },

    nextCommand(spec, opts?) {
      const specs = normaliseSpecs(spec);
      const timeoutMs = opts?.timeoutMs ?? 30_000;

      // Eagerly register so hub knows about the phrase.
      const regId = randomUUID();
      const unregister = registerPhrases(specs, `${owner}/${regId}`, hubUrl);
      registrations.set(regId, { specs, unregister });

      ensureSSE();

      return new Promise<VoiceCommandEvent | null>((resolve) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(null);
        }, timeoutMs);
        timer.unref?.();

        const listener = (event: VoiceCommandEvent) => {
          if (!eventMatchesSpecs(event, specs)) return;
          if (settled) return;
          settled = true;
          cleanup();
          resolve(event);
        };
        sseListeners.push(listener);

        const cleanup = () => {
          clearTimeout(timer);
          const idx = sseListeners.indexOf(listener);
          if (idx !== -1) sseListeners.splice(idx, 1);
          const reg = registrations.get(regId);
          if (reg) { reg.unregister(); registrations.delete(regId); }
        };

        // Also resolve null on abort.
        ctx.signal.addEventListener("abort", () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(null);
        }, { once: true });
      });
    },
  };

  return api;
}

export const voiceExtension: AutomationSdkExtension = {
  type: AUTOMATION_SDK_EXTENSION,
  name: "voice",
  description:
    "Subscribe to spoken voice commands dispatched by the knowhow voice-agent. " +
    "Use `sdk.ext.voice.onCommand('slice', handler)` to handle a phrase; the extension " +
    "auto-registers it with the hub so the voice-agent includes it in STT hints. " +
    "Each VoiceCommandEvent includes `spokenAt` (VAD onset epoch ms) and `gaze` (nearest sample). " +
    "Use `nextCommand(spec, { timeoutMs })` for a one-shot await.",
  typings: `
interface VoiceCommandSpec { phrase: string; aliases?: string[]; description?: string }
interface VoiceCommandEvent {
  type: "voice.command"; id: string;
  phrase: string; text: string;
  spokenAt: number; recognizedAt: number;
  gaze?: GazeSample;
  /** Latency breakdown (epoch ms): onset → speech end → endpoint → STT → dispatch. */
  timing?: {
    spokenAt: number; speechEndAt: number; finalizedAt: number;
    sttStartAt: number; sttEndAt: number; dispatchedAt?: number; hubReceivedAt?: number;
    audioMs: number; voicedMs: number; silenceMs: number; mode: "command" | "agent";
    sttBackend?: string; gazeMs?: number;
  };
}
interface VoiceExtension {
  onCommand(
    spec: string | VoiceCommandSpec | Array<string | VoiceCommandSpec>,
    handler: (e: VoiceCommandEvent) => void | Promise<void>
  ): () => void;
  nextCommand(
    spec: string | VoiceCommandSpec | Array<string | VoiceCommandSpec>,
    opts?: { timeoutMs?: number }
  ): Promise<VoiceCommandEvent | null>;
}
`,
  create(ctx: AutomationExtensionContext): VoiceExtensionApi {
    const owner = `voice-ext-${ctx.automationName}-${randomUUID().slice(0, 8)}`;
    return createVoiceApi(ctx, owner);
  },
};

// ─── Hints extension (sdk.ext.gaze.elementsNear / sdk.ext.hints) ─────────────

import { rankCandidates } from "./hints/ranking";
import { showHintOverlay } from "./hints/overlay";
import { SelectorState, HintState } from "./hints/selectorState";
import { resolveHintRef, parseHintRef } from "./hints/refs";
import { Candidate, AXElement, ComputerUseAdapter } from "./hints/types";

/** Minimal adapter shape needed by hints from the sdk context. */
interface SdkComputerAdapter {
  accessibilityElements(opts?: { maxDepth?: number; maxElements?: number; interactiveOnly?: boolean }): Promise<AXElement[]>;
  performAccessibilityAction(id: string, action: string): Promise<void>;
  showOverlay(primitives: import("./hints/types").OverlayPrimitive[]): Promise<void>;
  clearOverlay(): Promise<void>;
  moveMouse(p: { x: number; y: number }): Promise<void>;
  click(button?: "left" | "right" | "middle", opts?: { double?: boolean }): Promise<void>;
  typeText(text: string, opts?: { app?: string }): Promise<void>;
  hotkey(...keys: string[]): Promise<void>;
}

/** The API returned by `sdk.ext.gaze` (extended with elementsNear). */
export interface GazeExtensionApiV2 extends GazeExtensionApi {
  elementsNear(opts?: {
    gazeX?: number;
    gazeY?: number;
    errorRadius?: { x: number; y: number };
    query?: string[];
    wholeWindow?: boolean;
  }): Promise<Candidate[]>;
}

/** The API returned by `sdk.ext.hints`. */
export interface HintsExtensionApi {
  show(opts?: { wholeWindow?: boolean; query?: string[] }): Promise<Candidate[]>;
  pick(ref: string): Candidate | undefined;
  clear(): void;
  state(): HintState | null;
}

function createHintsApi(
  ctx: AutomationExtensionContext,
  selector: SelectorState,
  getAdapter: () => SdkComputerAdapter | null,
  getGaze: () => Promise<GazeSample | null>,
): HintsExtensionApi {
  return {
    async show(opts: { wholeWindow?: boolean; query?: string[]; errorRadius?: { x: number; y: number } } = {}) {
      const adapter = getAdapter();
      if (!adapter) return [];
      const gaze = await getGaze();
      if (!gaze) return [];
      const errorRadius = opts.errorRadius ?? { ...GAZE_ERROR_RADIUS };
      const elements = await adapter.accessibilityElements({ maxDepth: 12, maxElements: 500 });
      const candidates = rankCandidates({
        gaze,
        errorRadius,
        elements,
        query: opts.query,
        wholeWindow: opts.wholeWindow,
      });
      selector.setHintState({ candidates, timestamp: selector.clock.now(), selectedIndex: -1, ttlMs: Number.POSITIVE_INFINITY });
      await showHintOverlay(selector, adapter as unknown as ComputerUseAdapter, candidates);
      return candidates;
    },
    pick(ref: string): Candidate | undefined {
      const state = selector.getHintState();
      if (!state) return undefined;
      return resolveHintRef(parseHintRef(ref), state.candidates);
    },
    clear() {
      selector.clearHintState();
    },
    state() {
      return selector.getHintState();
    },
  };
}

export const hintsExtension: AutomationSdkExtension = {
  type: AUTOMATION_SDK_EXTENSION,
  name: "hints",
  description:
    "Show gaze-targeted element labels (like Vimium hints) and pick elements by label. " +
    "Use `sdk.ext.hints.show()` to display overlaid labels near gaze; " +
    "`sdk.ext.hints.pick('button 1')` to resolve a label to an element ref; " +
    "`sdk.ext.gaze.elementsNear()` to get ranked AX elements near gaze without showing overlay.",
  typings: `
interface Candidate {
  element: AXElement; score: number;
  label: string; roleName: string; roleIndex: number; displayName?: string;
}
interface HintsExtension {
  show(opts?: { wholeWindow?: boolean; query?: string[] }): Promise<Candidate[]>;
  pick(ref: string): Candidate | undefined;
  clear(): void;
  state(): { candidates: Candidate[]; timestamp: number; selectedIndex: number; ttlMs: number } | null;
}
`,
  create(ctx: AutomationExtensionContext): HintsExtensionApi {
    const hubUrl = resolveHubUrl();
    // Each automation gets its own hint state (and services); disposed with it.
    const services = createVoiceServices();
    const selector = new SelectorState(services.clock);
    ctx.onDispose(() => selector.dispose());
    const getAdapter = (): SdkComputerAdapter | null => {
      try {
        return (services.computer as SdkComputerAdapter | undefined) ?? null;
      } catch { return null; }
    };
    const gazeClient = new GazeClient({ hubUrl });
    const getGaze = () => gazeClient.current({ maxAgeMs: 2000, timeoutMs: GAZE_TIMEOUT.normal });
    return createHintsApi(ctx, selector, getAdapter, getGaze);
  },
};

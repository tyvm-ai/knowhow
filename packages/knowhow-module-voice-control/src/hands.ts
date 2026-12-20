/**
 * HandsClient — the ONE client for the hand-gesture endpoints of the eye-tracking
 * hub (`/api/hands`, `/api/hand-shapes`). Used by the automation SDK
 * `sdk.ext.hands`; hub URL, auth and timeouts follow GazeClient.
 */

import { hubAuthHeaders } from "./hubAuth";
import { GAZE_TIMEOUT, resolveGazeHubUrl } from "./gaze";
import type { ConfigResolver } from "./config";

/** Pose gesture: exactly one of mask / hand / template. Re-posting a name with a template appends an example. */
export interface PoseGestureDef {
  name: string;
  type?: undefined;
  /** Five 0/1/* characters, thumb → little finger (* ignores a finger). */
  mask?: string;
  /** Index of a live hand whose pose should be learned. */
  hand?: number;
  /** A 91-number pose template. */
  template?: number[];
}
/** Two-handed gesture made of two (local) pose names. */
export interface CompoundGestureDef { name: string; type: "compound"; hands: [string, string] }
/** A pose combined with a motion (Wave, Swipe left, Swipe right, Circle clockwise, Circle counterclockwise). */
export interface MotionGestureDef { name: string; type: "motion"; pose?: string; motion: string }
/** Ordered known gesture names performed within `withinMs` (200–15000). */
export interface SequenceGestureDef { name: string; type: "sequence"; steps: string[]; withinMs: number }
/** A recorded movement: frames of feature vectors (re-posting a name appends another recording). */
export interface RecordingGestureDef { name: string; type: "recording"; frames: number[][] }

/** A gesture definition accepted by POST /api/hand-shapes. */
export type GestureDef =
  | { name: string; type: "demo"; timestamps: number[] }
  | PoseGestureDef
  | CompoundGestureDef
  | MotionGestureDef
  | SequenceGestureDef
  | RecordingGestureDef;

export interface GestureEvent {
  name: string;
  id: number;
  timestamp: number;
}

/** Mirrored, normalized (0..1) wrist position in the camera preview. */
export interface HandPosition { x: number; y: number }

/** One hand in a history frame (for deictic requests: "this", "that", "put it here"). */
export interface HandHistoryHand {
  id: number;
  name: string;
  feature: number[];
  template: number[];
  position: HandPosition;
  location?: string;
}

export interface HandHistoryFrame {
  timestamp: number;
  hands: HandHistoryHand[];
  posture?: import("./bodyGesture").BodyFrame;
  active?: string[];
}

export interface HandsLive {
  timestamp: number;
  body?: import("./bodyGesture").BodyPoint[];
  /** Live hands; each also has `position` (mirrored normalized wrist). */
  hands: Array<Record<string, unknown> & { position?: HandPosition; image?: HandPosition[] }>;
  /** Names of the gestures currently held. */
  active: string[];
  /** Recent gesture events. */
  events: GestureEvent[];
}

export interface HandsLibrary {
  builtins: Array<{ name: string; mask: string }>;
  custom: Array<{ name: string; mask?: string; template?: number[] }>;
}

export interface HandsClientOptions {
  hubUrl?: string;
  config?: ConfigResolver;
  /** Test seam; defaults to global fetch. */
  fetch?: typeof fetch;
}

export interface HandsRequestOptions {
  timeoutMs?: number;
}

export class HandsClient {
  private readonly fixedUrl?: string;
  private readonly config?: ConfigResolver;
  private readonly fetchImpl?: typeof fetch;

  constructor(opts: HandsClientOptions = {}) {
    this.fixedUrl = opts.hubUrl?.replace(/\/$/, "");
    this.config = opts.config;
    this.fetchImpl = opts.fetch;
  }

  get hubUrl(): string {
    return this.fixedUrl ?? resolveGazeHubUrl(this.config);
  }

  private doFetch(path: string, init: RequestInit & { timeoutMs: number }): Promise<Response> {
    const { timeoutMs, ...rest } = init;
    const f = this.fetchImpl ?? fetch;
    const headers = { ...hubAuthHeaders(), ...(rest.headers as Record<string, string> | undefined) };
    return f(`${this.hubUrl}${path}`, { ...rest, headers, signal: AbortSignal.timeout(timeoutMs) });
  }

  /** Current hands, held gestures and recent events; null when the hub is down. Never throws. */
  async live(opts: HandsRequestOptions = {}): Promise<HandsLive | null> {
    try {
      const res = await this.doFetch("/api/hands", { timeoutMs: opts.timeoutMs ?? GAZE_TIMEOUT.normal });
      if (!res.ok) return null;
      const data = (await res.json()) as Partial<HandsLive>;
      if (!data || typeof data !== "object") return null;
      return {
        ...(Array.isArray(data.body) ? { body: data.body } : {}),
        timestamp: Number(data.timestamp) || 0,
        hands: Array.isArray(data.hands) ? data.hands : [],
        active: Array.isArray(data.active) ? data.active : [],
        events: Array.isArray(data.events) ? data.events : [],
      };
    } catch {
      return null;
    }
  }

  /** Recent hand frames (oldest first), or [] when the hub is down. Never throws. */
  async history(opts: HandsRequestOptions = {}): Promise<HandHistoryFrame[]> {
    try {
      const res = await this.doFetch("/api/hands?history=1", { timeoutMs: opts.timeoutMs ?? GAZE_TIMEOUT.slow });
      if (!res.ok) return [];
      const data = await res.json();
      return Array.isArray(data) ? (data as HandHistoryFrame[]) : [];
    } catch {
      return [];
    }
  }

  /** Built-in and custom gestures; null when the hub is down. Never throws. */
  async library(opts: HandsRequestOptions = {}): Promise<HandsLibrary | null> {
    try {
      const res = await this.doFetch("/api/hand-shapes", { timeoutMs: opts.timeoutMs ?? GAZE_TIMEOUT.slow });
      if (!res.ok) return null;
      const data = (await res.json()) as Partial<HandsLibrary>;
      if (!data || typeof data !== "object") return null;
      return { builtins: data.builtins ?? [], custom: data.custom ?? [] };
    } catch {
      return null;
    }
  }

  private async send(method: "POST" | "DELETE", def: object, timeoutMs: number): Promise<HandsLibrary> {
    const res = await this.doFetch("/api/hand-shapes", {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(def),
      timeoutMs,
    });
    let data: any;
    try { data = await res.json(); } catch { data = undefined; }
    if (!res.ok) throw new Error(data?.error || `Hand gesture request failed (${res.status})`);
    return data as HandsLibrary;
  }

  /** Register a gesture. Rejects with the hub's message (bad def, name in use, hub down…). */
  register(def: GestureDef, opts: HandsRequestOptions = {}): Promise<HandsLibrary> {
    return this.send("POST", def, opts.timeoutMs ?? GAZE_TIMEOUT.slow);
  }

  /** Remove a custom gesture by name. Rejects on failure. */
  remove(name: string, opts: HandsRequestOptions = {}): Promise<HandsLibrary> {
    return this.send("DELETE", { name }, opts.timeoutMs ?? GAZE_TIMEOUT.slow);
  }
}

export function createHandsClient(hubUrl?: string, fetchImpl?: typeof fetch): HandsClient {
  return new HandsClient({ hubUrl, fetch: fetchImpl });
}

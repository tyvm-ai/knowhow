import { handLibrary } from "./handShapes";
import { mouthPage, staticAsset } from "./eyeTrackingPage";
import { createLipsTracker, LipsStatus, parseLipsFrame } from "./lips";
import { appendFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync, unlinkSync } from "fs";
import { createServer, IncomingMessage, ServerResponse } from "http";
import { gazeFeed, gestureFeed, markerScript } from "./gazeOverlay";
import { get } from "https";
import { homedir } from "os";
import { dirname, join } from "path";
import { ChildProcess, spawn, spawnSync } from "child_process";
import { createHash, randomUUID } from "crypto";
import { SmartSnapper, SmartSnapService, SnapResult } from "./smartSnap";
import { VisualDiffSnapper, VisualDiffSnapSettings } from "./visualDiffSnap";
import { createStandaloneComputerService, htmlGazeService } from "./computerService";
import { EYE_SERVICE_CONFIG, getDefaultConfig } from "./config";
import {
  HUB_TOKEN_ENV,
  generateHubToken,
  hasValidBearerToken,
  isAllowedHost,
  isAllowedOrigin,
  removeHubTokenIfMatches,
  writeHubToken,
} from "./hubAuth";
import { stderrSink, taggedLogger } from "./services/logger";
import { archiveSamples, listArchive, readArchiveSession, removeArchiveSession, restorableSamples, summarizeArchive } from "./eyeTrainingArchive";

/** The eye tracker's stdout can carry JSON lines, so its logs go to stderr. */
const eyeLog = (tag: "eye" | "eye-worker") => taggedLogger(tag, stderrSink);
import { EYE_EXPANDED_FEATURES, EYE_EXPANDED_FEATURES_POSE, EYE_HEAD_FEATURES, EYE_MAX_CAMERAS, EYE_RAW_FEATURES, EYE_RAW_FEATURES_POSE, eyeTrackingPage, eyeTrackingScript } from "./eyeTrackingPage";

const MODEL_URL = "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/latest/face_landmarker.task";
export const DEFAULT_EYE_MODEL = join(homedir(), ".cache", "knowhow", "eye-tracking", "face_landmarker.task");

export interface GazeSample {
  x: number;
  y: number;
  normalized: { x: number; y: number };
  confidence: number;
  phase: string;
  monitor: { x: number; y: number; width: number; height: number };
  timestamp: number;
  /** "page" when posted by the calibration page (which draws its own gaze box); absent for the desktop worker. */
  source?: string;
  /** Smart Snap (only present while it is enabled): the pre-snap gaze point, whether it snapped, and the element. */
  rawX?: number;
  rawY?: number;
  snapped?: boolean;
  snappedElement?: { role?: string; title?: string; bounds?: { x: number; y: number; width: number; height: number } };
}

export interface EyeTrackingOptions {
  port?: number;
  host?: string;
  open?: boolean;
  modelPath?: string;
  modelUrl?: string;
  onGaze?: (sample: GazeSample) => void;
  /** Python executable used by the background tracker (default: python3). */
  python?: string;
  cameraIndex?: number;
  /** Override the directory containing the persisted calibration and worker state. */
  cacheDir?: string;
  /** Test/embedding escape hatch; production defaults to starting the worker. */
  worker?: boolean;
  /** Explicit Bearer token for `/api/*` auth (defaults to a random 256-bit hex token). */
  authToken?: string;
  /** Path to persist the per-run Bearer token (`0600`). Pass `null` to skip writing a file. */
  tokenFilePath?: string | null;
  /** Smart Snap backend (default: the macOS Accessibility helper). Injectable for tests. */
  smartSnapService?: SmartSnapper;
  /** Injectable visual-diff snap service for tests. */
  visualDiffSnapper?: VisualDiffSnapper;
  /** Gaze tracking (default true). false = headless: no calibration needed, only hands and/or lips run. */
  eyes?: boolean;
  /** Hand tracking from the worker (default true; env KNOWHOW_EYE_HANDS=0 also disables). */
  hands?: boolean;
  /** Mouth activity from the face landmarks (default true; env KNOWHOW_EYE_LIPS=0 also disables). */
  lips?: boolean;
  lipThreshold?: number;
  /** Called for every lips frame the worker posts (numbers only, no images). */
  onLips?: (status: LipsStatus) => void;
}

/** Smart Snap settings, persisted to <cacheDir>/settings.json. */
export interface SmartSnapSettings { enabled: boolean; radius: number }
export const SMART_SNAP_MIN_RADIUS = 20;
export const SMART_SNAP_MAX_RADIUS = 400;
const SMART_SNAP_INTERVAL_MS = 60;
/** A snap result is reused for this long while the gaze stays within the radius of where it was computed. */
const SMART_SNAP_TTL_MS = 500;

export interface EyeMonitorRect { x: number; y: number; width: number; height: number }

/** Physical display identity: vendor+model+serial from CoreGraphics (macOS). Survives geometry changes. */
export interface DisplayInfo {
  id: number; x: number; y: number; width: number; height: number; main: boolean;
  vendor: number; model: number; serial: number;
}

/** One training frame: raw features per camera (FEATURE_VERSION 4; null = that camera lost the face) and the desktop-pixel target. */
export interface EyeSample { c: (number[] | null)[]; x: number; y: number; g?: string; w?: number }

/** Ridge model over the standardized expanded features of the cameras in its variant key; predicts desktop pixels. */
export interface EyeKrr { gamma: number; lambda?: number; C: number[][]; ax: number[]; ay: number[] }
export interface EyeRidge { mean: number[]; std: number[]; wx: number[]; wy: number[]; krr?: EyeKrr; lambda?: number; cvErrorPx?: number | null; samples?: number; dots?: number }
/** Variant key = cameras used: "01" (both), "0" (camera A only), "1" (camera B only). */
export type EyeVariants = Record<string, EyeRidge>;
export interface EyeMonitorModel { key?: string; monitor: EyeMonitorRect; variants: EyeVariants; head: (number[] | null)[]; cvErrorPx?: number | null; samples?: number }
/** Per-monitor drift correction (desktop px) added after the model; measured by Recenter or an accuracy test. */
export interface EyeAffine { a: number; b: number; c: number; d: number; tx: number; ty: number }
/** affine (optional, from the 5-point Recenter) acts in monitor-relative units about the monitor centre; dx/dy stay as the fallback. */
export interface EyeBias { key: string; monitor: EyeMonitorRect; dx: number; dy: number; affine?: EyeAffine; time?: number; source?: string }
/** Combined desktop model, optionally with a head-direction router and one model per monitor. */
export interface EyeModel { version: 4; fit?: number; ncam?: number; variants: EyeVariants; perMonitor?: EyeMonitorModel[]; headSd?: (number[] | null)[]; bias?: EyeBias[]; cvErrorPx?: number | null; routedCvErrorPx?: number | null; samples?: number; dots?: number }

export interface EyeCameraInfo { label?: string; deviceId?: string; width?: number; height?: number }
/** displayIdentity: [vendor, model, serial] stored at training time to survive geometry changes. */
export interface EyeMonitorTraining { monitor: EyeMonitorRect; label?: string; samples: EyeSample[]; displayIdentity?: [number, number, number] }

/** Persisted format: training samples per monitor plus one combined desktop model. */
export interface EyeCalibrationStore {
  version: 4;
  cameras?: EyeCameraInfo[];
  monitors: Record<string, EyeMonitorTraining>;
  model?: EyeModel;
}

export interface EyeCalibrationUpdate extends EyeMonitorTraining { cameras?: EyeCameraInfo[]; model: EyeModel; start?: boolean; epoch?: string | null; /** Run metadata + quality stats archived with the samples. */ session?: Record<string, unknown> }

const DEFAULT_CACHE_DIR = join(homedir(), ".cache", "knowhow", "eye-tracking");
const DEFAULT_VENV_PYTHON = join(DEFAULT_CACHE_DIR, "venv", "bin", "python");

export function monitorKey(m: EyeMonitorRect): string {
  return `${Math.round(m.x)},${Math.round(m.y)},${Math.round(m.width)}x${Math.round(m.height)}`;
}

export function resolveEyePython(explicit?: string): string {
  const configured = getDefaultConfig().get({ kind: "services", name: "eyeTracking" }, "python", EYE_SERVICE_CONFIG.python);
  return explicit || configured || (existsSync(DEFAULT_VENV_PYTHON) ? DEFAULT_VENV_PYTHON : "python3");
}

const DISPLAY_SWIFT_SRC = `
import Foundation
import CoreGraphics
var n: UInt32 = 0
CGGetActiveDisplayList(0, nil, &n)
var ids = [CGDirectDisplayID](repeating: 0, count: Int(n))
CGGetActiveDisplayList(n, &ids, &n)
var out: [[String: Any]] = []
for did in ids {
    let b = CGDisplayBounds(did)
    out.append([
        "id": Int(did),
        "x": Int(b.origin.x), "y": Int(b.origin.y),
        "width": Int(b.size.width), "height": Int(b.size.height),
        "main": CGDisplayIsMain(did) == 1,
        "vendor": Int(CGDisplayVendorNumber(did)),
        "model": Int(CGDisplayModelNumber(did)),
        "serial": Int(CGDisplaySerialNumber(did)),
    ])
}
let data = try! JSONSerialization.data(withJSONObject: out)
print(String(data: data, encoding: .utf8)!)
`;

/** Enumerate connected displays via Swift/CoreGraphics (macOS only). Returns [] on other platforms or error. */
export function enumerateDisplays(): DisplayInfo[] {
  if (process.platform !== "darwin") return [];
  const swiftSrc = DISPLAY_SWIFT_SRC;
  try {
    const result = spawnSync("swift", ["-"], { input: swiftSrc, encoding: "utf8", timeout: 10000 });
    if (result.error || result.status !== 0) return [];
    const displays: unknown[] = JSON.parse(result.stdout.trim());
    if (!Array.isArray(displays)) return [];
    return displays.filter((d: any) => d && Number.isFinite(d.id) && Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.width) && Number.isFinite(d.height)) as DisplayInfo[];
  } catch { return []; }
}

/** Non-blocking variant for the periodic watcher: `swift -` takes 1-2 s and must not stall the HTTP server. */
export function enumerateDisplaysAsync(): Promise<DisplayInfo[]> {
  if (process.platform !== "darwin") return Promise.resolve([]);
  return new Promise((resolve) => {
    try {
      const child = spawn("swift", ["-"], { stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } resolve([]); }, 10000);
      child.stdout.on("data", (c) => { out += c; });
      child.on("error", () => { clearTimeout(timer); resolve([]); });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) return resolve([]);
        try {
          const list: unknown = JSON.parse(out.trim());
          resolve(Array.isArray(list) ? list.filter((d: any) => d && [d.id, d.x, d.y, d.width, d.height].every(Number.isFinite)) as DisplayInfo[] : []);
        } catch { resolve([]); }
      });
      child.stdin.on("error", () => { /* swift exited early */ });
      child.stdin.end(DISPLAY_SWIFT_SRC);
    } catch { resolve([]); }
  });
}

/** Build a map from calibration monitor key to the live DisplayInfo that matches it (or undefined). */
export function matchDisplaysToCalibration(
  monitors: Record<string, EyeMonitorTraining>,
  live: DisplayInfo[]
): Record<string, DisplayInfo | undefined> {
  const byGeom = new Map(live.map((d) => [monitorKey(d), d]));
  const byId = new Map(live.map((d) => [`${d.vendor}:${d.model}:${d.serial}`, d]));
  const single = live.length === 1 ? live[0] : undefined;
  const result: Record<string, DisplayInfo | undefined> = {};
  for (const [key, entry] of Object.entries(monitors)) {
    const idKey = entry.displayIdentity ? entry.displayIdentity.join(":") : undefined;
    result[key] = (idKey ? byId.get(idKey) : undefined) ?? byGeom.get(key) ?? single;
  }
  return result;
}

const finite = (v: unknown, n?: number) => Array.isArray(v) && (n === undefined || v.length === n) && v.every(Number.isFinite);
const validRect = (m: any): m is EyeMonitorRect => !!m && [m.x, m.y, m.width, m.height].every(Number.isFinite) && m.width > 0 && m.height > 0;
const VARIANT = /^(0|1|01)$/;

export function validSamples(value: unknown): value is EyeSample[] {
  return Array.isArray(value) && value.length <= 40000 && value.every((s) =>
    !!s && Array.isArray(s.c) && s.c.length >= 1 && s.c.length <= EYE_MAX_CAMERAS
    && s.c.every((f: unknown) => f === null || finite(f, EYE_RAW_FEATURES) || finite(f, EYE_RAW_FEATURES_POSE)) && s.c.some((f: unknown) => f !== null)
    && Number.isFinite(s.x) && Number.isFinite(s.y)
    && (s.g === undefined || typeof s.g === "string") && (s.w === undefined || Number.isFinite(s.w)));
}

/** Optional kernel correction on a variant: one centre per training dot (standardized features) plus x/y weights. */
function validKrr(k: any, n: number): boolean {
  if (k === undefined || k === null) return true;
  return !!k && Number.isFinite(k.gamma) && k.gamma > 0 && Array.isArray(k.C) && k.C.length >= 1 && k.C.length <= 5000
    && k.C.every((c: unknown) => finite(c, n)) && finite(k.ax, k.C.length) && finite(k.ay, k.C.length);
}

function validVariants(vs: any): boolean {
  if (!vs || typeof vs !== "object" || !Object.keys(vs).length) return false;
  return Object.entries<any>(vs).every(([key, m]) => {
    if (!VARIANT.test(key) || !m || !Array.isArray(m.mean)) return false;
    // Legacy models have 14 features per camera, upgraded (6-DoF pose) ones 20.
    const n = m.mean.length === EYE_EXPANDED_FEATURES_POSE * key.length ? EYE_EXPANDED_FEATURES_POSE * key.length : EYE_EXPANDED_FEATURES * key.length;
    return finite(m.mean, n) && finite(m.std, n) && finite(m.wx, n + 1) && finite(m.wy, n + 1) && validKrr(m.krr, n);
  });
}

const validHead = (h: unknown, n: number) => Array.isArray(h) && h.length >= 1 && h.length <= n && h.every((v) => v === null || finite(v, EYE_HEAD_FEATURES.length));

const validAffine = (a: any) => a === undefined || a === null || (typeof a === "object" && [a.a, a.b, a.c, a.d, a.tx, a.ty].every(Number.isFinite)
  && [a.a, a.d].every((v) => v >= 0.25 && v <= 2) && [a.b, a.c].every((v) => Math.abs(v) <= 1) && Math.abs(a.tx) <= 2000 && Math.abs(a.ty) <= 2000);

const validBias = (b: unknown) => b === undefined || b === null || (Array.isArray(b) && b.length <= 16 && b.every((e) =>
  !!e && typeof e.key === "string" && validRect(e.monitor) && Number.isFinite(e.dx) && Number.isFinite(e.dy) && Math.abs(e.dx) <= 2000 && Math.abs(e.dy) <= 2000 && validAffine(e.affine)));

export function validModel(value: unknown): value is EyeModel {
  const m = value as Partial<EyeModel>;
  if (!m || m.version !== 4 || !validVariants(m.variants)) return false;
  if (!validBias(m.bias)) return false;
  if (m.perMonitor === undefined) return true;
  // Optional head-direction router: per-monitor variants plus that monitor's mean head pose per camera.
  return Array.isArray(m.perMonitor) && m.perMonitor.length <= 16 && validHead(m.headSd, EYE_MAX_CAMERAS)
    && m.perMonitor.every((p) => !!p && validVariants(p.variants) && validRect(p.monitor) && validHead(p.head, EYE_MAX_CAMERAS));
}

function validCameras(c: unknown): boolean {
  return c === undefined || (Array.isArray(c) && c.length <= EYE_MAX_CAMERAS && c.every((x) => !!x && typeof x === "object" && (x.label === undefined || typeof x.label === "string")));
}

function validUpdate(value: unknown): value is EyeCalibrationUpdate {
  const c = value as Partial<EyeCalibrationUpdate>;
  return !!c && validRect(c.monitor) && validSamples(c.samples) && validModel(c.model)
    && validCameras(c.cameras) && (c.label === undefined || typeof c.label === "string")
    && (c.session === undefined || (!!c.session && typeof c.session === "object" && !Array.isArray(c.session) && JSON.stringify(c.session).length < 2_000_000));
}

/** Copy every monitor of a store into the permanent archive (idempotent). Never throws. */
function archiveStore(cacheDir: string, store: EyeCalibrationStore | undefined, note: string): void {
  if (!store) return;
  for (const [key, m] of Object.entries(store.monitors)) {
    try {
      if (m.samples.length) archiveSamples(cacheDir, { monitorKey: key, monitor: m.monitor, label: m.label, displayIdentity: m.displayIdentity, cameras: store.cameras, samples: m.samples });
    } catch (error) { eyeLog("eye").info(`training archive (${note}) failed for ${key}: ${error instanceof Error ? error.message : String(error)}`); }
  }
}

/** Returns the v4 store, or undefined when missing or written by an older (incompatible) feature version. */
export function loadCalibrationStore(path: string): EyeCalibrationStore | undefined {
  if (!existsSync(path)) return undefined;
  const saved: any = JSON.parse(readFileSync(path, "utf8"));
  if (saved?.version !== 4 || !saved.monitors || typeof saved.monitors !== "object") return undefined;
  const monitors: Record<string, EyeMonitorTraining> = {};
  for (const [key, value] of Object.entries<any>(saved.monitors)) {
    if (value && validRect(value.monitor) && validSamples(value.samples)) {
      const identity = Array.isArray(value.displayIdentity) && value.displayIdentity.length === 3 && value.displayIdentity.every(Number.isFinite) ? value.displayIdentity as [number, number, number] : undefined;
      monitors[key] = { monitor: value.monitor, label: value.label, samples: value.samples, displayIdentity: identity };
    }
  }
  return { version: 4, cameras: validCameras(saved.cameras) ? saved.cameras : undefined, monitors, model: validModel(saved.model) ? saved.model : undefined };
}

/** Camera identity used to decide whether old training still applies (labels in A/B order). */
export const cameraSignature = (cameras?: EyeCameraInfo[]) => (cameras || []).map((c) => c.label || "").join(" | ");

const rectsOverlap = (a: EyeMonitorRect, b: EyeMonitorRect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/**
 * Key of saved training (same camera setup) whose monitor overlaps the update's monitor under a different key.
 * Two keys for one physical area is how a bogus window size ("0,0,1032x1376") ended up stealing routing.
 */
export function overlappingMonitor(store: EyeCalibrationStore | undefined, update: EyeCalibrationUpdate): string | undefined {
  if (!store) return undefined;
  if (update.cameras && store.cameras && cameraSignature(update.cameras) !== cameraSignature(store.cameras)) return undefined;
  const key = monitorKey(update.monitor);
  return Object.entries(store.monitors).find(([k, m]) => k !== key && rectsOverlap(m.monitor, update.monitor))?.[0];
}

/** Merge one monitor's training into the store (a camera-setup change discards other monitors' training). */
export function mergeCalibration(store: EyeCalibrationStore | undefined, update: EyeCalibrationUpdate): EyeCalibrationStore {
  let next: EyeCalibrationStore = store || { version: 4, monitors: {} };
  if (update.cameras && next.cameras && cameraSignature(update.cameras) !== cameraSignature(next.cameras)) next = { version: 4, monitors: {} };
  // Preserve existing displayIdentity for this monitor key if the update doesn't supply one.
  const key = monitorKey(update.monitor);
  const existingEntry = next.monitors[key];
  const identity = update.displayIdentity ?? existingEntry?.displayIdentity;
  return {
    version: 4,
    cameras: update.cameras ?? next.cameras,
    monitors: { ...next.monitors, [key]: { monitor: update.monitor, label: update.label, samples: update.samples, displayIdentity: identity } },
    model: update.model,
  };
}

/**
 * Backfill displayIdentity for calibration monitors that lack it, when the current live display layout
 * matches the calibration geometry exactly (geometry-stable match). Returns updated store or original if
 * no changes were needed.
 */
export function backfillDisplayIdentities(store: EyeCalibrationStore, live: DisplayInfo[]): EyeCalibrationStore {
  const byGeom = new Map(live.map((d) => [monitorKey(d), d]));
  let changed = false;
  const monitors = { ...store.monitors };
  for (const [key, entry] of Object.entries(monitors)) {
    if (entry.displayIdentity) continue;  // already set
    const d = byGeom.get(key);
    if (!d) continue;  // no geometry match — can't safely assign
    monitors[key] = { ...entry, displayIdentity: [d.vendor, d.model, d.serial] };
    changed = true;
  }
  return changed ? { ...store, monitors } : store;
}

/**
 * Map browser camera labels (e.g. "Logitech Webcam C925e (046d:085b)") to OpenCV/AVFoundation indices.
 * Browser and OpenCV enumerate cameras in different orders, so indices from the page cannot be reused.
 */
export function resolveCameraIndices(labels: string[], listing?: string): number[] | undefined {
  let text = listing;
  if (text === undefined) {
    if (process.platform !== "darwin") return undefined;
    const out = spawnSync("ffmpeg", ["-hide_banner", "-f", "avfoundation", "-list_devices", "true", "-i", ""], { encoding: "utf8", timeout: 8000 });
    if (out.error) return undefined;
    text = `${out.stdout || ""}${out.stderr || ""}`;
  }
  const names: string[] = [];
  let video = false;
  for (const line of text.split("\n")) {
    if (/AVFoundation video devices/.test(line)) { video = true; continue; }
    if (/AVFoundation audio devices/.test(line)) break;
    const m = video && line.match(/\]\s*\[(\d+)\]\s*(.+)$/);
    if (m) names[Number(m[1])] = m[2].trim();
  }
  if (!names.length) return undefined;
  const norm = (s: string) => s.replace(/\s*\([0-9a-f]{4}:[0-9a-f]{4}\)\s*$/i, "").trim().toLowerCase();
  const used = new Set<number>();
  const result: number[] = [];
  for (const label of labels) {
    const want = norm(label);
    const index = names.findIndex((n, i) => !used.has(i) && n && (norm(n) === want || want.includes(norm(n)) || norm(n).includes(want)));
    if (index < 0) return undefined;
    used.add(index);
    result.push(index);
  }
  return result;
}

function download(url: string, destination: string): Promise<void> {
  mkdirSync(dirname(destination), { recursive: true });
  return new Promise((resolve, reject) => {
    const request = get(url, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        download(response.headers.location, destination).then(resolve, reject);
        return;
      }
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Could not download MediaPipe model: HTTP ${response.statusCode}`));
        return;
      }
      const output = createWriteStream(destination);
      response.pipe(output);
      output.on("finish", () => output.close(() => resolve()));
      output.on("error", reject);
    });
    request.on("error", reject);
  });
}

export async function ensureEyeTrackingModel(path = DEFAULT_EYE_MODEL, url = MODEL_URL): Promise<string> {
  if (existsSync(path) && statSync(path).size > 1_000_000) return path;
  eyeLog("eye").info(`downloading local MediaPipe face model to ${path}`);
  await download(url, path);
  return path;
}

function mediaPipeRoot(): string {
  const entry = require.resolve("@mediapipe/tasks-vision");
  return dirname(entry);
}

function contentType(path: string): string {
  if (path.endsWith(".mjs") || path.endsWith(".js")) return "text/javascript";
  if (path.endsWith(".wasm")) return "application/wasm";
  if (path.endsWith(".task")) return "application/octet-stream";
  return "text/plain";
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** Request-body cap for the hands routes (>= 128 KB: frames and recorded gestures are large). */
export const HANDS_BODY_LIMIT = 256_000;

async function body(req: IncomingMessage, maxBytes = 64_000): Promise<string> {
  let value = "";
  for await (const chunk of req) {
    value += chunk;
    if (value.length > maxBytes) throw new Error("Request body is too large");
  }
  return value;
}

function isGazeSample(value: unknown): value is GazeSample {
  if (!value || typeof value !== "object") return false;
  const sample = value as Partial<GazeSample>;
  const normalized = sample.normalized;
  const monitor = sample.monitor;
  return [sample.x, sample.y, sample.timestamp, sample.confidence].every(Number.isFinite)
    && typeof sample.phase === "string"
    && !!normalized
    && [normalized.x, normalized.y].every(Number.isFinite)
    && normalized.x >= 0 && normalized.x <= 1
    && normalized.y >= 0 && normalized.y <= 1
    && !!monitor
    && [monitor.x, monitor.y, monitor.width, monitor.height].every(Number.isFinite)
    && Number(sample.confidence) >= 0 && Number(sample.confidence) <= 1;
}

export async function startEyeTrackingServer(options: EyeTrackingOptions = {}) {
  const host = options.host || "127.0.0.1";
  const port = options.port ?? 7465;
  let actualPort = port;
  const authToken = options.authToken || generateHubToken();
  const useEyes = options.eyes !== false;
  const useLips = options.lips !== false && process.env.KNOWHOW_EYE_LIPS !== "0";
  const modelPath = useEyes || useLips ? await ensureEyeTrackingModel(options.modelPath, options.modelUrl)
    : options.modelPath || DEFAULT_EYE_MODEL;
  const writtenTokenPath = options.tokenFilePath === null ? undefined : writeHubToken(authToken, options.tokenFilePath);
  const vendor = mediaPipeRoot();
  const cacheDir = options.cacheDir || DEFAULT_CACHE_DIR;
  const downloads = new Map<string, Promise<void>>();
  const studioModels = new Map([
    ["/model/hand_landmarker.task", "hand_landmarker/hand_landmarker"],
    ["/model/pose_landmarker_lite.task", "pose_landmarker/pose_landmarker_lite"],
  ]);
  let hands: ReturnType<typeof handLibrary> | undefined;
  let studioUntil = 0;
  const useHands = options.hands !== false && process.env.KNOWHOW_EYE_HANDS !== "0";
  const lipsTracker = createLipsTracker({ enabled: useLips, onChange: options.onLips, moveThreshold: options.lipThreshold });
  const calibrationPath = join(cacheDir, "calibration.json");
  const accuracyPath = join(cacheDir, "accuracy.jsonl");
  const sessionsPath = join(cacheDir, "sessions.jsonl");
  const epochPath = join(cacheDir, "epoch");
  const archiveDirPath = join(cacheDir, "training-archive");
  let worker: ChildProcess | undefined;
  // Tail of the worker's stderr and its exit code, so a crash right after handoff is reported instead of "started".
  let workerInfo: { code?: number | null; tail: string[]; startedAt?: number } | undefined;
  let latest: GazeSample | undefined;
  // Live drift correction from confirmed targets (POST /api/correct), per monitor key, applied to desktop-worker
  // gaze. Lets a confirmed action (a click on a snapped target) keep nudging the estimate back onto the user's gaze.
  let latestRaw: GazeSample | undefined;
  let latestRawAt = 0;
  const corrections = new Map<string, { dx: number; dy: number; n: number; time: number }>();

  // ─── Smart Snap (macOS Accessibility) ─────────────────────────────────────
  const settingsPath = join(cacheDir, "settings.json");
  const smartSnap: SmartSnapSettings = { enabled: false, radius: 140 };
  const clampRadius = (r: number) => Math.min(SMART_SNAP_MAX_RADIUS, Math.max(SMART_SNAP_MIN_RADIUS, Math.round(r)));
  try {
    const saved = JSON.parse(readFileSync(settingsPath, "utf8"))?.smartSnap;
    if (saved && typeof saved.enabled === "boolean") smartSnap.enabled = saved.enabled;
    if (saved && Number.isFinite(saved.radius)) smartSnap.radius = clampRadius(saved.radius);
  } catch { /* no settings yet */ }
  const visualDiffSnapper = options.visualDiffSnapper ?? new VisualDiffSnapper();
  try {
    const savedVd = JSON.parse(readFileSync(settingsPath, "utf8"))?.visualDiffSnap;
    if (savedVd && typeof savedVd === "object") visualDiffSnapper.configure(savedVd as Partial<VisualDiffSnapSettings>);
  } catch { /* no settings yet */ }
  const saveSettings = () => {
    let all: Record<string, unknown> = {};
    try { all = JSON.parse(readFileSync(settingsPath, "utf8")) || {}; } catch { /* new file */ }
    mkdirSync(cacheDir, { recursive: true });
    const vd = visualDiffSnapper.status();
    const visualDiffSnap = { enabled: vd.enabled, radius: vd.radius, fps: vd.fps, scale: vd.scale, roiSize: vd.roiSize, regionTtlMs: vd.regionTtlMs };
    writeFileSync(settingsPath, JSON.stringify({ ...all, smartSnap, visualDiffSnap }, null, 2));
  };
  const snapper: SmartSnapper = options.smartSnapService ?? new SmartSnapService({ cacheDir });
  let snapInFlight = false;
  let snapLastAt = 0;
  let snapCache: { result: SnapResult; at: number; fromX: number; fromY: number } | undefined;
  /** Never blocks: starts at most one query per interval and reuses the latest result while it is still near the gaze. */
  const applySmartSnap = (sample: GazeSample): GazeSample => {
    const now = Date.now();
    if (!snapInFlight && now - snapLastAt >= SMART_SNAP_INTERVAL_MS) {
      snapInFlight = true;
      snapLastAt = now;
      const fromX = sample.x, fromY = sample.y;
      void snapper.query(fromX, fromY, smartSnap.radius)
        .then((result) => { snapCache = { result, at: Date.now(), fromX, fromY }; })
        .catch(() => { snapCache = undefined; })
        .finally(() => { snapInFlight = false; });
    }
    const c = snapCache;
    const base = { ...sample, rawX: sample.x, rawY: sample.y };
    if (!c || !c.result.snapped || now - c.at > SMART_SNAP_TTL_MS || !Number.isFinite(c.result.x) || !Number.isFinite(c.result.y)
      || Math.hypot(sample.x - c.result.x!, sample.y - c.result.y!) > smartSnap.radius) return { ...base, snapped: false };
    const m = sample.monitor;
    const x = Math.min(m.x + m.width - 1, Math.max(m.x, c.result.x!)), y = Math.min(m.y + m.height - 1, Math.max(m.y, c.result.y!));
    return { ...base, x: Math.round(x), y: Math.round(y), normalized: { x: (x - m.x) / m.width, y: (y - m.y) / m.height }, snapped: true,
      snappedElement: { role: c.result.role, title: c.result.title, bounds: c.result.bounds } };
  };

  // ─── Live display watcher ─────────────────────────────────────────────────
  let liveDisplays: DisplayInfo[] = [];
  let displayWatcherTimer: ReturnType<typeof setInterval> | undefined;
  // refreshDisplays is defined here but called after readStore is initialized below.
  let readStoreFn: (() => EyeCalibrationStore | undefined) | undefined;

  let refreshing = false;
  async function refreshDisplays(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    let fresh: DisplayInfo[];
    try { fresh = await enumerateDisplaysAsync(); } finally { refreshing = false; }
    const prevKeys = liveDisplays.map((d) => monitorKey(d)).sort().join(",");
    const nextKeys = fresh.map((d) => monitorKey(d)).sort().join(",");
    if (prevKeys !== nextKeys) {
      eyeLog("eye").info(`connected displays changed: [${nextKeys || "none"}]`);
      // Attempt lazy backfill of displayIdentity when layout matches calibration.
      const store = readStoreFn?.();
      if (store && fresh.length > 0) {
        const updated = backfillDisplayIdentities(store, fresh);
        if (updated !== store) {
          try { writeFileSync(calibrationPath, JSON.stringify(updated)); eyeLog("eye").info("backfilled displayIdentity for calibration monitors"); } catch { /* read-only */ }
        }
      }
    }
    liveDisplays = fresh;
  }

  // ─── Gaze history ring buffer (≥ 5 s of live samples) ────────────────────
  const GAZE_HISTORY_DURATION_MS = 5_000;
  const gazeHistory: GazeSample[] = [];
  function pushGazeHistory(sample: GazeSample): void {
    gazeHistory.push(sample);
    const cutoff = Date.now() - GAZE_HISTORY_DURATION_MS - 500;
    while (gazeHistory.length > 1 && gazeHistory[0].timestamp < cutoff) gazeHistory.shift();
  }

  // ─── Voice command hub ────────────────────────────────────────────────────
  interface CommandRegistration {
    phrases: Array<{ phrase: string; aliases?: string[]; description?: string }>;
    owner: string;
    ttlMs: number;
    expiresAt: number;
  }
  const commandRegistrations = new Map<string, CommandRegistration>();
  const voiceSseClients = new Set<ServerResponse>();

  /** Broadcast an event to all connected SSE clients. */
  function broadcastVoiceEvent(event: unknown): void {
    const data = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of voiceSseClients) {
      try { client.write(data); } catch { voiceSseClients.delete(client); }
    }
  }

  /** Expire registrations whose TTL has elapsed. */
  function pruneCommandRegistrations(): void {
    const now = Date.now();
    for (const [owner, reg] of commandRegistrations) {
      if (now > reg.expiresAt) commandRegistrations.delete(owner);
    }
  }

  /** Build the current spec list (deduplicated by phrase). */
  function currentCommandSpecs(): Array<{ phrase: string; aliases?: string[]; description?: string }> {
    pruneCommandRegistrations();
    const seen = new Set<string>();
    const result: Array<{ phrase: string; aliases?: string[]; description?: string }> = [];
    for (const reg of commandRegistrations.values()) {
      for (const spec of reg.phrases) {
        if (!seen.has(spec.phrase)) { seen.add(spec.phrase); result.push(spec); }
      }
    }
    return result;
  }

  // The epoch changes on every reset; saves from a page that loaded an older epoch (another tab, or a
  // page left open across a reset) are rejected instead of silently resurrecting the old training.
  let epoch = existsSync(epochPath) ? readFileSync(epochPath, "utf8").trim() : "";
  if (!epoch) {
    // Persist it so a server restart mid-training does not invalidate the open page's saves.
    epoch = Date.now().toString(36);
    try { mkdirSync(cacheDir, { recursive: true }); writeFileSync(epochPath, epoch); } catch { /* read-only cache: epoch stays in memory */ }
  }
  const appendLog = (entry: unknown) => { mkdirSync(cacheDir, { recursive: true }); appendFileSync(sessionsPath, JSON.stringify(entry) + "\n"); };

  const stopWorker = () => {
    if (worker && !worker.killed) worker.kill("SIGTERM");
    worker = undefined;
  };
  const readStore = () => { try { return loadCalibrationStore(calibrationPath); } catch { return undefined; } };
  // Wire up forward reference and start the display watcher now that readStore is available.
  readStoreFn = readStore;
  liveDisplays = enumerateDisplays();  // Initial synchronous enumeration (before serving).
  displayWatcherTimer = setInterval(() => { void refreshDisplays(); }, 5000).unref();
  const startWorker = (): number => {
    stopWorker();
    const store = useEyes ? readStore() : undefined;
    if (useEyes && !store?.model) throw new Error("No trained gaze model yet; train at least one monitor first");
    if (!useEyes && !useHands && !useLips) throw new Error("Eyes, hands and lips are all disabled; nothing to track");
    const labels = useEyes ? (store?.cameras || []).map((c) => c.label || "") : [];
    if (options.worker === false) return Math.max(1, labels.length);
    const python = resolveEyePython(options.python);
    const preflight = spawnSync(python, ["-c", "import cv2, mediapipe; from mediapipe.tasks.python import vision"], { encoding: "utf8" });
    if (preflight.error || preflight.status !== 0) {
      const detail = (preflight.stderr || preflight.error?.message || "unknown import error").trim();
      throw new Error(`Python eye-tracking dependencies are unavailable (${python}): ${detail}. Install with 'python3.12 -m venv ~/.cache/knowhow/eye-tracking/venv && ~/.cache/knowhow/eye-tracking/venv/bin/pip install "mediapipe==0.10.21"'`);
    }
    // python/ is copied to ts_build/python by the compile script; from source it sits next to src/.
    const workerPath = existsSync(join(__dirname, "python", "eyeTrackingWorker.py"))
      ? join(__dirname, "python", "eyeTrackingWorker.py")
      : join(__dirname, "..", "python", "eyeTrackingWorker.py");
    if (!existsSync(workerPath)) throw new Error(`Native eye-tracking worker is missing: ${workerPath}`);
    // Cameras are matched by name: browser and OpenCV order devices differently.
    let indices = labels.length ? resolveCameraIndices(labels) : undefined;
    if (!indices) indices = labels.length > 1 ? labels.map((_, i) => i) : [0];
    if (options.cameraIndex !== undefined) indices[0] = options.cameraIndex;
    eyeLog("eye").info(`desktop tracker cameras: ${indices.map((ix, i) => `${i ? "B" : "A"}=${ix}${labels[i] ? ` (${labels[i]})` : ""}`).join(", ")}`);
    const args = [workerPath, "--model", modelPath, "--url", `http://${host}:${actualPort}/api/gaze`];
    if (useEyes) args.push("--calibration", calibrationPath); else args.push("--no-eyes");
    if (!useHands) args.push("--no-hands");
    if (!useLips) args.push("--no-lips");
    for (const ix of indices) args.push("--camera", String(ix));
    const info: { code?: number | null; tail: string[]; startedAt?: number } = { tail: [], startedAt: Date.now() };
    workerInfo = info;
    worker = spawn(python, args, {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, [HUB_TOKEN_ENV]: authToken },
    });
    worker.stderr?.on("data", (chunk) => {
      for (const line of String(chunk).split("\n")) if (line.trim()) { info.tail.push(line); if (info.tail.length > 12) info.tail.shift(); }
      // MediaPipe/absl logs are noisy; only surface our own messages and real errors.
      for (const line of String(chunk).split("\n")) {
        if (line && !/^[IW]\d{4} |XNNPACK|absl::InitializeLog/.test(line)) eyeLog("eye-worker").info(`${line}`);
      }
    });
    worker.on("error", (error) => eyeLog("eye-worker").info(`${error.message}`));
    worker.on("exit", (code) => { info.code = code ?? -1; if (code && code !== 0) eyeLog("eye-worker").info(`exited with code ${code}`); });
    return indices.length;
  };

  // One-time import: training that predates the archive is copied in so it is never only in the working set.
  try {
    const existing = readStore();
    if (existing) {
      const known = new Map(listArchive(cacheDir).map((m) => [m.monitorKey, m.rows] as const));
      const sparse: EyeCalibrationStore = { ...existing, monitors: Object.fromEntries(Object.entries(existing.monitors).filter(([k, m]) => !known.has(k) || m.samples.length > (listArchive(cacheDir).filter((a) => a.monitorKey === k).reduce((n, a) => n + a.rows, 0)))) };
      archiveStore(cacheDir, sparse, "startup-import");
    }
  } catch (error) { eyeLog("eye").info(`training archive import failed: ${error instanceof Error ? error.message : String(error)}`); }

  /** startWorker, then wait briefly so an immediate crash (import error, bad calibration, no camera) is reported to the page. */
  const startWorkerChecked = async (): Promise<number> => {
    const cameras = startWorker();
    if (options.worker === false || !worker) return cameras;
    const info = workerInfo;
    const until = Date.now() + 2500;
    while (Date.now() < until && info && info.code === undefined) await new Promise((r) => setTimeout(r, 100));
    if (info && info.code !== undefined) {
      const detail = info.tail.filter((l) => !/^[IW]\d{4} |XNNPACK|absl::InitializeLog/.test(l)).slice(-4).join(" | ");
      worker = undefined;
      throw new Error(`Desktop tracker exited immediately (code ${info.code})${detail ? `: ${detail}` : ""}`);
    }
    return cameras;
  };

  const overlayPort = Number(process.env.KNOWHOW_OVERLAY_PORT || 17466);
  const feed = process.env.KNOWHOW_OVERLAY_GAZE !== "0" && Number.isInteger(overlayPort) && overlayPort > 0 && overlayPort <= 65535
    ? gazeFeed(overlayPort) : undefined;
  const gestures = process.env.KNOWHOW_OVERLAY_GESTURE !== "0" && Number.isInteger(overlayPort) && overlayPort > 0 && overlayPort <= 65535
    ? gestureFeed(overlayPort) : undefined;

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${host}`);
      res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
      res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
      if (!isAllowedHost(req.headers.host, actualPort)) {
        json(res, 403, { error: "Forbidden host" });
        return;
      }
      if (!isAllowedOrigin(req.headers.origin, actualPort)) {
        json(res, 403, { error: "Forbidden origin" });
        return;
      }
      if (url.pathname.startsWith("/api/") && !hasValidBearerToken(req.headers.authorization, authToken)) {
        json(res, 401, { error: "Unauthorized" });
        return;
      }
      if (url.pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(eyeTrackingPage(authToken));
        return;
      }
      if (url.pathname === "/eye-tracking.js") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(eyeTrackingScript());
        return;
      }
      if (["/hands", "/hands.js", "/gesture-export.js"].includes(url.pathname)) {
        const page = url.pathname === "/hands";
        res.writeHead(200, { "content-type": (page ? "text/html" : "text/javascript") + "; charset=utf-8", "cache-control": "no-store" });
        res.end(page ? staticAsset("hands.html").replace("__TOKEN__", () => JSON.stringify(authToken).replace(/</g, "\\u003c")) : staticAsset(url.pathname.slice(1)));
        return;
      }
      if (url.pathname === "/api/hands" || url.pathname === "/api/hand-shapes") {
        hands ??= handLibrary(join(cacheDir, "hand-shapes.json"));
        const live = url.pathname === "/api/hands";
        if (req.method === "GET") {
          json(res, 200, live ? (url.searchParams.get("history") === "1" ? hands.history() : hands.live()) : hands.library());
          return;
        }
        if (req.method !== "POST" && (live || req.method !== "DELETE")) {
          json(res, 405, { error: "Unsupported method" });
          return;
        }
        try {
          // Hand frames (2 × 21 landmarks) and recorded gestures exceed the 64 KB default.
          const data = JSON.parse(await body(req, HANDS_BODY_LIMIT));
          if (live) {
            // Never interleave two camera streams in one temporal recognizer.
            const native = url.searchParams.get("source") === "worker";
            if (native && Date.now() < studioUntil) {
              res.writeHead(204).end();
              return;
            }
            const result = hands.frame(data);
            if (!native) studioUntil = Date.now() + 1000;
            // frame() reports only NEW events; forward each exactly once to desktop overlays as knowhow:gesture.
            if (result.events?.length) gestures?.send(result.events, result.active);
            json(res, 200, result);
          } else {
            json(res, 200, hands.edit(data, req.method === "DELETE"));
          }
        } catch (error) {
          json(res, 400, { error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      if (url.pathname === "/mouth" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        res.end(mouthPage(authToken));
        return;
      }
      if (url.pathname === "/mouth.js" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
        res.end(staticAsset("mouth.js"));
        return;
      }
      if (url.pathname === "/api/lips") {
        if (req.method === "GET") {
          const within = Number(url.searchParams.get("withinMs"));
          // Always 200: enabled/running tell "no signal" apart from "silent".
          json(res, 200, lipsTracker.status(Number.isFinite(within) && within > 0 ? Math.min(within, 30_000) : undefined));
          return;
        }
        if (req.method === "POST") {
          // Numbers only: a frame is {present, open, width}; anything else (e.g. images) is rejected.
          let frame;
          try { frame = parseLipsFrame(JSON.parse(await body(req, 2_000))); } catch { frame = undefined; }
          if (!frame) { json(res, 400, { error: "Invalid lips frame" }); return; }
          if (!lipsTracker.enabled) { res.writeHead(204).end(); return; }
          json(res, 200, lipsTracker.push(frame));
          return;
        }
        json(res, 405, { error: "Unsupported method" });
        return;
      }
      if (url.pathname === "/api/gaze" && req.method === "GET") {
        json(res, latest ? 200 : 204, latest || {});
        return;
      }
      if (url.pathname === "/api/gaze" && req.method === "POST") {
        const candidate: unknown = JSON.parse(await body(req));
        if (!isGazeSample(candidate)) {
          json(res, 400, { error: "Invalid gaze sample" });
          return;
        }
        let sample = candidate;
        if (candidate.source !== "page") {
          // Desktop-worker gaze: remember the uncorrected estimate and apply the live correction for its monitor.
          latestRaw = candidate;
          latestRawAt = Date.now();
          const c = corrections.get(monitorKey(candidate.monitor));
          if (c) {
            const m = candidate.monitor;
            const x = Math.min(m.x + m.width - 1, Math.max(m.x, candidate.x + c.dx));
            const y = Math.min(m.y + m.height - 1, Math.max(m.y, candidate.y + c.dy));
            sample = { ...candidate, x: Math.round(x), y: Math.round(y), normalized: { x: (x - m.x) / m.width, y: (y - m.y) / m.height } };
          }
        }
        if (smartSnap.enabled && sample.source !== "page") sample = applySmartSnap(sample);
        if (sample.source !== "page" && !sample.snapped) {
          sample = visualDiffSnapper.snap(sample);
        }
        latest = sample;
        if (sample.source !== "page") pushGazeHistory(sample);
        options.onGaze?.(sample);
        feed?.send(sample);
        json(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/smart-snap" && req.method === "GET") {
        json(res, 200, { ...smartSnap, ...(snapper.status?.() ?? { available: true }), min: SMART_SNAP_MIN_RADIUS, max: SMART_SNAP_MAX_RADIUS,
          snapped: !!latest?.snapped, element: latest?.snappedElement ?? null });
        return;
      }
      if (url.pathname === "/api/smart-snap" && req.method === "POST") {
        const b: any = JSON.parse(await body(req));
        const okEnabled = b && (b.enabled === undefined || typeof b.enabled === "boolean");
        const okRadius = b && (b.radius === undefined || (typeof b.radius === "number" && Number.isFinite(b.radius)));
        if (!okEnabled || !okRadius || (b.enabled === undefined && b.radius === undefined)) {
          json(res, 400, { error: "Body must be { enabled?: boolean, radius?: number }" });
          return;
        }
        if (b.enabled !== undefined) smartSnap.enabled = b.enabled;
        if (b.radius !== undefined) smartSnap.radius = clampRadius(b.radius);
        if (!smartSnap.enabled) snapCache = undefined;
        try { saveSettings(); } catch (e: any) { json(res, 500, { error: `Could not save settings: ${e?.message ?? e}` }); return; }
        json(res, 200, { ...smartSnap, ...(snapper.status?.() ?? { available: true }) });
        return;
      }
      if (url.pathname === "/api/visual-diff-snap" && req.method === "GET") {
        json(res, 200, { ...visualDiffSnapper.status(), snapped: !!latest?.snapped, element: latest?.snappedElement ?? null });
        return;
      }
      if (url.pathname === "/api/visual-diff-snap" && req.method === "POST") {
        const b: any = JSON.parse(await body(req));
        const validKeys = ["enabled", "radius", "fps", "scale", "roiSize", "regionTtlMs"];
        if (!b || typeof b !== "object" || !validKeys.some((k) => b[k] !== undefined)) {
          json(res, 400, { error: "Body must include at least one of { enabled, radius, fps, scale, roiSize, regionTtlMs }" });
          return;
        }
        visualDiffSnapper.configure({
          enabled: typeof b.enabled === "boolean" ? b.enabled : undefined,
          radius: typeof b.radius === "number" ? b.radius : undefined,
          fps: typeof b.fps === "number" ? b.fps : undefined,
          scale: typeof b.scale === "number" ? b.scale : undefined,
          roiSize: typeof b.roiSize === "number" ? b.roiSize : undefined,
          regionTtlMs: typeof b.regionTtlMs === "number" ? b.regionTtlMs : undefined,
        });
        try { saveSettings(); } catch (e: any) { json(res, 500, { error: `Could not save settings: ${e?.message ?? e}` }); return; }
        json(res, 200, visualDiffSnapper.status());
        return;
      }
      if (url.pathname === "/api/correct" && req.method === "GET") {
        json(res, 200, { corrections: Object.fromEntries(corrections) });
        return;
      }
      if (url.pathname === "/api/correct" && req.method === "POST") {
        // Body: { x, y } = desktop point the user was certainly looking at just now (e.g. the target they confirmed
        // with a click/voice command). Nudges that monitor's live offset toward the residual (EMA). { reset: true } clears.
        const candidate: any = JSON.parse(await body(req));
        if (candidate?.reset) { corrections.clear(); json(res, 200, { ok: true, corrections: {} }); return; }
        if (!candidate || !Number.isFinite(candidate.x) || !Number.isFinite(candidate.y)) { json(res, 400, { error: "Expected { x, y } in desktop pixels" }); return; }
        const maxAge = Number.isFinite(candidate.maxAgeMs) ? Number(candidate.maxAgeMs) : 1500;
        if (!latestRaw || Date.now() - latestRawAt > maxAge) { json(res, 409, { error: "No recent desktop-tracker gaze to correct" }); return; }
        const key = monitorKey(latestRaw.monitor);
        const prev = corrections.get(key) || { dx: 0, dy: 0, n: 0, time: 0 };
        const rx = candidate.x - latestRaw.x, ry = candidate.y - latestRaw.y;
        // A residual this large means the user was not looking at the target; ignore it rather than poison the offset.
        const limit = Number.isFinite(candidate.maxResidual) ? Number(candidate.maxResidual) : 700;
        if (Math.hypot(rx - prev.dx, ry - prev.dy) > limit) { json(res, 200, { ok: true, ignored: true, residual: { x: rx, y: ry }, correction: prev }); return; }
        const alpha = prev.n < 3 ? 0.5 : 0.25;
        const cap = (v: number) => Math.max(-800, Math.min(800, v));
        const next = { dx: Math.round(cap(prev.dx + alpha * (rx - prev.dx))), dy: Math.round(cap(prev.dy + alpha * (ry - prev.dy))), n: prev.n + 1, time: Date.now() };
        corrections.set(key, next);
        appendLog({ type: "live-correction", time: Date.now(), epoch, monitor: key, target: { x: candidate.x, y: candidate.y }, raw: { x: latestRaw.x, y: latestRaw.y }, correction: next });
        json(res, 200, { ok: true, monitor: key, correction: next });
        return;
      }
      if (url.pathname === "/api/tracking/stop" && req.method === "POST") {
        stopWorker();
        latest = undefined;
        json(res, 200, { ok: true });
        return;
      }
      // ─── Gaze history endpoint ──────────────────────────────────────────────
      if (url.pathname === "/api/gaze/history" && req.method === "GET") {
        const sinceMs = Number(url.searchParams.get("sinceMs") ?? 0);
        const samples = Number.isFinite(sinceMs)
          ? gazeHistory.filter((s) => s.timestamp >= sinceMs)
          : gazeHistory.slice();
        json(res, 200, { samples });
        return;
      }
      // ─── Voice hub endpoints ────────────────────────────────────────────────
      if (url.pathname === "/api/voice/command" && req.method === "POST") {
        const candidate: any = JSON.parse(await body(req));
        if (!candidate || candidate.type !== "voice.command" || typeof candidate.id !== "string") {
          json(res, 400, { error: "Expected VoiceCommandEvent" });
          return;
        }
        // The voice-agent posts without awaiting a gaze lookup (to avoid adding
        // latency); the hub owns the gaze history so it attaches the sample
        // nearest speech onset here at ~0 cost.
        if (!candidate.gaze && Number.isFinite(candidate.spokenAt) && gazeHistory.length) {
          let best = gazeHistory[0];
          let bestDist = Math.abs(best.timestamp - candidate.spokenAt);
          for (const s of gazeHistory) {
            const d = Math.abs(s.timestamp - candidate.spokenAt);
            if (d < bestDist) { best = s; bestDist = d; }
          }
          if (bestDist <= 5_000) candidate.gaze = best;
        }
        if (candidate.timing && typeof candidate.timing === "object") candidate.timing.hubReceivedAt = Date.now();
        broadcastVoiceEvent(candidate);
        json(res, 200, { ok: true, clients: voiceSseClients.size });
        return;
      }
      if (url.pathname === "/api/voice/register" && req.method === "POST") {
        const candidate: any = JSON.parse(await body(req));
        if (!candidate || typeof candidate.owner !== "string" || !Array.isArray(candidate.phrases)) {
          json(res, 400, { error: "Expected { phrases, owner, ttlMs? }" });
          return;
        }
        const ttlMs = Number.isFinite(candidate.ttlMs) ? Number(candidate.ttlMs) : 10_000;
        commandRegistrations.set(candidate.owner, {
          phrases: candidate.phrases,
          owner: candidate.owner,
          ttlMs,
          expiresAt: Date.now() + ttlMs,
        });
        json(res, 200, { ok: true, owner: candidate.owner });
        return;
      }
      if (url.pathname === "/api/voice/unregister" && req.method === "POST") {
        const candidate: any = JSON.parse(await body(req));
        if (!candidate || typeof candidate.owner !== "string") {
          json(res, 400, { error: "Expected { owner }" });
          return;
        }
        commandRegistrations.delete(candidate.owner);
        json(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/voice/commands" && req.method === "GET") {
        json(res, 200, { specs: currentCommandSpecs() });
        return;
      }
      if (url.pathname === "/api/voice/events" && req.method === "GET") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
          "connection": "keep-alive",
          "cross-origin-opener-policy": "same-origin",
          "cross-origin-embedder-policy": "require-corp",
        });
        res.write(": connected\n\n");
        voiceSseClients.add(res);
        req.on("close", () => voiceSseClients.delete(res));
        req.on("error", () => voiceSseClients.delete(res));
        return; // do NOT call json(); connection stays open
      }
      if (url.pathname === "/api/health" && req.method === "GET") {
        const store = readStore();
        const calMonitors = store?.monitors ?? {};
        const displayMapping = matchDisplaysToCalibration(calMonitors, liveDisplays);
        const monitorStatus = Object.entries(calMonitors).map(([key, entry]) => {
          const live = displayMapping[key];
          return {
            key,
            label: entry.label,
            hasIdentity: !!entry.displayIdentity,
            connected: !!live,
            liveGeometry: live ? monitorKey(live) : undefined,
          };
        });
        json(res, 200, { ok: true, epoch, worker: !!worker && workerInfo?.code === undefined, workerExitCode: workerInfo?.code, workerLastError: workerInfo?.tail.slice(-3).join(" | "), workerStartedAt: workerInfo?.startedAt, connectedDisplays: liveDisplays, monitorStatus });
        return;
      }
      if (url.pathname === "/api/displays" && req.method === "GET") {
        const store = readStore();
        const displayMapping = matchDisplaysToCalibration(store?.monitors ?? {}, liveDisplays);
        json(res, 200, {
          connected: liveDisplays,
          mapping: Object.fromEntries(Object.entries(displayMapping).map(([k, v]) => [k, v ? monitorKey(v) : null])),
        });
        return;
      }
      if (url.pathname === "/api/calibration" && req.method === "GET") {
        const store = readStore();
        const legacy = !store && existsSync(calibrationPath);
        json(res, 200, { ...(store || { version: 4, monitors: {} }), epoch, ...(legacy ? { warning: "Saved calibration uses an older feature format (pre two-camera); please retrain each monitor." } : {}) });
        return;
      }
      if (url.pathname === "/api/calibration/profile" && req.method === "POST") {
        const candidate = JSON.parse(await body(req, 16384));
        const cameras: EyeCameraInfo[] = candidate?.cameras;
        if (!validCameras(cameras) || !cameras?.length || cameras.some(c => !c.label?.trim())) {
          json(res, 400, { error: "Expected named cameras" }); return;
        }
        if (candidate.epoch !== epoch) { json(res, 409, { error: "Calibration changed; reload the page" }); return; }
        // The native worker reads calibration.json. Park inactive profiles by ordered camera labels.
        const pathFor = (signature: string) => join(cacheDir, `profile-${createHash("sha256").update(signature).digest("hex")}.json`);
        const current = loadCalibrationStore(calibrationPath);
        const signature = cameraSignature(cameras);
        if (current && cameraSignature(current.cameras) === signature) {
          json(res, 200, { store: current, epoch }); return;
        }
        const source = pathFor(signature);
        const saved = loadCalibrationStore(source);
        if (existsSync(source) && (!saved || cameraSignature(saved.cameras) !== signature)) {
          json(res, 409, { error: "Invalid saved camera profile" }); return;
        }
        const store = saved ?? { version: 4, cameras, monitors: {} };
        stopWorker();
        mkdirSync(cacheDir, { recursive: true });
        const temp = calibrationPath + "." + randomUUID();
        writeFileSync(temp, JSON.stringify(store));
        if (existsSync(calibrationPath)) {
          const old = cameraSignature(current?.cameras);
          writeFileSync(old ? pathFor(old) : `${calibrationPath}.${randomUUID()}.bak`, readFileSync(calibrationPath));
        }
        renameSync(temp, calibrationPath);
        if (saved) unlinkSync(source);
        epoch = randomUUID();
        writeFileSync(epochPath, epoch);
        json(res, 200, { store, epoch }); return;
      }
      if (url.pathname === "/api/calibration" && req.method === "POST") {
        const candidate: unknown = JSON.parse(await body(req, 64_000_000));
        if (!validUpdate(candidate)) { json(res, 400, { error: "Invalid calibration: expected monitor geometry, per-camera 13-feature samples, and a v4 model" }); return; }
        if (candidate.epoch !== undefined && candidate.epoch !== epoch) { json(res, 409, { error: "Training was reset since this page loaded; reload the page", epoch }); return; }
        const clash = overlappingMonitor(readStore(), candidate);
        if (clash) { json(res, 422, { error: `Monitor ${monitorKey(candidate.monitor)} overlaps saved training for ${clash}; remove the stale entry first`, conflict: clash }); return; }
        mkdirSync(cacheDir, { recursive: true });
        // Inject displayIdentity from the currently-connected display matching this monitor's geometry.
        const key = monitorKey(candidate.monitor);
        const byGeomLive = new Map(liveDisplays.map((d) => [monitorKey(d), d]));
        const matchedDisplay = byGeomLive.get(key);
        const candidateWithId: EyeCalibrationUpdate = matchedDisplay
          ? { ...candidate, displayIdentity: [matchedDisplay.vendor, matchedDisplay.model, matchedDisplay.serial] as [number, number, number] }
          : candidate;
        const before = readStore();
        // A camera-setup change drops the other monitors' training from the working set: archive it first.
        if (before && candidate.cameras && before.cameras && cameraSignature(candidate.cameras) !== cameraSignature(before.cameras)) archiveStore(cacheDir, before, "camera-change");
        let store = mergeCalibration(before, candidateWithId);
        // Backfill identities for any other monitors that match the current live layout.
        if (liveDisplays.length > 0) store = backfillDisplayIdentities(store, liveDisplays);
        writeFileSync(calibrationPath, JSON.stringify(store));
        // Permanent archive: mirrors every saved dot (idempotent per dot group) so resets/forgets never lose data.
        try {
          archiveSamples(cacheDir, { monitorKey: key, monitor: candidate.monitor, label: candidate.label, displayIdentity: candidateWithId.displayIdentity, cameras: store.cameras, samples: candidate.samples, session: candidate.session && typeof candidate.session === "object" ? candidate.session : undefined });
        } catch (error) { eyeLog("eye").info(`training archive write failed: ${error instanceof Error ? error.message : String(error)}`); }
        if (!candidate.start) { json(res, 200, { ok: true, persisted: calibrationPath, store, epoch }); return; }
        try { await startWorkerChecked(); json(res, 200, { ok: true, persisted: calibrationPath, worker: "started", store, epoch }); }
        catch (error) { json(res, 503, { error: error instanceof Error ? error.message : String(error), persisted: calibrationPath }); }
        return;
      }
      if (url.pathname === "/api/model" && req.method === "POST") {
        // Save a refit model (e.g. on "Done") without touching the training samples.
        const candidate: any = JSON.parse(await body(req, 8_000_000));
        if (!candidate || !validModel(candidate.model)) { json(res, 400, { error: "Invalid v4 model" }); return; }
        if (candidate.epoch !== undefined && candidate.epoch !== epoch) { json(res, 409, { error: "Training was reset since this page loaded; reload the page", epoch }); return; }
        const store = readStore();
        if (!store) { json(res, 409, { error: "No saved training to attach the model to" }); return; }
        writeFileSync(calibrationPath, JSON.stringify({ ...store, model: candidate.model }));
        json(res, 200, { ok: true });
        return;
      }
      if (url.pathname === "/api/archive" && req.method === "GET") {
        const metas = listArchive(cacheDir);
        json(res, 200, { dir: archiveDirPath, sessions: metas, summary: summarizeArchive(metas) });
        return;
      }
      if (url.pathname === "/api/archive/session" && req.method === "GET") {
        const session = readArchiveSession(cacheDir, url.searchParams.get("id") || "");
        if (!session) { json(res, 404, { error: "No such archived session" }); return; }
        json(res, 200, session);
        return;
      }
      if (url.pathname === "/api/archive/remove" && req.method === "POST") {
        const candidate: any = JSON.parse(await body(req));
        if (!candidate || typeof candidate.id !== "string") { json(res, 400, { error: "Expected { id }" }); return; }
        const ok = removeArchiveSession(cacheDir, candidate.id);
        appendLog({ type: "archive-remove", time: Date.now(), epoch, id: candidate.id, ok });
        json(res, ok ? 200 : 404, ok ? { ok: true } : { error: "No such archived session" });
        return;
      }
      if (url.pathname === "/api/archive/restore" && req.method === "POST") {
        // Merge archived samples (same monitor + same camera setup, not already in the working set) back into
        // calibration.json. The page then refits and saves the model via /api/model.
        const candidate: any = JSON.parse(await body(req));
        if (!candidate || typeof candidate.key !== "string") { json(res, 400, { error: "Expected { key, ids? }" }); return; }
        if (candidate.epoch !== undefined && candidate.epoch !== epoch) { json(res, 409, { error: "Training was reset since this page loaded; reload the page", epoch }); return; }
        const store = readStore();
        const entry = store?.monitors[candidate.key];
        const ids = Array.isArray(candidate.ids) ? candidate.ids.filter((x: unknown) => typeof x === "string") : undefined;
        const meta0 = listArchive(cacheDir).find((m) => m.monitorKey === candidate.key);
        const monitor = entry?.monitor ?? meta0?.monitor;
        const cameras = store?.cameras ?? (Array.isArray(candidate.cameras) ? candidate.cameras : undefined);
        if (!monitor) { json(res, 404, { error: `No archived training for ${candidate.key}` }); return; }
        const have = new Set((entry?.samples || []).map((x) => x.g || ""));
        const found = restorableSamples(cacheDir, candidate.key, cameras, have, ids);
        if (!found.samples.length) { json(res, 200, { ok: true, restored: 0, sessions: [], store }); return; }
        const next: EyeCalibrationStore = {
          version: 4, cameras: cameras ?? store?.cameras,
          monitors: { ...(store?.monitors || {}), [candidate.key]: { monitor, label: entry?.label ?? meta0?.label, displayIdentity: entry?.displayIdentity ?? meta0?.displayIdentity, samples: [...(entry?.samples || []), ...found.samples] } },
          model: store?.model,
        };
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(calibrationPath, JSON.stringify(next));
        appendLog({ type: "archive-restore", time: Date.now(), epoch, monitor: candidate.key, sessions: found.sessions, rows: found.samples.length });
        json(res, 200, { ok: true, restored: found.samples.length, sessions: found.sessions, store: next });
        return;
      }
      if (url.pathname === "/api/log" && req.method === "POST") {
        // Per-dot / per-test / per-session events with camera and eye quality stats, for offline review.
        const candidate: any = JSON.parse(await body(req, 4_000_000));
        if (!candidate || !Array.isArray(candidate.events)) { json(res, 400, { error: "Expected { events: [...] }" }); return; }
        for (const event of candidate.events) if (event && typeof event === "object") appendLog({ epoch, ...event });
        json(res, 200, { ok: true, persisted: sessionsPath });
        return;
      }
      if (url.pathname === "/api/accuracy" && req.method === "GET") {
        const lines = existsSync(accuracyPath) ? readFileSync(accuracyPath, "utf8").split("\n").filter(Boolean) : [];
        json(res, 200, lines.slice(-50).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } }));
        return;
      }
      if (url.pathname === "/api/accuracy" && req.method === "POST") {
        // No-learning accuracy test results, appended so baselines can be compared across sessions.
        const entry: any = JSON.parse(await body(req, 400_000));
        if (!entry || typeof entry !== "object" || !entry.summary || typeof entry.summary !== "object") { json(res, 400, { error: "Invalid accuracy result" }); return; }
        mkdirSync(cacheDir, { recursive: true });
        appendFileSync(accuracyPath, JSON.stringify({ epoch, ...entry }) + "\n");
        json(res, 200, { ok: true, persisted: accuracyPath });
        return;
      }
      if (url.pathname === "/api/calibration/reset" && req.method === "POST") {
        stopWorker();
        latest = undefined;
        // Archive instead of deleting so old sessions can still be analysed.
        let archived: string | undefined;
        archiveStore(cacheDir, readStore(), "reset");
        if (existsSync(calibrationPath)) {
          const dir = join(cacheDir, "archive");
          mkdirSync(dir, { recursive: true });
          archived = join(dir, `calibration-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
          renameSync(calibrationPath, archived);
        }
        epoch = Date.now().toString(36);
        mkdirSync(cacheDir, { recursive: true });
        writeFileSync(epochPath, epoch);
        appendLog({ type: "reset", time: Date.now(), epoch, archived });
        eyeLog("eye").info(`training reset${archived ? `; previous data archived to ${archived}` : ""}`);
        json(res, 200, { ok: true, epoch, archived });
        return;
      }
      if (url.pathname === "/api/calibration/forget" && req.method === "POST") {
        // Remove one monitor's training (e.g. stale geometry). The whole file is archived first; the model is dropped
        // because it may route to that monitor – the page refits and posts a new one via /api/model.
        const candidate: any = JSON.parse(await body(req));
        if (!candidate || typeof candidate.key !== "string") { json(res, 400, { error: "Expected { key }" }); return; }
        if (candidate.epoch !== undefined && candidate.epoch !== epoch) { json(res, 409, { error: "Training was reset since this page loaded; reload the page", epoch }); return; }
        const store = readStore();
        if (!store || !store.monitors[candidate.key]) { json(res, 404, { error: `No saved training for ${candidate.key}` }); return; }
        archiveStore(cacheDir, store, "forget");
        const dir = join(cacheDir, "archive");
        mkdirSync(dir, { recursive: true });
        const archived = join(dir, `calibration-${new Date().toISOString().replace(/[:.]/g, "-")}-before-forget.json`);
        writeFileSync(archived, readFileSync(calibrationPath));
        const { [candidate.key]: _removed, ...monitors } = store.monitors;
        const next: EyeCalibrationStore = { version: 4, cameras: store.cameras, monitors };
        writeFileSync(calibrationPath, JSON.stringify(next));
        appendLog({ type: "forget-monitor", time: Date.now(), epoch, monitor: candidate.key, archived });
        json(res, 200, { ok: true, archived, store: next });
        return;
      }
      if (url.pathname === "/api/tracking/start" && req.method === "POST") {
        try { const cameras = await startWorkerChecked(); json(res, 200, { ok: true, worker: options.worker === false ? "disabled" : "started", cameras }); }
        catch (error) { json(res, 503, { error: error instanceof Error ? error.message : String(error) }); }
        return;
      }
      let file: string | undefined;
      if (url.pathname === "/model/face_landmarker.task") file = modelPath;
      else if (studioModels.has(url.pathname)) {
        const name = url.pathname.slice("/model/".length);
        const target = join(cacheDir, name);
        if (!existsSync(target)) {
          if (!downloads.has(name)) {
            const temp = target + "." + randomUUID();
            const source = `https://storage.googleapis.com/mediapipe-models/${studioModels.get(url.pathname)}/float16/1/${name}`;
            downloads.set(name, download(source, temp).then(() => renameSync(temp, target))
              .finally(() => { downloads.delete(name); if (existsSync(temp)) unlinkSync(temp); }));
          }
          await downloads.get(name);
        }
        file = target;
      }
      else if (url.pathname === "/vendor/vision_bundle.mjs") file = join(vendor, "vision_bundle.mjs");
      else if (url.pathname.startsWith("/vendor/wasm/")) {
        const name = url.pathname.slice("/vendor/wasm/".length);
        if (/^[a-zA-Z0-9_.-]+$/.test(name)) file = join(vendor, "wasm", name);
      }
      if (!file || !existsSync(file)) {
        res.writeHead(404).end("Not found");
        return;
      }
      res.writeHead(200, { "content-type": contentType(file), "cache-control": "public, max-age=3600", "cross-origin-resource-policy": "same-origin" });
      res.end(readFileSync(file));
    } catch (error) {
      json(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const address = server.address();
  actualPort = typeof address === "object" && address ? address.port : port;
  let restored = false;
  if (!useEyes) {
    // Headless: no calibration, no page; just start the worker for hands/lips.
    if (options.worker !== false) {
      try { startWorker(); } catch (error) { eyeLog("eye").info(`headless tracker could not start: ${error instanceof Error ? error.message : String(error)}`); }
    }
    restored = true;
  } else if (existsSync(calibrationPath)) {
    try {
      if (readStore()?.model) { startWorker(); restored = true; }
      else eyeLog("eye").info("saved calibration is missing or from an older format; open the page to train");
    } catch (error) {
      eyeLog("eye").info(`saved calibration could not start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const url = `http://${host}:${actualPort}/`;
  if (options.open !== false && !restored) {
    const command = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
    const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
    spawn(command, args, { detached: true, stdio: "ignore" }).unref();
  }
  return {
    url,
    authToken,
    getLatest: () => latest,
    getLips: (withinMs?: number): LipsStatus => lipsTracker.status(withinMs),
    getConnectedDisplays: () => liveDisplays,
    recordOverlayRect: (rect: { x: number; y: number; width: number; height: number }) => visualDiffSnapper.recordExclusionRect(rect),
    close: () => new Promise<void>((resolve, reject) => {
      feed?.close();
      gestures?.close();
      stopWorker();
      try { snapper.close(); } catch { /* helper already gone */ }
      try { visualDiffSnapper.stop(); } catch { /* ignore */ }
      if (displayWatcherTimer) clearInterval(displayWatcherTimer);
      if (writtenTokenPath) removeHubTokenIfMatches(authToken, writtenTokenPath);
      server.close((error) => error ? reject(error) : resolve());
    }),
  };
}

export interface EyeTrackingCommandOptions {
  port?: string;
  host?: string;
  open?: boolean;
  model?: string;
  json?: boolean;
  python?: string;
  cameraIndex?: string;
  /** commander --no-eyes / --no-hands / --no-lips give false; undefined keeps the default (on). Env KNOWHOW_EYE_EYES=0 also disables eyes. */
  eyes?: boolean;
  hands?: boolean;
  lips?: boolean;
  lipThreshold?: string;
  nativeOverlay?: boolean;
  marker?: boolean;
  markerRenderer?: string;
}

export async function runEyeTracking(options: EyeTrackingCommandOptions): Promise<void> {
  const port = options.port === undefined ? 7465 : Number(options.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("--port must be an integer from 0 to 65535");
  // Undefined means "use the camera saved with the calibration".
  const cameraIndex = options.cameraIndex === undefined ? undefined : Number(options.cameraIndex);
  if (cameraIndex !== undefined && (!Number.isInteger(cameraIndex) || cameraIndex < 0)) throw new Error("--camera-index must be a non-negative integer");
  let overlay: { showOverlay(items: unknown[]): Promise<void>; clearOverlay(): Promise<void> } | undefined;
  const markerId = `gaze-marker-${process.pid}`;
  let web: ReturnType<typeof htmlGazeService> | undefined;
  const showMarker = options.nativeOverlay !== false && options.marker !== false && options.eyes !== false && process.env.KNOWHOW_EYE_EYES !== "0";
  if (options.markerRenderer && !["web", "native"].includes(options.markerRenderer)) {
    throw new Error("--marker-renderer must be web or native");
  }
  function useNative() {
    try {
      // Optional at runtime so gaze capture still works without computer-use.
      const service = createStandaloneComputerService();
      if (!service) throw new Error("native computer core is unavailable");
      overlay = service;
    } catch (error) {
      eyeLog("eye").info(`native gaze overlay unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  let overlayFailed = false;
  // Native panel updates are synchronous. Drop excess samples and stop drawing
  // if the compositor stalls; tracking and the independent HTML feed stay live.
  let slowDraws = 0;
  let overlayNextAt = 0;
  let overlayLast: { x: number; y: number } | undefined;
  let overlayInFlight = false;
  let recordOverlayRect: ((rect: { x: number; y: number; width: number; height: number }) => void) | undefined;
  const renderGaze = (sample: GazeSample) => {
    if (options.json) process.stdout.write(`${JSON.stringify(sample)}\n`);
    if (web && sample.source !== "page") {
      // Include the short interpolation path as well as the border.
      recordOverlayRect?.({ x: sample.x - 56, y: sample.y - 56, width: 112, height: 112 });
    }
    if (!overlay || overlayFailed || overlayInFlight || sample.source === "page") return;
    const now = Date.now();
    if (now < overlayNextAt) return;
    if (overlayLast && Math.hypot(sample.x - overlayLast.x, sample.y - overlayLast.y) < 8) return;
    overlayLast = { x: sample.x, y: sample.y };
    overlayInFlight = true;
    const rect = { x: Math.round(sample.x) - 46, y: Math.round(sample.y) - 36, width: 92, height: 72 };
    recordOverlayRect?.(rect);
    const started = Date.now();
    overlay.showOverlay([{ kind: "rect", ...rect, color: "#42ff79", lineWidth: 4 }])
      .then(() => {
        const took = Date.now() - started;
        slowDraws = took >= 150 ? slowDraws + 1 : 0;
        if (took >= 1000 || slowDraws >= 3) {
          overlayFailed = true;
          eyeLog("eye").info(`native gaze overlay disabled after slow draw (${took} ms)`);
          return overlay?.clearOverlay();
        }
        overlayNextAt = Date.now() + Math.max(67, took * 3);
      })
      .catch((error) => { overlayFailed = true; eyeLog("eye").info(`native gaze overlay failed: ${error instanceof Error ? error.message : String(error)}`); })
      .finally(() => { overlayInFlight = false; });
  };
  const eyes = options.eyes !== false && process.env.KNOWHOW_EYE_EYES !== "0";
  const hands = options.hands !== false && process.env.KNOWHOW_EYE_HANDS !== "0";
  const lips = options.lips !== false && process.env.KNOWHOW_EYE_LIPS !== "0";
  if (!eyes && !hands && !lips) throw new Error("--no-eyes --no-hands --no-lips leaves nothing to track");
  const lipThreshold = options.lipThreshold === undefined ? undefined : Number(options.lipThreshold);
  if (lipThreshold !== undefined && !(lipThreshold > 0 && lipThreshold <= 1)) {
    throw new Error("--lip-threshold must be greater than 0 and at most 1");
  }
  const tracker = await startEyeTrackingServer({
    port,
    host: options.host,
    eyes,
    hands,
    lips,
    lipThreshold,
    open: options.open !== false && eyes,
    modelPath: options.model,
    python: options.python,
    cameraIndex,
    onGaze: renderGaze,
  });
  recordOverlayRect = tracker.recordOverlayRect;
  eyeLog("eye").info(`gesture server: ${[eyes && tracker.url, hands && tracker.url + "hands", lips && tracker.url + "mouth"].filter(Boolean).join("  ")}`);
  eyeLog("eye").info("press Ctrl-C to stop");
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (showMarker) {
      if (options.markerRenderer === "native" || process.platform !== "darwin" || process.env.KNOWHOW_OVERLAY_GAZE === "0") {
        useNative();
      } else {
        try {
          web = htmlGazeService();
          await web.evalJs(markerScript(markerId));
        } catch (error) {
          eyeLog("eye").info(`web marker unavailable; trying native: ${String(error)}`);
          await web?.unmountLayer(markerId).catch(() => {});
          web = undefined;
          useNative();
        }
      }
    }
    if (!controller.signal.aborted) await new Promise<void>((resolve) => controller.signal.addEventListener("abort", () => resolve(), { once: true }));
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
    await tracker.close();
    await web?.unmountLayer(markerId).catch(() => {});
    await overlay?.clearOverlay().catch(() => {});
  }
}


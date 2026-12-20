import { LipActivityGate } from "./audio/lipGate";
import { hubAuthHeaders } from "./hubAuth";
import { resolveGazeHubUrl } from "./gaze";
import type { LipsStatus } from "./lips";

/** Query only on a completed utterance. Two distinct motion samples are needed. */
export function createHubLipGate(url = resolveGazeHubUrl(), request = fetch): LipActivityGate {
  const endpoint = new URL("/api/lips", url);
  if (!["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
    throw new Error("--require-lips needs a local gesture server");
  }
  return new LipActivityGate({
    async getActivity(_from, _to, signal) {
      const response = await request(endpoint, { headers: hubAuthHeaders(), signal, redirect: "error" });
      if (!response.ok) throw new Error(`Mouth feed HTTP ${response.status}`);
      const data: LipsStatus = await response.json();
      if (data.enabled !== true || data.running !== true || data.present !== true ||
          typeof data.lastFrameAt !== "number" || data.lastFrameAt > Date.now() || !Array.isArray(data.activityTimes)) {
        return { spans: [] };
      }
      const lastObservedAtMs = data.lastFrameAt;
      return {
        lastObservedAtMs,
        spans: data.activityTimes.filter(t => Number.isFinite(t) && t <= lastObservedAtMs)
          .map(t => ({ startMs: t - 50, endMs: t + 50 })),
      };
    },
  }, { toleranceMs: 180, timeoutMs: 250, maxFeedStalenessMs: 750 });
}

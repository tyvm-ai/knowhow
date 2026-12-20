import { isDeepStrictEqual } from 'node:util';
import { AutomationPolicy, findAutomationPolicy } from './automationPolicy';

/**
 * @deprecated Compatibility re-export only; import from './play2048Policy'. Importing it also
 * registers the play2048 policy so default parsing/launch checks keep their behavior.
 */
export { gameUrl } from './play2048Policy';

export const handoffInstructions = `Return only compact JSON in finalAnswer. Aim for <800 characters, one short clause per string. Include every field including the three boolean flags. No history, logs or repeated parameters:
{"state":"READY","target":"USE WHEN: app/title, geometry and stop conditions","targetUrl":"exact saved targetUrl or empty string","launch":{"name":"automation name","params":{}},"checks":"NOW: actual evidence or requested work result","missing":"","recovery":"next operator action or empty string","reviewed":true,"focusGated":true,"tested":true}
For READY, missing MUST be exactly "". Put limitations (e.g. no guaranteed win or unavailable capture telemetry) in checks, routine operator rechecks in recovery. If any required verification is incomplete, use BLOCKED, FAILED, NEEDS_CALIBRATION or TARGET_MISMATCH and describe the blocker in missing.
Use launch:null unless ready. Set flags only for completed source review, confirmed focus gate and successful read-only test on the intended target respectively. READY requires all three and no missing checks. Report TARGET_MISMATCH before testing on a different site. Use NEEDS_CALIBRATION for unverifiable bounds. For non-launch requests report results in checks with state BLOCKED for launch. Never imply user permission.`;

export interface AutomationHandoff {
  state: 'READY' | 'TARGET_MISMATCH' | 'NEEDS_CALIBRATION' | 'BLOCKED' | 'FAILED';
  target: string;
  targetUrl: string;
  launch: { name: string; params: Record<string, unknown> } | null;
  checks: string;
  missing: string;
  recovery: string;
}

/**
 * Generic safety validation. Adapter-specific READY rules come from registered
 * AutomationPolicy objects (or the explicit `policies` override, e.g. in tests).
 */
export function parseHandoff(answer: string, policies?: readonly AutomationPolicy[]): AutomationHandoff {
  let problem = 'malformed JSON';
  try {
    if (answer.length > 3500) { problem = 'exceeds 3500 characters'; throw Error(); }
    const data = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, ''));
    problem = 'missing or invalid state, target, targetUrl, checks, missing or recovery';
    const { state, target, targetUrl, launch, checks, missing, recovery } = data;
    if (!['READY', 'TARGET_MISMATCH', 'NEEDS_CALIBRATION', 'BLOCKED', 'FAILED'].includes(state) ||
        ![target, targetUrl, checks, missing, recovery].every(v => typeof v === 'string') || !checks.trim()) throw Error();
    if (state === 'READY') {
      problem = 'missing target or outstanding checks';
      if (!target.trim() || missing.trim()) throw Error();
      const invalid = ['reviewed', 'focusGated', 'tested'].filter(key => data[key] !== true);
      if (invalid.length) { problem = `unconfirmed: ${invalid.join(', ')}`; throw Error(); }
      problem = 'invalid launch.name or launch.params';
      if (typeof launch?.name !== 'string' || !launch.name.trim() || !launch.params || typeof launch.params !== 'object' || Array.isArray(launch.params)) throw Error();
      problem = 'invalid targetUrl';
      if (targetUrl && !/^https?:$/.test(new URL(targetUrl).protocol)) throw Error();
      const policyProblem = findAutomationPolicy(launch.name, policies)?.validateLaunch?.(launch, targetUrl);
      if (policyProblem) { problem = policyProblem; throw Error(); }
    }
    return { state, target, targetUrl, checks, missing, recovery, launch: state === 'READY' ? launch : null };
  } catch {
    return { state: 'FAILED', target: '', targetUrl: '', launch: null, checks: String(answer).slice(0, 1500),
      missing: `Valid engineering handoff (${problem})`, recovery: 'Ask voiceEngineer for corrected results only.' };
  }
}

/** A review is not permission. The operator must still verify consent and visible state. */
export async function checkLaunch(report: AutomationHandoff | undefined, name: string, params: Record<string, unknown> = {}, activeTab: () => Promise<string>,
  policies?: readonly AutomationPolicy[]) {
  if (report?.state !== 'READY' || report.launch?.name !== name) throw Error('No READY handoff for this automation. Check voiceStatus.');
  const expected = { ...report.launch.params }, actual = { ...params };
  for (const key of findAutomationPolicy(name, policies)?.ignoredParams ?? []) {
    delete expected[key];
    delete actual[key];
  }
  if (!isDeepStrictEqual(expected, actual)) throw Error('Use the reviewed launch params or request verification of changes.');
  if (report.targetUrl) {
    const tab = JSON.parse(await activeTab());
    if (new URL(tab.url).href !== new URL(report.targetUrl).href) throw Error(`TARGET_MISMATCH: expected ${report.targetUrl}. Verify tab and geometry before retrying.`);
  }
}

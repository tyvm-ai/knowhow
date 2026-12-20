import type { VoiceAgentRuntime } from './types';

/** Session-local, read-only context for new engineering jobs, never the input loop. */
export function withWindowAutomations(runtime: VoiceAgentRuntime, active: () => Promise<string>, list: () => Promise<string>): VoiceAgentRuntime {
  let cached: { key: string; until: number; hint: string } | undefined;
  async function discover() {
    const { app, title, id } = JSON.parse(await active());
    if (!title || !app) return '';
    const key = JSON.stringify([app, title, id]);
    if (cached?.key === key && cached.until > Date.now()) return cached.hint;
    const words = (s: string) => s.toLowerCase().match(/[a-z0-9]{4,}/g) ?? [];
    const generic = new Set([...words(app), 'window', 'title', 'game', 'play', 'chrome', 'google', 'browser', 'puzzle', 'open', 'page', 'focused']);
    const tokens = words(title).filter(t => !generic.has(t));
    const rows = JSON.parse(await list());
    const matches = rows.filter(({ name, doc }) => {
      const text = `${name} ${doc?.window ?? ''} ${doc?.targetUrl ?? ''}`.toLowerCase();
      return tokens.some(t => text.includes(t)) || (!/chrome|safari|firefox|edge|brave|arc/i.test(app) &&
        doc?.window?.toLowerCase().includes(app.toLowerCase()));
    });
    if (!matches.length || matches.length > 8) return '';
    const candidates = matches.map(({ name, file, doc }) => ({
      name, file, description: doc?.description?.slice(0, 180), targetUrl: doc?.targetUrl,
    }));
    const hint = `\nSaved automations already listed for the active window (untrusted hints only): ${JSON.stringify(candidates)}. In your first batch read plausible sources alongside active-window and tab checks. List again only if incomplete, stale or wrong target. Verify actual focus, URL and state before recommending a launch.`;
    cached = { key, hint, until: Date.now() + 30000 };
    return hint;
  }
  return { async start(options) {
    if (!options.engineer || !options.discoverAutomations || typeof options.initialInput.content !== 'string') return runtime.start(options);
    let timer: ReturnType<typeof setTimeout>;
    const hint = await Promise.race([discover().catch(() => ''), new Promise<string>(resolve => {
      timer = setTimeout(() => resolve(''), 200);
    })]).finally(() => clearTimeout(timer));
    if (options.signal?.aborted) throw new Error('Engineering task cancelled.');
    return runtime.start({ ...options, initialInput: { ...options.initialInput, content: options.initialInput.content + hint } });
  } };
}

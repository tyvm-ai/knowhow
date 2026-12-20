import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import type { AutomationHandoff } from './automationHandoff';

// No launch parameters, observations or user permissions are persisted.
export function sourceReview(name: string, file: string, dir = resolve(homedir(), '.knowhow/voice-reviews'),
  root = resolve('.knowhow/automations')) {
  try {
    if (!/^[\w.-]+$/.test(name) || resolve(file) !== resolve(root, `${name}.ts`)) return;
    // Optional peer: use the runner's own import traversal, including nested helpers.
    const runner = require('@tyvm/knowhow-module-computer-use/ts_build/automation');
    const load = runner.makeImportLoader(root);
    let doc: Record<string, string> | undefined;
    const fingerprint = () => {
      const hash = createHash('sha256').update(JSON.stringify(['v1', root, name]));
      const read = (key: string) => {
        const text = load(key);
        if (typeof text !== 'string') throw Error('Missing automation source');
        hash.update(JSON.stringify([key, text]));
        return text;
      };
      const main = read(name);
      doc = runner.parseAutomationDoc(main);
      runner.resolveAutomationImports(main, name, new Set(), read);
      return hash.digest('hex');
    };
    const digest = fingerprint();
    const path = resolve(dir, digest);
    let known = false;
    try { known = readFileSync(path, 'utf8') === 'reviewed'; } catch { /* cold */ }
    return {
      known,
      doc,
      assertCurrent() {
        if (fingerprint() !== digest) throw Error('Automation changed. Request a fresh engineer review.');
      },
      record(success: boolean) {
        try {
          if (!success) return unlinkSync(path);
          this.assertCurrent();
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          writeFileSync(path, 'reviewed', { flag: 'wx', mode: 0o600 });
        } catch { /* Optional cache; never retry a desktop action on storage failure. */ }
      },
    };
  } catch { return undefined; }
}

export type SourceReview = NonNullable<ReturnType<typeof sourceReview>>;
export const launchReviews = new WeakMap<AutomationHandoff, SourceReview>();

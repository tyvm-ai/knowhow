import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

export interface ConversationEntry {
  role: 'user' | 'assistant';
  text: string;
}

/** Only dialogue, never raw microphone events, tool state, or launch authority. */
export class VoiceHistory {
  readonly entries: ConversationEntry[] = [];
  private file?: string;

  constructor(file?: string, private log?: (message: string) => void) {
    if (!file) return;
    this.file = file;
    try {
      const saved = JSON.parse(readFileSync(file, 'utf8'));
      if (!Array.isArray(saved)) throw new Error('Invalid history');
      for (const entry of saved.slice(-12)) {
        if ((entry?.role === 'user' || entry?.role === 'assistant') && typeof entry.text === 'string') {
          this.append(entry);
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.disable();
    }
  }

  private disable() {
    this.file = undefined;
    this.log?.('[voice] Cannot read or write voice history; using memory only.');
  }

  private append({ role, text }: ConversationEntry) {
    this.entries.push({ role, text: text.slice(0, 4000) });
    while (this.entries.length > 12 || this.entries.reduce((n, item) => n + item.text.length, 0) > 12000) {
      this.entries.shift();
    }
  }

  remember(entry: ConversationEntry) {
    this.append(entry);
    if (!this.file) return;
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
      writeFileSync(temp, JSON.stringify(this.entries), { mode: 0o600, flag: 'wx' });
      renameSync(temp, this.file);
    } catch {
      try { unlinkSync(temp); } catch { /* no temporary file */ }
      this.disable();
    }
  }
}

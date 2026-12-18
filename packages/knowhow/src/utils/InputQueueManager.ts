import readline from "node:readline";
import { logger } from "../logger";

// Callback type for notifying when a new history entry is added
type OnNewHistoryEntry = (entry: string) => void;

type AskOptions = {
  question: string;
  options?: string[];
  history?: string[];
  footer?: string | (() => string);
  resolve: (value: string) => void;
};

export class InputQueueManager {
  private stack: AskOptions[] = [];
  private static instance: InputQueueManager | null = null;
  private static rl: readline.Interface | null = null;
  private static keypressListenerSetup = false;
  /**
   * Optional Ctrl+C interceptor. Return true to consume the keypress (the CLI
   * stays alive); e.g. the remote-worker attach mode uses it to detach.
   */
  public static ctrlCInterceptor: (() => boolean) | undefined;

  // Tab completion state
  private lastKeypressWasTab = false;
  private outputDepth = 0;
  private panelVisible = false;

  // We keep one "live" buffer shared across stacked questions
  // (so typing is preserved when questions change)
  private currentLine = "";

  // Paste detection - buffer lines during paste operations
  private pasteBuffer: string[] = [];
  private pasteTimeout: NodeJS.Timeout | null = null;
  private readonly PASTE_DELAY_MS = 10; // Time to wait for more paste lines

  // History navigation state - uses only the history passed to ask()
  private historyIndex = -1;
  private savedLineBeforeHistory = "";
  // Per-entry edits made while browsing history (keyed by historyIndex),
  // so modifying a recalled entry never destroys the draft or other entries.
  private historyEdits = new Map<number, string>();

  // Callback to notify caller when a new entry should be added to history
  // This allows CliChatService to update inputHistory immediately
  private onNewEntry?: OnNewHistoryEntry;

  constructor() {
    // Store the current instance as the singleton
    InputQueueManager.instance = this;
    logger.setOutputHooks(
      () => this.beforeOutput(),
      (state) => this.afterOutput(state === true)
    );
  }

  /**
   * Set a callback to be notified when user enters a new history entry.
   * This allows the caller to update their history source immediately.
   */
  setOnNewEntry(callback: OnNewHistoryEntry | undefined): void {
    this.onNewEntry = callback;
  }

  private ensureRl(): readline.Interface {
    if (InputQueueManager.rl) return InputQueueManager.rl;

    InputQueueManager.rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
      // Disable readline's internal history - we manage history ourselves
      historySize: 0,

      /**
       * Disable readline's built-in completion display - we handle Tab ourselves
       * in the keypress listener to avoid readline's kRefreshLine overwriting
       * small completion lists (lists that fit in 1-2 lines get erased).
       */
      completer: (line: string) => [[], line],
    });

    // When user presses Enter, buffer the line for paste detection
    InputQueueManager.rl.on("line", (line) => {
      // Enter advances one row beyond readline's reported cursor position.
      // Remove the whole submitted panel so its separator is not left behind.
      if (this.peek()?.footer && process.stdout.isTTY) {
        this.clearPanel(true);
      }
      const current = this.peek();
      if (!current) return;

      // Detect paste operation: if we receive a line while already processing lines,
      // it's likely part of a paste. Buffer it and wait for more.
      if (this.pasteTimeout) {
        // Already in paste mode, add to buffer
        this.pasteBuffer.push(line);
        clearTimeout(this.pasteTimeout);
        this.pasteTimeout = setTimeout(
          () => this.flushPasteBuffer(),
          this.PASTE_DELAY_MS
        );
        return;
      }

      // Start paste detection mode - buffer this line and wait to see if more come
      this.pasteBuffer.push(line);
      this.pasteTimeout = setTimeout(
        () => this.flushPasteBuffer(),
        this.PASTE_DELAY_MS
      );
    });

    InputQueueManager.rl.on("close", () => {
      // Flush any remaining paste buffer on close
      if (this.pasteTimeout) {
        clearTimeout(this.pasteTimeout);
        this.flushPasteBuffer();
        this.historyIndex = -1;
        this.historyEdits.clear();
      }
    });

    // Handle Ctrl+C (readline SIGINT)
    InputQueueManager.rl.on("SIGINT", () => {
      // A registered interceptor (e.g. remote-worker attach → detach) may consume Ctrl+C
      if (InputQueueManager.ctrlCInterceptor?.()) return;
      // If there's an active question, cancel it (like Esc)
      if (this.stack.length > 0) {
        const cancelled = this.stack.pop();
        cancelled?.resolve("");
        this.currentLine = "";
        this.historyIndex = -1;
        this.historyEdits.clear();
        this.savedLineBeforeHistory = "";
        this.renderTopOrClose();
        return;
      }
      // Otherwise exit
      this.close();
      process.exit(0);
    });

    // Capture keypresses for ESC + history nav while still using readline.
    // Tab is handled by rl completer.
    // Only set up keypress listener once to avoid multiple handlers
    if (!InputQueueManager.keypressListenerSetup) {
      InputQueueManager.keypressListenerSetup = true;
      readline.emitKeypressEvents(process.stdin);
      if (process.stdin.isTTY) process.stdin.setRawMode(true);

      process.stdin.on("keypress", (_str, key) => {
        // Handle Ctrl+C in raw mode (some terminals deliver this here instead of SIGINT)
        const instance = InputQueueManager.instance;
        if (!instance) return;

        if (key?.ctrl && key?.name === "c") {
          if (InputQueueManager.ctrlCInterceptor?.()) return;
          if (instance.stack.length > 0) {
            const cancelled = instance.stack.pop();
            cancelled?.resolve("");
            instance.currentLine = "";
          }
          instance.close();
          process.exit(0);
        }

        // If RL is closed or nothing to ask, ignore
        if (!InputQueueManager.rl || instance.stack.length === 0) return;

        // Keep our buffer in sync with readline's live line
        instance.syncFromReadline();

        // NOTE: typing while viewing a history entry does NOT exit history mode.
        // Like bash/zsh, edits are kept per-entry (historyEdits) and the original
        // draft (savedLineBeforeHistory) can always be restored by pressing Down
        // back past the newest entry. State is reset on submit / cancel / new ask().

        // Handle Tab completion ourselves to avoid readline's kRefreshLine
        // overwriting small completion lists (1-2 line lists get erased by readline).
        if (key?.name === "tab") {
          instance.handleTabCompletion();
          return;
        }

        // Any non-tab keypress resets the "last was tab" state
        instance.lastKeypressWasTab = false;

        // Custom Up/Down history navigation using only passed-in history
        if (key?.name === "up") {
          const history = instance.getHistory();
          if (history.length === 0) return;

          if (instance.historyIndex === -1) {
            // entering history mode: remember current typed text
            instance.savedLineBeforeHistory = instance.currentLine;
          } else {
            // remember any edits made to the entry we're leaving
            instance.historyEdits.set(instance.historyIndex, instance.currentLine);
          }

          if (instance.historyIndex < history.length - 1) {
            instance.historyIndex++;
            const next = instance.historyEntryAt(history, instance.historyIndex);
            instance.replaceLine(next);
            instance.currentLine = next;
          }
          return;
        }

        if (key?.name === "down") {
          const history = instance.getHistory();
          if (history.length === 0) return;

          if (instance.historyIndex !== -1) {
            // remember any edits made to the entry we're leaving
            instance.historyEdits.set(instance.historyIndex, instance.currentLine);
          }

          if (instance.historyIndex > 0) {
            instance.historyIndex--;
            const next = instance.historyEntryAt(history, instance.historyIndex);
            instance.replaceLine(next);
            instance.currentLine = next;
            return;
          }

          if (instance.historyIndex === 0) {
            // leave history mode, restore what user was typing
            instance.historyIndex = -1;
            const restore = instance.savedLineBeforeHistory ?? "";
            instance.savedLineBeforeHistory = "";
            instance.replaceLine(restore);
            instance.currentLine = restore;
            return;
          }

          return;
        }
      });
    }

    return InputQueueManager.rl;
  }

  private flushPasteBuffer(): void {
    if (this.pasteBuffer.length === 0) return;

    const answer = this.pasteBuffer.join("\n");
    this.pasteBuffer = [];
    this.pasteTimeout = null;

    const current = this.peek();
    if (!current) return;

    // Pop & resolve current question with the combined paste content (or single line)
    const resolved = this.stack.pop();
    resolved?.resolve(answer);

    // Notify caller about new entry
    if (answer && this.onNewEntry) {
      this.onNewEntry(answer);
    }

    // Reset preserved buffer + history nav state for the next question
    this.currentLine = "";
    this.historyIndex = -1;
    this.historyEdits.clear();
    this.savedLineBeforeHistory = "";

    // Update prompt for next stacked question (if any)
    this.renderTopOrClose();
  }

  async ask(
    question: string,
    options: string[] = [],
    history: string[] = [],
    footer?: string | (() => string)
  ) {
    return new Promise<string>((resolve) => {
      // A newly stacked question replaces the visible panel; don't leave the
      // previous multi-line prompt behind in terminal scrollback.
      if (this.stack.length > 0) this.clearPanel();
      this.stack.push({ question, options, history, footer, resolve });
      // reset history nav when a new question is asked
      this.historyIndex = -1;
      this.historyEdits.clear();

      const rl = this.ensureRl();

      // IMPORTANT: snapshot readline's current buffer before we redraw/switch prompts.
      // This prevents us from clobbering tab-completed text with a stale currentLine.
      this.syncFromReadline();

      // Update prompt to top-of-stack
      this.render();

      // Preserve what user typed so far
      this.replaceLine(this.currentLine);

      rl.prompt(true);
      this.drawFooter();
    });
  }

  private peek(): AskOptions | undefined {
    return this.stack[this.stack.length - 1];
  }

  private syncFromReadline(): void {
    if (!InputQueueManager.rl) return;
    this.currentLine = (InputQueueManager.rl as any).line ?? "";
  }

  private sanitizeHistoryEntry(value: string): string {
    // Prevent embedded newlines from triggering readline's "line" event
    return value.replace(/[\r\n]+/g, " ").trim();
  }

  /** History entry at historyIndex, preferring any unsubmitted edits to it. */
  private historyEntryAt(history: string[], historyIndex: number): string {
    const edited = this.historyEdits.get(historyIndex);
    if (edited !== undefined) return edited;
    return history[history.length - 1 - historyIndex] ?? "";
  }

  /**
   * Get history for navigation - simply uses the history passed to ask()
   * Single source of truth: the caller (CliChatService) manages all history
   */
  private getHistory(): string[] {
    const current = this.peek();
    const history = current?.history ?? [];

    // Sanitize entries
    const out: string[] = [];
    for (const item of history) {
      const clean = this.sanitizeHistoryEntry(item);
      if (clean) {
        out.push(clean);
      }
    }

    return out;
  }

  /**
   * Handle Tab key completion manually.
   *
   * We do this ourselves instead of using readline's built-in completer because
   * readline's kRefreshLine (called after displaying completions) uses
   * clearScreenDown which erases small completion lists (1-2 lines) that fit
   * within the terminal's current scroll region. Large lists scroll past and
   * survive, but small lists get wiped out before the user can read them.
   *
   * Behavior:
   * - First Tab: extend line to longest common prefix of matches (if possible)
   * - Second consecutive Tab (no extension possible): print the matches list
   */
  private handleTabCompletion(): void {
    const current = this.peek();
    const opts = current?.options ?? [];

    // Sync current line from readline before we do anything
    this.syncFromReadline();
    const line = this.currentLine;

    if (opts.length === 0) {
      this.lastKeypressWasTab = false;
      return;
    }

    // Find the "word" to complete (everything after last space/tab)
    const lastSpace = Math.max(line.lastIndexOf(" "), line.lastIndexOf("\t"));
    const word = line.slice(lastSpace + 1);

    const hits = opts.filter((c) => c.startsWith(word));

    let effectiveHits: string[];
    let completionWord: string; // the replacement for `word` in the line

    if (hits.length > 0) {
      // Exact prefix matches: use normal longest-common-prefix logic
      effectiveHits = hits;
      completionWord = this.longestCommonPrefix(effectiveHits);
    } else {
      // Contains matches: find options that contain the typed word somewhere
      const containsHits = opts.filter((c) => c.includes(word));
      effectiveHits = containsHits;

      if (containsHits.length > 0) {
        // If there's only one match, complete to the full option string
        if (containsHits.length === 1) {
          completionWord = containsHits[0];
        } else {
        // For each match, find the position of `word` inside it, then take
        // the substring from that position and find the longest common prefix
        // of all those suffixes. This gives us the longest unambiguous extension
        // starting from the user's typed word.
        const suffixes = containsHits.map((c) => {
          const idx = c.indexOf(word);
          return c.slice(idx); // e.g. "opus-4-5" from "anthropic/claude-opus-4-5"
        });
        completionWord = this.longestCommonPrefix(suffixes);
        }
      } else {
        completionWord = word;
      }
    }

    if (effectiveHits.length === 0) {
      this.lastKeypressWasTab = false;
      return;
    }

    if (completionWord.length > word.length) {
      // Can extend - replace word with the longer completion
      const before = line.slice(0, lastSpace + 1);
      const newLine = before + completionWord;
      this.replaceLine(newLine);
      this.currentLine = newLine;
      this.lastKeypressWasTab = false;
      return;
    }

    // No extension possible - show list on second consecutive Tab
    if (!this.lastKeypressWasTab) {
      // First tab with no extension: just set flag, user needs to tab again
      this.lastKeypressWasTab = true;
      return;
    }

    // Second consecutive tab: print the completions list
    this.clearFooter();
    this.lastKeypressWasTab = false;
    const columns = process.stdout.columns || 80;
    const maxWidth = Math.max(...effectiveHits.map((h) => h.length)) + 2;
    const numCols = Math.max(1, Math.floor(columns / maxWidth));
    const rows: string[] = [];
    for (let i = 0; i < effectiveHits.length; i += numCols) {
      const row = effectiveHits.slice(i, i + numCols);
      rows.push(row.map((h) => h.padEnd(maxWidth)).join(""));
    }
    // Write completions. We intentionally do NOT call rl.prompt() here because
    // readline tracks the cursor row internally. When prompt(true) is called,
    // readline moves the cursor back UP to where it thinks the prompt is and
    // redraws — overwriting any completion output that fit within the same scroll
    // region (i.e., small lists that didn't cause the terminal to scroll).
    //
    // Instead, we write the completions and then a fresh prompt line manually,
    // without involving readline's cursor tracking at all.
    const promptText = current!.question;
    const inputText = this.currentLine;
    process.stdout.write("\r\n" + rows.join("\r\n") + "\r\n" + promptText + inputText);
    // Now sync readline's internal state to match what we drew manually.
    // We replace the line content via ctrl+u then re-type it so readline's
    // internal `line` buffer and cursor position are correct.
    InputQueueManager.rl?.write(null, { ctrl: true, name: "u" });
    if (inputText) InputQueueManager.rl?.write(inputText);
    this.drawFooter();
  }

  /**
   * Current text in the pending ask() line (including any user edits), or
   * undefined when no question is pending.
   */
  getLiveLine(): string | undefined {
    if (!InputQueueManager.rl || this.stack.length === 0) return undefined;
    this.syncFromReadline();
    return this.currentLine;
  }

  /**
   * Replace the text of the pending ask() line from outside (e.g. streamed
   * speech-to-text). The panel is redrawn cleanly, the cursor ends at the end
   * of the text, and pressing Enter resolves ask() with exactly this text.
   * Returns false (and does nothing) when no question is pending.
   */
  setLiveLine(next: string): boolean {
    if (!InputQueueManager.rl || this.stack.length === 0) return false;
    const wasVisible = this.beforeOutput();
    this.currentLine = next.replace(/[\r\n]+/g, " ");
    // History navigation state no longer matches what is shown.
    this.historyIndex = -1;
    this.savedLineBeforeHistory = "";
    this.historyEdits.clear();
    this.afterOutput(wasVisible);
    return true;
  }

  private render(): void {
    if (!InputQueueManager.rl) return;
    const current = this.peek();
    if (!current) return;

    // Make prompt be the question (readline manages wrapping/cursor)
    InputQueueManager.rl.setPrompt(current.question);
    InputQueueManager.rl.prompt(true);
    this.panelVisible = true;
  }

  private renderTopOrClose(): void {
    if (this.stack.length === 0) {
      this.close();
      return;
    }

    // IMPORTANT: snapshot readline's current buffer before we redraw/switch prompts.
    // This prevents us from clobbering tab-completed text with a stale currentLine.
    this.syncFromReadline();

    this.render();
    this.replaceLine(this.currentLine);
    InputQueueManager.rl?.prompt(true);
    this.drawFooter();
  }

  private clearFooter(): void {
    if (!this.peek()?.footer || !process.stdout.isTTY) return;
    process.stdout.write("\x1b[s\x1b[1B\r\x1b[2K\x1b[u");
  }

  /** Draw a one-line status bar below the readline cursor, then restore it. */
  private drawFooter(): void {
    const footerValue = this.peek()?.footer;
    const rl = InputQueueManager.rl;
    if (!footerValue || !rl || !process.stdout.isTTY) return;
    const footer = typeof footerValue === "function" ? footerValue() : footerValue;
    const cursor = rl.getCursorPos();
    process.stdout.write(`\r\n\x1b[2K${footer}`);
    readline.moveCursor(process.stdout, 0, -1);
    readline.cursorTo(process.stdout, cursor.cols);
  }

  private clearPanel(cursorAdvancedAfterEnter = false): void {
    const rl = InputQueueManager.rl;
    if (!rl || !process.stdout.isTTY || !this.panelVisible) return;
    const cursor = rl.getCursorPos();
    readline.cursorTo(process.stdout, 0);
    const rowsToPanelTop = cursor.rows + (cursorAdvancedAfterEnter ? 1 : 0);
    if (rowsToPanelTop > 0) {
      readline.moveCursor(process.stdout, 0, -rowsToPanelTop);
    }
    readline.clearScreenDown(process.stdout);
    this.panelVisible = false;
  }

  /**
   * Temporarily remove the panel so asynchronous renderer output is always
   * written above it instead of through its input/footer rows.
   */
  beforeOutput(): boolean {
    if (!InputQueueManager.rl || this.stack.length === 0) return false;
    this.outputDepth++;
    if (this.outputDepth === 1) {
      this.syncFromReadline();
      this.clearPanel();
    }
    return true;
  }

  /** Restore the panel after an asynchronous log/render event. */
  afterOutput(wasVisible: boolean): void {
    const rl = InputQueueManager.rl;
    if (!wasVisible) return;
    this.outputDepth = Math.max(0, this.outputDepth - 1);
    if (this.outputDepth > 0 || !rl || this.stack.length === 0) return;
    const current = this.peek();
    if (!current) return;
    rl.setPrompt(current.question);
    this.replaceLine(this.currentLine);
    rl.prompt(true);

    // clearPanel() marks the panel hidden in beforeOutput(). This redraw makes
    // it visible again, so restore the flag before the next asynchronous write.
    // Without this, the next beforeOutput() skips clearing and stdout writes
    // through the separator and input row (the footer itself is overwritten,
    // which is why only those two lines tend to remain in scrollback).
    this.panelVisible = true;
    this.drawFooter();
  }

  private replaceLine(next: string): void {
    if (!InputQueueManager.rl) return;

    // This is live editor content, not a history entry. Preserve leading and
    // trailing whitespace when async output causes the input panel to redraw.
    const safe = next.replace(/[\r\n]+/g, " ");

    // Clear current line and write next input without affecting terminal scrollback
    InputQueueManager.rl.write(null, { ctrl: true, name: "u" }); // Ctrl+U clears the line
    if (safe) InputQueueManager.rl.write(safe);
  }

  /**
   * Returns the longest common prefix of all strings in the array.
   */
  private longestCommonPrefix(items: string[]): string {
    if (items.length === 0) return "";
    let prefix = items[0];

    for (let i = 1; i < items.length; i++) {
      const s = items[i];
      let j = 0;
      while (j < prefix.length && j < s.length && prefix[j] === s[j]) j++;
      prefix = prefix.slice(0, j);
      if (!prefix) break;
    }

    return prefix;
  }

  private close(): void {
    if (!InputQueueManager.rl) return;
    this.clearPanel();
    InputQueueManager.rl.close();
    InputQueueManager.rl = null;
    this.currentLine = "";
    // Note: We don't reset keypressListenerSetup because the listener stays attached to process.stdin
    // and will continue to work for the next readline interface

    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // ignore
      }
    }
  }
}

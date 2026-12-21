/** Terminal escape sequences: CSI (e.g. bracketed-paste markers ESC[200~ / ESC[201~, arrow keys), SS3, 2-char. */
const ESCAPE_SEQUENCE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|O.|[@-Z\\-_])/g;

export interface HiddenInputState {
  value: string;
  /** Set once the line is finished (Enter / Ctrl+D) or cancelled (Ctrl+C). */
  done?: "submit" | "cancel";
}

/**
 * Apply one chunk of raw TTY input to a hidden-input buffer. Pure, so it can be unit-tested.
 * Escape sequences are dropped: terminals with bracketed paste wrap pasted text in ESC[200~ … ESC[201~, which
 * would otherwise end up inside the passphrase and make a correctly pasted passphrase "wrong".
 */
export function applyHiddenInput(state: HiddenInputState, chunk: string): HiddenInputState {
  let value = state.value;
  for (const ch of chunk.replace(ESCAPE_SEQUENCE, "")) {
    if (ch === "\r" || ch === "\n" || ch === "\u0004") return { value, done: "submit" };
    if (ch === "\u0003") return { value, done: "cancel" };
    if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
    else if (ch === "\u0015") value = ""; // Ctrl+U: clear the line
    else if (ch >= " ") value += ch; // drop other control characters (incl. a lone ESC)
  }
  return { value };
}

/** Read a line from the TTY without echoing it. */
export async function readHidden(prompt: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    throw new Error(
      "No TTY available to prompt for the secret. Set KNOWHOW_VAULT_PASSPHRASE or pipe the value via stdin."
    );
  }
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let state: HiddenInputState = { value: "" };
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const done = (err?: Error) => {
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdin.removeListener("data", onData);
      process.stderr.write("\n");
      if (err) reject(err);
      else resolve(state.value);
    };
    const onData = (chunk: string) => {
      state = applyHiddenInput(state, chunk);
      if (state.done === "submit") done();
      else if (state.done === "cancel") done(new Error("Cancelled"));
    };
    stdin.on("data", onData);
  });
}

/** Read all of stdin (for piped values). */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString("utf8").replace(/\r?\n$/, "");
}

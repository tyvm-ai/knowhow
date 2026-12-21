/**
 * Simple spinner for progress indication
 */
export class Spinner {
  private interval?: NodeJS.Timeout;
  private frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  private current = 0;

  start(message: string = "Loading") {
    this.interval = setInterval(() => {
      process.stdout.write(`\r${this.frames[this.current]} ${message}...`);
      this.current = (this.current + 1) % this.frames.length;
    }, 100);
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
      // Return to column 0 AND erase the line, so a following prompt (e.g. the vault passphrase) isn't
      // printed over leftover spinner text like "...token...".
      process.stdout.write(process.stdout.isTTY ? "\r\x1b[K" : "\r");
    }
  }
}
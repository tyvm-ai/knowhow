/**
 * Pure helpers for the `knowhow agents list` table. Cells used to be `padEnd`-ed to a fixed width, which does not
 * truncate: a long agent name ran straight into the STATUS column ("DocumentationWritercompleted") and rows wider
 * than the terminal wrapped into an unreadable mess.
 */

/** Truncate `text` to at most `width` characters, ending in "…" when something was cut. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  const chars = Array.from(text); // code points, so we never split a surrogate pair
  if (chars.length <= width) return text;
  if (width === 1) return "…";
  return chars.slice(0, width - 1).join("") + "…";
}

/** Truncate to `width - 1` and pad to `width`, so adjacent columns always keep at least one space between them. */
export function cell(text: string, width: number): string {
  const t = truncate(text, Math.max(0, width - 1));
  return t + " ".repeat(Math.max(0, width - Array.from(t).length));
}

export interface AgentsTableLayout {
  idx: number;
  id: number;
  agent: number;
  status: number;
  cost: number;
  elapsed: number;
  /** Total width to clip each line to (undefined when stdout is not a TTY: never clip piped output). */
  maxWidth?: number;
}

const FIXED = { idx: 4, agent: 20, status: 12, cost: 8, elapsed: 10 };
const LAST_UPDATE_WIDTH = 24;

/** Pick column widths for the terminal: the TASK ID column absorbs the slack (it is the only one that can shrink). */
export function agentsTableLayout(columns?: number): AgentsTableLayout {
  const fixed = FIXED.idx + FIXED.agent + FIXED.status + FIXED.cost + FIXED.elapsed;
  const idMax = 55;
  const id = columns
    ? Math.max(16, Math.min(idMax, columns - fixed - LAST_UPDATE_WIDTH))
    : idMax;
  return { ...FIXED, id, maxWidth: columns };
}

/** Clip a finished line to the terminal width (no-op when `maxWidth` is undefined). */
export function clipLine(line: string, maxWidth?: number): string {
  return maxWidth ? truncate(line, maxWidth) : line;
}

export function formatAgentsHeader(l: AgentsTableLayout): string {
  return clipLine(
    cell("#", l.idx) +
      cell("TASK ID", l.id) +
      cell("AGENT", l.agent) +
      cell("STATUS", l.status) +
      cell("COST", l.cost) +
      cell("ELAPSED", l.elapsed) +
      "LAST UPDATE",
    l.maxWidth
  );
}

export function formatAgentsRow(
  l: AgentsTableLayout,
  r: { n: number; id: string; agent: string; status: string; cost: string; elapsed: string; lastUpdate: string }
): string {
  return clipLine(
    cell(String(r.n), l.idx) +
      cell(r.id, l.id) +
      cell(r.agent, l.agent) +
      cell(r.status, l.status) +
      cell(r.cost, l.cost) +
      cell(r.elapsed, l.elapsed) +
      r.lastUpdate,
    l.maxWidth
  );
}

/** Horizontal rule that never exceeds the terminal (the old fixed 120 wrapped on narrower terminals). */
export function ruleLine(l: AgentsTableLayout): string {
  const total =
    l.idx + l.id + l.agent + l.status + l.cost + l.elapsed + LAST_UPDATE_WIDTH;
  return "─".repeat(l.maxWidth ? Math.min(total, l.maxWidth) : total);
}

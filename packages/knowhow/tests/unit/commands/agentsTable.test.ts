import {
  agentsTableLayout,
  cell,
  clipLine,
  formatAgentsHeader,
  formatAgentsRow,
  ruleLine,
  truncate,
} from "../../../src/commands/agentsTable";

const row = {
  n: 2,
  id: "demo-license-1796359184000-a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8",
  agent: "DocumentationWriter",
  status: "completed",
  cost: "$0.031",
  elapsed: "0s",
  lastUpdate: "12/4/2026, 12:02:12 AM",
};

describe("agents table formatting", () => {
  it("truncate adds an ellipsis and never splits emoji", () => {
    expect(truncate("abcdef", 4)).toBe("abc…");
    expect(truncate("abc", 4)).toBe("abc");
    expect(truncate("😀😀😀😀", 3)).toBe("😀😀…");
  });

  it("cell always leaves a separating space (agent name no longer runs into status)", () => {
    expect(cell("DocumentationWriter", 14)).toBe("Documentatio… ");
    expect(cell("ab", 5)).toBe("ab   ");
    const line = cell("DocumentationWriter", 14) + cell("completed", 12);
    expect(line).not.toContain("…completed");
    expect(line).toContain("… completed");
  });

  it("keeps every column aligned between header and rows", () => {
    const l = agentsTableLayout(undefined);
    const header = formatAgentsHeader(l);
    const r = formatAgentsRow(l, row);
    expect(header.indexOf("STATUS")).toBe(r.indexOf("completed"));
    expect(header.indexOf("LAST UPDATE")).toBe(r.indexOf(row.lastUpdate));
  });

  it("clips rows and the rule to the terminal width", () => {
    for (const cols of [60, 80, 100, 160]) {
      const l = agentsTableLayout(cols);
      expect(Array.from(formatAgentsHeader(l)).length).toBeLessThanOrEqual(cols);
      expect(Array.from(formatAgentsRow(l, row)).length).toBeLessThanOrEqual(cols);
      expect(Array.from(ruleLine(l)).length).toBeLessThanOrEqual(cols);
    }
  });

  it("does not clip when stdout is not a TTY", () => {
    expect(clipLine("x".repeat(300), undefined)).toHaveLength(300);
    expect(formatAgentsRow(agentsTableLayout(undefined), row)).toContain(row.lastUpdate);
  });

  it("emits no escape codes", () => {
    const l = agentsTableLayout(80);
    expect(formatAgentsRow(l, row)).not.toMatch(/\x1b/);
  });
});

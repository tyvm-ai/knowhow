import * as fs from "fs";
import * as path from "path";

describe("tmux plugin (sf4)", () => {
  const src = fs.readFileSync(path.join(__dirname, "../../src/plugins/tmux.ts"), "utf8");
  it("has no shell-string execution left", () => {
    expect(src).not.toMatch(/execAsync/);
    expect(src).not.toMatch(/shell:\s*true/);
    expect(src).not.toMatch(/echo \$TMUX/);
  });
  it("calls tmux with argv arrays", () => {
    expect(src).toMatch(/execFileAsync\("tmux", args\)/);
    expect(src).toMatch(/tmux\(\["list-sessions"\]\)/);
    expect(src).toMatch(/"display-message"/);
  });
});

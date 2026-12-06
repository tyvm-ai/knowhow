import { planRun } from "../../src/commands/hash";

describe("hash --run (sf4)", () => {
  it("splits into argv without a shell", () => {
    expect(planRun('npm run "build all" --silent', false)).toEqual({ file: "npm", args: ["run", "build all", "--silent"] });
  });
  it.each(["a && b", "a || b", "a; b", "a | b", "a > out", "echo $HOME", "echo `id`", "echo $(id)"])(
    "refuses shell syntax %j without --shell",
    (cmd) => expect(() => planRun(cmd, false)).toThrow(/--shell/)
  );
  it("shell syntax inside quotes is just data", () => {
    expect(planRun("echo 'a && b'", false)).toEqual({ file: "echo", args: ["a && b"] });
  });
  it("--shell opts in to /bin/sh -c", () => {
    expect(planRun("a && b", true)).toEqual({ file: "/bin/sh", args: ["-c", "a && b"] });
  });
  it("rejects empty", () => {
    expect(() => planRun("   ", false)).toThrow();
  });
});

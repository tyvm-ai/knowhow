import * as fs from "fs";
import * as path from "path";

describe("CLI-side worker launchers pass --accept-remote-control (sf4)", () => {
  const read = (p: string) => fs.readFileSync(path.join(__dirname, "../../../src", p), "utf8");
  it("workerRegistry.startAllWorkers spawns `worker --accept-remote-control`", () => {
    expect(read("workerRegistry.ts")).toMatch(/getKnowhowSpawn\(\["worker", "--accept-remote-control"\]\)/);
  });
  it("`worker --register` collects consent before registering", () => {
    const w = read("worker.ts");
    const reg = w.indexOf("if (options?.register)");
    expect(w.slice(reg, reg + 400)).toMatch(/requireConsent/);
  });
  it("sandbox path stays automatic-consent", () => {
    expect(read("worker.ts")).toMatch(/requireConsent\(\{ \.\.\.options, acceptRemoteControl: true \}\)/);
  });
});

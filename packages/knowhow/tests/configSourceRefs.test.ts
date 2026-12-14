import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { getConfig, updateConfig } from "../src/config";

const cwd = process.cwd();
const file = ".knowhow/knowhow.json";
const ref = { from: "./external.json" };
const original = { sources: [{ name: "inline" }, ref], embedSources: [ref] };
const saved = () => JSON.parse(fs.readFileSync(file, "utf8"));
let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-refs-"));
  process.chdir(dir);
  fs.mkdirSync(".knowhow");
  fs.writeFileSync(file, JSON.stringify(original));
  fs.writeFileSync(".knowhow/external.json", '[{"name":"one"},{"name":"two"}]');
});

afterEach(() => {
  process.chdir(cwd);
  fs.rmSync(dir, { recursive: true, force: true });
  jest.restoreAllMocks();
});

test("saving unrelated settings preserves refs without mutating runtime sources", async () => {
  const config = await getConfig();
  fs.writeFileSync(".knowhow/external.json", "[]");
  await updateConfig({ ...config, syncRemote: true });
  expect(saved()).toEqual({ ...original, syncRemote: true });
  expect(config.sources).toHaveLength(3);
  expect(config.embedSources).toHaveLength(2);
  expect((await getConfig()).sources).toEqual([{ name: "inline" }]);
});

test("empty, missing and invalid refs survive in order", async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  fs.writeFileSync(".knowhow/empty.json", "[]");
  fs.writeFileSync(".knowhow/bad.json", "{}");
  const sources = [ref, { from: "empty.json" }, { from: "missing" }, { from: "bad.json" }, ref];
  fs.writeFileSync(file, JSON.stringify({ sources }));
  await updateConfig(await getConfig());
  expect(saved().sources).toEqual(sources);
});

test("edits to an expanded group are saved inline without changing other refs", async () => {
  const config = await getConfig();
  Object.assign(config.sources[1], { name: "edited" });
  await updateConfig(config);
  expect(saved().sources).toEqual(config.sources);
  expect(saved().embedSources).toEqual([ref]);
  expect((await getConfig()).embedSources[0]).toEqual({ name: "one" });
});

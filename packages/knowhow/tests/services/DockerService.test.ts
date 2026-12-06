import { DockerService } from "../../src/services/DockerService";

describe("DockerService", () => {
  let dockerService: DockerService;

  beforeEach(() => {
    dockerService = new DockerService();
  });

  describe("checkDockerAvailable", () => {
    it("should check if Docker is available", async () => {
      const result = await dockerService.checkDockerAvailable();
      // Result will be true or false depending on whether Docker is installed
      expect(typeof result).toBe("boolean");
    });
  });

  describe("imageExists", () => {
    it("should check if the worker image exists", async () => {
      const result = await dockerService.imageExists();
      expect(typeof result).toBe("boolean");
    });
  });
});

describe("DockerService.runWorkerContainer (docker mocked)", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("fs");
  const os = require("os");
  const path = require("path");
  let home: string;
  let calls: { args: string[]; opts: any }[];

  beforeEach(() => {
    jest.resetModules();
    calls = [];
    home = fs.mkdtempSync(path.join(os.tmpdir(), "kh-docker-"));
    fs.mkdirSync(path.join(home, "proj"));
    const kh = path.join(home, ".knowhow");
    fs.mkdirSync(path.join(kh, "keys"), { recursive: true });
    fs.mkdirSync(path.join(kh, "secrets"));
    fs.mkdirSync(path.join(kh, "prompts"));
    fs.writeFileSync(path.join(kh, "knowhow.json"), "{}");
    fs.writeFileSync(path.join(kh, "package.json"), '{"dependencies":{"a":"1"}}');
    jest.doMock("../../src/utils/execFileAsync", () => ({
      execFileAsync: jest.fn(async (_f: string, args: string[], opts: any) => {
        calls.push({ args, opts });
        return { stdout: args[0] === "run" ? "abcdef1234567890\n" : "", stderr: "" };
      }),
    }));
    jest.doMock("os", () => ({ ...jest.requireActual("os"), homedir: () => home }));
  });
  afterEach(() => {
    jest.dontMock("os");
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("mounts only the read-only subset, passes the JWT/secret by name, never the passphrase", async () => {
    process.env.KNOWHOW_VAULT_PASSPHRASE = "hunter2";
    const { DockerService } = require("../../src/services/DockerService");
    jest.spyOn(require("../../src/services/index"), "services").mockReturnValue({
      Secrets: { resolve: async (ref: string) => (ref.endsWith("MY_SECRET") ? "s3cr3t" : "x") },
    } as any);
    const svc = new DockerService();
    await svc.runWorkerContainer({
      workspaceDir: path.join(home, "proj"),
      jwt: "JWT-VALUE",
      apiUrl: "http://api",
      config: {
        worker: {
          // legacy entry that older versions persisted: must be dropped
          volumes: ["~/.knowhow:/root/.knowhow", `${home}/.knowhow/keys:/keys`],
          secrets: ["vault://g/MY_SECRET"],
        },
      } as any,
    });
    delete process.env.KNOWHOW_VAULT_PASSPHRASE;

    const run = calls.find((c) => c.args[0] === "run")!;
    const argv = run.args.join("\n");
    const vols = run.args.flatMap((a, i) => (run.args[i - 1] === "-v" ? [a] : []));
    expect(vols.some((v) => v.endsWith(":/root/.knowhow"))).toBe(false);
    expect(vols.some((v) => v.includes("/keys") || v.includes("/secrets"))).toBe(false);
    expect(vols).toContain(`${path.join(home, ".knowhow", "knowhow.json")}:/root/.knowhow/knowhow.json:ro`);
    expect(vols.some((v) => /^knowhow-modules-[0-9a-f]{12}:\/root\/\.knowhow\/node_modules$/.test(v))).toBe(true);
    // secrets: names in argv, values only in the docker CLI env
    expect(argv).not.toContain("JWT-VALUE");
    expect(argv).not.toContain("s3cr3t");
    expect(argv).not.toContain("hunter2");
    expect(run.args).toContain("MY_SECRET");
    expect(run.opts.env.MY_SECRET).toBe("s3cr3t");
    expect(run.opts.env.KNOWHOW_JWT).toBe("JWT-VALUE");
    expect(run.opts.env.KNOWHOW_VAULT_PASSPHRASE).toBeUndefined();
  });
});

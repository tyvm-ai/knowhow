import { execAsync } from "../utils";
import { execFileAsync } from "../utils/execFileAsync";

/** SECURITY (CLI-3): container ids/names reach `docker` as argv; accept only docker-legal characters. */
const DOCKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
export function assertDockerId(id: string): string {
  if (typeof id !== "string" || !DOCKER_ID_RE.test(id)) {
    throw new Error(`Invalid docker container id/name: ${JSON.stringify(String(id).slice(0, 40))}`);
  }
  return id;
}
import * as path from "path";
import * as os from "os";
import { Config } from "../types";
import {
  CONTAINER_KNOWHOW_DIR,
  buildKnowhowMounts,
  buildSandboxRunArgs,
  computeModulesCacheKey,
  hasModulesToInstall,
  isForbiddenVolume,
  modulesVolumeName,
  resolveWorkerSecrets,
  volumeExposesKnowhowDir,
} from "../workers/sandboxContainer";
import * as crypto from "crypto";
import { TraceAll } from "../util/Trace";

export interface DockerWorkerOptions {
  workspaceDir: string;
  jwt: string;
  apiUrl: string;
  config?: Config;
  share?: boolean;
  unshare?: boolean;
  /** Start the containerised worker with `knowhow worker --full-access` */
  fullAccess?: boolean;
  /** Consent was already given on the host: sets KNOWHOW_ACCEPT_REMOTE_CONTROL=1 in the container */
  acceptRemoteControl?: boolean;
}

@TraceAll()
export class DockerService {
  private static readonly IMAGE_NAME = "knowhow-worker";
  private static readonly CONTAINER_PREFIX = "knowhow-worker";

  /**
   * Check if Docker is installed and running
   */
  async checkDockerAvailable(): Promise<boolean> {
    try {
      await execAsync("docker --version");
      await execAsync("docker info");
      return true;
    } catch (error) {
      console.log(error);
      return false;
    }
  }

  /**
   * Get the path to the Dockerfile
   */
  private getDockerfilePath(): string {
    const buildContext = process.cwd();
    return path.join(buildContext, ".knowhow", "Dockerfile.worker");
  }

  /**
   * Ensure the Dockerfile exists, creating it from template if needed
   */
  private async ensureDockerfile(): Promise<string> {
    const dockerfilePath = this.getDockerfilePath();
    const fs = require("fs");

    // Create .knowhow directory if it doesn't exist
    const knowhowDir = path.dirname(dockerfilePath);
    if (!fs.existsSync(knowhowDir)) {
      fs.mkdirSync(knowhowDir, { recursive: true });
    }

    // Only write the default Dockerfile if it doesn't exist
    if (!fs.existsSync(dockerfilePath)) {
      console.log("📝 Creating default worker.Dockerfile...");
      const dockerfile = this.generateDockerfile();
      fs.writeFileSync(dockerfilePath, dockerfile);
      console.log(`✓ Dockerfile created at ${dockerfilePath}`);
      console.log("  You can customize this file to modify the worker image\n");
    }

    return dockerfilePath;
  }

  /**
   * Build the Docker image for the knowhow worker
   */
  async buildWorkerImage(): Promise<void> {
    console.log("🔨 Building Docker image for knowhow worker...");

    const dockerfilePath = await this.ensureDockerfile();
    const buildContext = process.cwd();

    console.log("📦 Starting Docker build process...\n");

    return new Promise<void>((resolve, reject) => {
      const { spawn } = require("child_process");
      const buildProcess = spawn(
        "docker",
        [
          "build",
          "-t",
          DockerService.IMAGE_NAME,
          "-f",
          dockerfilePath,
          buildContext,
        ],
        {
          stdio: ["inherit", "pipe", "pipe"],
        }
      );

      buildProcess.stdout.on("data", (data: Buffer) => {
        const output = data.toString();
        // Add prefixes to make build steps more visible
        const lines = output.split("\n").filter((line) => line.trim());
        lines.forEach((line) => {
          if (line.includes("Step ")) {
            console.log(`🔧 ${line}`);
          } else if (line.includes("---> ")) {
            console.log(`   ${line}`);
          } else if (line.trim()) {
            console.log(`   ${line}`);
          }
        });
      });

      buildProcess.stderr.on("data", (data: Buffer) => {
        const output = data.toString();
        const lines = output.split("\n").filter((line) => line.trim());
        lines.forEach((line) => {
          console.log(`⚠️  ${line}`);
        });
      });

      buildProcess.on("close", (code: number) => {
        if (code === 0) {
          console.log("\n🎉 Docker image built successfully!");
          console.log(
            `✅ Image '${DockerService.IMAGE_NAME}' is ready to use\n`
          );
          resolve();
        } else {
          reject(new Error(`Docker build failed with exit code ${code}`));
        }
      });

      buildProcess.on("error", (error: Error) => {
        reject(error);
      });

      buildProcess.on("spawn", () => {
        console.log("🚀 Docker build process started...\n");
      });
    });
  }

  /**
   * Check if the worker image exists
   */
  async imageExists(): Promise<boolean> {
    try {
      const { stdout } = await execFileAsync("docker", [
        "images",
        "-q",
        DockerService.IMAGE_NAME,
      ]);
      return stdout.trim().length > 0;
    } catch (error) {
      return false;
    }
  }

  /**
   * Expand ~ to home directory in paths
   */
  private expandPath(pathStr: string): string {
    if (pathStr.startsWith("~/") || pathStr === "~") {
      return pathStr.replace("~", os.homedir());
    }
    return pathStr;
  }

  /**
   * Parse and validate a volume mount specification
   * Format: "host_path:container_path[:mode]"
   */
  private parseVolumeMount(volumeSpec: string): {
    hostPath: string;
    containerPath: string;
    mode?: string;
    isValid: boolean;
    error?: string;
  } {
    const parts = volumeSpec.split(":");

    if (parts.length < 2) {
      return {
        hostPath: "",
        containerPath: "",
        isValid: false,
        error: `Invalid volume format: "${volumeSpec}". Expected format: "host_path:container_path[:mode]"`,
      };
    }

    const hostPath = this.expandPath(parts[0]);
    const containerPath = parts[1];
    const mode = parts[2]; // optional, can be "ro" (read-only) or "rw" (read-write)

    // Check if host path exists
    const fs = require("fs");
    if (!fs.existsSync(hostPath)) {
      return {
        hostPath,
        containerPath,
        mode,
        isValid: false,
        error: `Host path does not exist: ${hostPath} (from "${volumeSpec}")`,
      };
    }

    return {
      hostPath,
      containerPath,
      mode,
      isValid: true,
    };
  }

  /**
   * Validate and format volume mounts from config
   */
  private processVolumeMounts(volumes: string[]): {
    valid: string[];
    errors: string[];
  } {
    const valid: string[] = [];
    const errors: string[] = [];

    for (const volumeSpec of volumes) {
      const parsed = this.parseVolumeMount(volumeSpec);

      if (!parsed.isValid) {
        errors.push(parsed.error!);
      } else {
        // Rebuild the volume mount string with expanded paths
        const mount = parsed.mode
          ? `${parsed.hostPath}:${parsed.containerPath}:${parsed.mode}`
          : `${parsed.hostPath}:${parsed.containerPath}`;
        valid.push(mount);
      }
    }

    return { valid, errors };
  }

  /**
   * Generate a short hash from the workspace directory path
   * This ensures one container per workspace directory
   */
  private getWorkspaceHash(workspaceDir: string): string {
    const hash = crypto.createHash("md5").update(workspaceDir).digest("hex");
    // Return first 8 characters for a short, readable hash
    return hash.substring(0, 8);
  }

  /**
   * Stop and remove a container by name if it exists
   */
  private async removeContainerByName(containerName: string): Promise<void> {
    try {
      // Check if container exists
      const { stdout } = await execFileAsync("docker", [
        "ps",
        "-a",
        "--filter",
        `name=^/${containerName}$`,
        "--format",
        "{{.ID}}",
      ]);
      const containerId = stdout.trim();

      if (containerId) {
        console.log(`🗑️  Removing existing container: ${containerName}`);
        await execFileAsync("docker", ["stop", assertDockerId(containerId)]);
        await execFileAsync("docker", ["rm", assertDockerId(containerId)]);
      }
    } catch (error) {
      // Ignore errors if container doesn't exist
    }
  }

  /** Id of the built worker image (part of the module cache key: node version / OS live in the image). */
  private async getImageId(): Promise<string> {
    try {
      const { stdout } = await execFileAsync("docker", [
        "image",
        "inspect",
        "-f",
        "{{.Id}}",
        DockerService.IMAGE_NAME,
      ]);
      return stdout.trim();
    } catch {
      return "unknown-image";
    }
  }

  /**
   * Run the knowhow worker in a Docker container
   */
  async runWorkerContainer(options: DockerWorkerOptions): Promise<string> {
    const workspaceHash = this.getWorkspaceHash(options.workspaceDir);
    const containerName = `${DockerService.CONTAINER_PREFIX}-${workspaceHash}`;
    const homedir = os.homedir();
    const relativeWorkspace = options.workspaceDir.replace(homedir, "~");
    const knowhowDir = path.join(homedir, ".knowhow");
    // Remove any existing container for this workspace
    await this.removeContainerByName(containerName);

    let config = options.config;

    // SECURITY: the container never gets ~/.knowhow wholesale (identity key, vault, run state, host node_modules).
    // A fixed read-only allow-list is mounted instead (see workers/sandboxContainer.ts); the workspace is mounted as before.
    // Old versions persisted `~/.knowhow:/root/.knowhow` into worker.volumes: such entries are ignored here.
    const defaultVolumes = [`${relativeWorkspace}:/workspace`];
    const configVolumes = config?.worker?.volumes ?? [];
    const keptVolumes: string[] = [];
    for (const v of configVolumes) {
      if (isForbiddenVolume(v, knowhowDir, homedir)) {
        console.warn(`⚠️  Ignoring worker.volumes entry "${v}": it would expose ~/.knowhow to the container.`);
      } else {
        if (volumeExposesKnowhowDir(v, knowhowDir, homedir)) {
          console.warn(`⚠️  worker.volumes entry "${v}" contains ~/.knowhow, so the container can read your keys and vault. Narrow it.`);
        }
        keptVolumes.push(v);
      }
    }
    const missingDefaults = defaultVolumes.filter(
      (dv) => !keptVolumes.some((cv) => cv.split(":")[1] === dv.split(":")[1])
    );
    const allVolumes = [...missingDefaults, ...keptVolumes];

    const volumeMounts: string[] = [];
    console.log(`📁 Processing ${allVolumes.length} volume mount(s)...`);
    const { valid, errors } = this.processVolumeMounts(allVolumes);
    if (errors.length > 0) {
      console.warn("⚠️  Some volume mounts could not be processed:");
      errors.forEach((error) => console.warn(`   ${error}`));
    }
    if (valid.length === 0) {
      console.error("❌ No valid volume mounts available!");
      throw new Error("Cannot start container without valid volume mounts");
    }
    console.log(`✓ Mounting ${valid.length} volume(s):`);
    valid.forEach((mount) => {
      const parts = mount.split(":");
      console.log(`   ${parts[0]} → ${parts[1]}${parts[2] ? ` (${parts[2]})` : ""}`);
      volumeMounts.push(mount);
    });

    // Read-only config subset
    const knowhowMounts = buildKnowhowMounts(knowhowDir);
    console.log(`✓ Config (read-only): ${knowhowMounts.map((m) => m.split(":")[1].replace(`${CONTAINER_KNOWHOW_DIR}/`, "")).join(", ") || "(none)"}`);

    // Persistent module cache keyed by package.json + lockfiles + image + arch
    const installModules = hasModulesToInstall(knowhowDir);
    const imageId = await this.getImageId();
    const cacheKey = computeModulesCacheKey(knowhowDir, {
      imageId,
      arch: process.arch,
    });
    const modulesVolume = installModules ? modulesVolumeName(cacheKey) : undefined;
    if (modulesVolume) {
      console.log(`📦 Module cache volume: ${modulesVolume} (installed on first boot only)`);
    }

    // worker.secrets: resolved on the HOST vault; only these reach the container (as env vars)
    let secretValues: Record<string, string> = {};
    try {
      const { services } = require("./index");
      secretValues = await resolveWorkerSecrets(config?.worker?.secrets, (ref, o) =>
        services().Secrets.resolve(ref, o)
      );
    } catch (e: any) {
      throw new Error(`Could not resolve worker.secrets: ${e?.message ?? e}`);
    }

    // Prepare hostname and root for display in Docker
    const hostname = `${os.hostname()}.docker`;
    const workspaceRoot = process.env.WORKER_ROOT || relativeWorkspace;

    // argv (no shell): values are passed verbatim. Secret values (JWT + worker.secrets) are passed by NAME
    // (`-e NAME`) and travel in the docker CLI's environment, so they are not visible in argv / `ps`.
    const envVars: string[] = [
      `KNOWHOW_API_URL=${options.apiUrl}`,
      `WORKSPACE_ROOT=${relativeWorkspace}`,
      `WORKER_HOSTNAME=${hostname}`,
      `WORKER_ROOT=${workspaceRoot}`,
      "KNOWHOW_DOCKER=true",
      "HOME=/root",
    ];

    // Consent was already given on the host by `knowhow worker`; the container is non-interactive.
    if (options.acceptRemoteControl) {
      envVars.push("KNOWHOW_ACCEPT_REMOTE_CONTROL=1");
    }

    if (options.share) {
      envVars.push("WORKER_SHARED=true");
    } else if (options.unshare) {
      envVars.push("WORKER_SHARED=false");
    }

    // Handle envFile from config
    const envFileArgs: string[] = [];
    if (config?.worker?.envFile) {
      const envFilePath = this.expandPath(config.worker.envFile);
      const fs = require("fs");

      if (fs.existsSync(envFilePath)) {
        const body = fs.readFileSync(envFilePath, "utf8");
        if (/^\s*(export\s+)?(KNOWHOW_VAULT_PASSPHRASE|KNOWHOW_JWT)\s*=/m.test(body)) {
          throw new Error(
            `worker.envFile ${envFilePath} sets KNOWHOW_VAULT_PASSPHRASE or KNOWHOW_JWT; refusing to pass the vault passphrase / override auth in the sandbox.`
          );
        }
        console.log(`📄 Using environment file: ${envFilePath}`);
        envFileArgs.push("--env-file", envFilePath);
      } else {
        console.warn(`⚠️  Environment file not found: ${envFilePath}`);
        console.warn(`   Container will run without the environment file.`);
      }
    }

    const dockerArgs = buildSandboxRunArgs({
      containerName: assertDockerId(containerName),
      imageName: DockerService.IMAGE_NAME,
      volumeSpecs: volumeMounts,
      knowhowMounts,
      modulesVolume,
      cacheKey,
      installModules,
      env: envVars,
      secretNames: ["KNOWHOW_JWT", ...Object.keys(secretValues)],
      envFileArgs,
      command: options.fullAccess
        ? ["knowhow", "worker", "--full-access"]
        : ["knowhow", "worker"],
    });

    const spawnEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...secretValues,
      KNOWHOW_JWT: options.jwt,
    };
    // never let the vault passphrase reach the container (or even the docker CLI)
    delete spawnEnv.KNOWHOW_VAULT_PASSPHRASE;

    console.log("Starting Docker container...");

    try {
      const { stdout } = await execFileAsync("docker", dockerArgs, {
        env: spawnEnv,
      });
      const containerId = stdout.trim();

      console.log(
        `✓ Container started: ${containerName} (${containerId.substring(
          0,
          12
        )})`
      );
      console.log(`  Workspace: ${options.workspaceDir}`);
      console.log(`  Container ID: ${containerId.substring(0, 12)}`);

      return containerId;
    } catch (error) {
      console.error("Failed to start container:", error.message);
      throw error;
    }
  }

  /**
   * Follow container logs
   */
  async followContainerLogs(containerId: string): Promise<void> {
    console.log("\nFollowing container logs (Ctrl+C to stop)...\n");

    const { spawn } = require("child_process");
    const logsProcess = spawn("docker", ["logs", "-f", containerId], {
      stdio: "inherit",
    });

    return new Promise((resolve, reject) => {
      logsProcess.on("error", reject);

      // Handle Ctrl+C gracefully. Drop the global SIGINT handlers (services.ts exits immediately) so the
      // caller's `finally { stopContainer() }` can run and remove the container.
      process.removeAllListeners("SIGINT");
      process.on("SIGINT", () => {
        logsProcess.kill();
        resolve();
      });
    });
  }

  /**
   * Stop and remove a container
   */
  async stopContainer(containerId: string): Promise<void> {
    try {
      console.log(`\nStopping container ${containerId.substring(0, 12)}...`);
      assertDockerId(containerId);
      await execFileAsync("docker", ["stop", containerId]);
      await execFileAsync("docker", ["rm", containerId]);
      console.log("✓ Container stopped and removed");
    } catch (error) {
      console.error("Failed to stop container:", error.message);
    }
  }

  /**
   * Clean up all knowhow worker containers
   */
  async cleanupAllWorkerContainers(): Promise<void> {
    try {
      const { stdout } = await execFileAsync("docker", [
        "ps",
        "-a",
        "--filter",
        `name=${DockerService.CONTAINER_PREFIX}`,
        "--format",
        "{{.ID}}",
      ]);

      const containerIds = stdout.trim().split("\n").filter(Boolean);

      if (containerIds.length === 0) {
        console.log("No worker containers to clean up");
        return;
      }

      console.log(`Cleaning up ${containerIds.length} worker container(s)...`);

      for (const containerId of containerIds) {
        await this.stopContainer(containerId);
      }

      console.log("✓ All worker containers cleaned up");
    } catch (error) {
      console.error("Failed to clean up containers:", error.message);
    }
  }

  /**
   * Generate Dockerfile content for the worker
   */
  private generateDockerfile(): string {
    return `FROM node:20

# Install necessary system dependencies
RUN apt-get update && apt-get install -y \
curl \
ffmpeg \
&& rm -rf /var/lib/apt/lists/*

# Install necessary packages
RUN apt-get install -y git python3 make g++ bash curl

# Install knowhow CLI globally
RUN npm install -g @tyvm/knowhow

# Create workspace directory
WORKDIR /workspace

RUN knowhow init

# Set environment variables
ENV NODE_ENV=production
ENV KNOWHOW_DOCKER=true

# Set the default command to run the worker
CMD ["knowhow", "worker"]
`;
  }
}

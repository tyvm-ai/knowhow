import { execFile, spawn } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as path from "path";
import { execAsync, ask } from "./utils";
import { convertAudioToText } from "./conversion";

interface MicrophoneConfig {
  defaultMic: string | null;
  micCommand?: string;
}

const CONFIG_DIR = ".knowhow/tools/microphone";
const CONFIG_FILE = "config.json";
const CONFIG_PATH = path.join(CONFIG_DIR, CONFIG_FILE);

function ensureConfigDirectoryExists() {
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
  }
}

function readMicrophoneConfig(): MicrophoneConfig {
  ensureConfigDirectoryExists();
  if (!fs.existsSync(CONFIG_PATH)) {
    const defaultConfig: MicrophoneConfig = { defaultMic: null };
    fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaultConfig, null, 2));
    return defaultConfig;
  }
  const configContent = fs.readFileSync(CONFIG_PATH, "utf-8");
  return JSON.parse(configContent);
}

function writeMicrophoneConfig(config: MicrophoneConfig) {
  ensureConfigDirectoryExists();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2));
}

export function getDefaultMic(): string | null {
  const config = readMicrophoneConfig();
  return config.defaultMic;
}

export function setDefaultMic(micName: string) {
  const config = readMicrophoneConfig();
  config.defaultMic = micName;
  writeMicrophoneConfig(config);
}

export function getMicCommand(): string | undefined {
  const config = readMicrophoneConfig();
  return config.micCommand;
}

export function setMicCommand(command: string) {
  const config = readMicrophoneConfig();
  config.micCommand = command;
  writeMicrophoneConfig(config);
}

export async function listMicrophones() {
  const regex = /\n\s{8}(\w.*):\n\n/gm;

  const output = await execAsync(
    `system_profiler SPAudioDataType | grep "Input Source: " -B 7 -A 1`
  );

  const matches = output.stdout.match(regex) || [];

  const options = matches.map((m) => m.trim().slice(0, -1));
  console.log({ options });

  return options;
}

/** Return the saved microphone, prompting with the same picker used by /voice. */
export async function ensureDefaultMic(): Promise<string> {
  const saved = getDefaultMic();
  if (saved) return saved;

  const options = await listMicrophones();
  if (!options.length) {
    throw new Error("No microphone inputs were found");
  }
  const mic = await ask(`Select a microphone (${options.join()})  : `, options);
  setDefaultMic(mic);
  return mic;
}

// This isn't likely to work for everyone
export async function recordAudio() {
  const defaultMic = getDefaultMic();
  const hasSox = await execAsync("which sox").catch(() => false);

  if (!hasSox && !defaultMic) {
    console.error("Sox is required to record audio");
    console.log(`
For Mac OS
brew install sox

For most linux disto's
sudo apt-get install sox libsox-fmt-all
`);
    process.exit(1);
  }

  const saved = defaultMic || (await ensureDefaultMic());

  const defaultCommand = `sox -t coreaudio "$1" -r 16000 -c 1 /tmp/knowhow.wav`;
  const micCommand = getMicCommand();
  const defaulted = micCommand || defaultCommand;
  const useSox = defaulted === defaultCommand;
  const currentDefaultMic = useSox ? await resolveRecordingInput(saved) : saved;
  if (currentDefaultMic !== saved) {
    console.warn(`Microphone ${saved} unavailable; using ${currentDefaultMic} for this recording.`);
  }

  // SECURITY (CLI-3): the mic command is a user-configured shell command by design, but the device
  // name substituted into it comes from system_profiler/a prompt. "$1" is expected to be inside double
  // quotes, so refuse only what can break out of them (apostrophes like "Micah's AirPods" stay valid).
  if (/["`$\\\n\r]/.test(currentDefaultMic)) {
    throw new Error(
      `Refusing to use microphone name with shell metacharacters: ${JSON.stringify(currentDefaultMic.slice(0, 60))}`
    );
  }
  const recordCommand = defaulted.split("$1").join(currentDefaultMic);

  if (!micCommand) {
    setMicCommand(defaultCommand);
  }

  // Signal SoX directly so it can finalize the WAV header before transcription.
  const task = useSox
    ? spawn("sox", ["-t", "coreaudio", currentDefaultMic, "-r", "16000", "-c", "1", "/tmp/knowhow.wav"])
    : spawn(recordCommand, { shell: true });
  let stderr = "";
  task.stdout.resume();
  task.stderr.on("data", data => { stderr = (stderr + data).slice(-1024); });
  // Capture early failures even while the prompt is waiting for Enter.
  const finished = new Promise<string | undefined>(resolve => {
    task.once("error", err => resolve(err.message));
    task.once("close", (code, signal) => {
      if (code === 0 || (task.killed && signal === "SIGINT")) resolve(undefined);
      else resolve(stderr.trim() || `recorder exited with ${signal ?? code}`);
    });
  });

  return { stop: async (cancel = false) => {
    task.kill("SIGINT");
    const error = await finished;
    if (cancel) return;
    if (error) throw new Error(`Recording failed (${currentDefaultMic}): ${error}`);
    const stat = await fs.promises.stat("/tmp/knowhow.wav").catch(() => null);
    if (!stat || stat.size <= 44) throw new Error(`No audio recorded from ${currentDefaultMic}`);
  } };
}

async function resolveRecordingInput(saved: string): Promise<string> {
  if (process.platform !== "darwin") return saved;
  try {
    const { stdout } = await promisify(execFile)("/usr/sbin/system_profiler",
      ["SPAudioDataType", "-json"], { timeout: 3000 });
    const groups: { _items?: {
      _name: string; coreaudio_device_input?: number; coreaudio_default_audio_input_device?: string;
    }[] }[] = JSON.parse(stdout).SPAudioDataType;
    const inputs = groups.flatMap(group => group._items ?? []).filter(d => d.coreaudio_device_input > 0);
    if (inputs.some(d => d._name === saved)) return saved;
    return inputs.find(d => d.coreaudio_default_audio_input_device === "spaudio_yes")?._name ?? saved;
  } catch {
    // Discovery failure doesn't establish that the saved device is missing.
    return saved;
  }
}

export async function voiceToText() {
  // Allow user to type commands to exit voice mode or press Enter to record
  const startInput = await ask("Press Enter to Start Recording (or type a command to exit): ", []);
  
  // If user typed anything other than empty string, return it (e.g., /voice, /exit, etc.)
  if (startInput.trim() !== "") {
    return startInput;
  }
  
  const recording = await recordAudio();
  console.log("Recording audio...");
  
  const stopInput = await ask("Press Enter to Stop Recording (or type a command to cancel): ", []);
  await recording.stop(stopInput.trim() !== "");
  console.log("Stopped recording");
  
  // If user typed anything during recording, return it instead of transcribing
  if (stopInput.trim() !== "") {
    return stopInput;
  }
  
  return convertAudioToText("/tmp/knowhow.wav", false);
}

import { exec, spawn } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { execAsync, ask, getLiveInput, setLiveInput } from "./utils";
import { convertToText, convertAudioToText } from "./conversion";
import {
  VOICE_START_PROMPT,
  VOICE_STREAMING_PROMPT,
  VOICE_LEGACY_STOP_PROMPT,
  DEFAULT_SEGMENT_SECONDS,
  ChunkTranscriptionQueue,
  appendTranscript,
  buildSegmentCommand,
  combineSubmitted,
  completedSegments,
  isCommandInput,
  isStreamingEnabled,
} from "./voiceStreaming";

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

/** Resolve the shell command that records the microphone (checks sox / device first). */
async function prepareRecordCommand(): Promise<string> {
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

  const currentDefaultMic = defaultMic || (await ensureDefaultMic());

  const defaultCommand = `sox -t coreaudio "$1" -r 16000 -c 1 /tmp/knowhow.wav`;
  const micCommand = getMicCommand();
  const defaulted = micCommand || defaultCommand;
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


  return recordCommand;
}

// This isn't likely to work for everyone
export async function recordAudio() {
  const recordCommand = await prepareRecordCommand();
  const task = exec(recordCommand);

  return { stop: () => task.kill() };
}

/** Audio shorter than this (header + a few ms) is not worth sending to Whisper. */
const MIN_SEGMENT_BYTES = 2000;
const SEGMENT_POLL_MS = 1000;

async function transcribeSegment(file: string, prompt: string): Promise<string> {
  if (fs.statSync(file).size < MIN_SEGMENT_BYTES) return "";
  const { services } = require("./services") as typeof import("./services");
  const result = await services().Clients.createAudioTranscription("openai", {
    file: fs.readFileSync(file),
    fileName: path.basename(file),
    model: "whisper-1",
    ...(prompt ? { prompt } : {}),
  });
  return result?.text || "";
}

/**
 * Streaming voice input. Records fixed-length segments, transcribes each one as
 * it completes (serially, via the same Whisper backend used for batch
 * transcription) and appends the text to the live input line. Enter sends
 * whatever is shown. Returns null if streaming can't be set up so the caller
 * can fall back to the batch flow.
 */
async function voiceToTextStreaming(): Promise<string | null> {
  let segmentDir: string | undefined;
  let recorder: ReturnType<typeof spawn> | undefined;
  try {
    const recordCommand = await prepareRecordCommand();
    segmentDir = fs.mkdtempSync(path.join(os.tmpdir(), "knowhow-voice-"));
    const segmentCommand = buildSegmentCommand(
      recordCommand,
      segmentDir,
      DEFAULT_SEGMENT_SECONDS
    );
    if (!segmentCommand) {
      fs.rmSync(segmentDir, { recursive: true, force: true });
      return null;
    }
    // `exec` replaces the shell so the signal below reaches sox itself.
    recorder = spawn("sh", ["-c", `exec ${segmentCommand}`], {
      stdio: "ignore",
    });
  } catch (e) {
    console.error("Streaming voice setup failed, falling back:", e);
    if (segmentDir) fs.rmSync(segmentDir, { recursive: true, force: true });
    return null;
  }

  const dir = segmentDir;
  const proc = recorder;
  let recorderExited = false;
  let recorderError: unknown;
  const exited = new Promise<void>((resolve) => {
    proc.on("error", (e) => {
      recorderError = e;
      recorderExited = true;
      resolve();
    });
    proc.on("close", () => {
      recorderExited = true;
      resolve();
    });
  });

  let submitted = false;
  let tail = "";
  const queue = new ChunkTranscriptionQueue(transcribeSegment, (chunk) => {
    if (submitted) {
      tail = appendTranscript(tail, chunk);
    } else {
      setLiveInput(appendTranscript(getLiveInput() ?? "", chunk));
    }
  });

  const listSegments = () =>
    fs
      .readdirSync(dir)
      .sort()
      .map((f) => path.join(dir, f));
  const poll = () => {
    try {
      completedSegments(listSegments(), recorderExited).forEach((f) =>
        queue.push(f)
      );
    } catch {
      // directory may be gone during shutdown
    }
  };
  const timer = setInterval(poll, SEGMENT_POLL_MS);

  try {
    const answer = await ask(VOICE_STREAMING_PROMPT, []);
    submitted = true;
    clearInterval(timer);

    // Stop recording (SIGINT lets sox finalize the last wav), then flush.
    if (!recorderExited) proc.kill("SIGINT");
    await Promise.race([
      exited,
      new Promise<void>((r) => setTimeout(r, 3000)),
    ]);
    // Treat the recorder as finished so the final segment is included.
    recorderExited = true;
    if (!isCommandInput(answer)) {
      poll();
      await queue.drain();
    }

    if (recorderError && !queue.text && !answer.trim()) {
      console.error("Recording failed:", recorderError);
    }
    return combineSubmitted(answer, tail);
  } finally {
    clearInterval(timer);
    if (!recorderExited) proc.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Legacy flow: record everything, then transcribe the whole file once. */
export async function voiceToTextBatch() {
  // Press Enter to record, or type /voice (or any command) to leave voice mode
  const startInput = await ask(VOICE_START_PROMPT, []);

  // If user typed anything other than empty string, return it (e.g., /voice)
  if (startInput.trim() !== "") {
    return startInput;
  }

  const recording = await recordAudio();
  console.log("Recording audio...");

  const stopInput = await ask(VOICE_LEGACY_STOP_PROMPT, []);
  recording.stop();
  console.log("Stopped recording");

  // If user typed anything during recording (e.g. /voice), return it instead
  if (stopInput.trim() !== "") {
    return stopInput;
  }

  return convertAudioToText("/tmp/knowhow.wav", false);
}

export async function voiceToText(): Promise<string> {
  if (isStreamingEnabled(process.env, process.stdout.isTTY)) {
    const streamed = await voiceToTextStreaming();
    if (streamed !== null) return streamed;
  }
  return voiceToTextBatch();
}

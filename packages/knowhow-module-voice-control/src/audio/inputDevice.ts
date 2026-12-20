import { execFile } from "child_process";
import { promisify } from "util";

interface AudioDevice {
  _name: string;
  coreaudio_device_input?: number;
  coreaudio_default_audio_input_device?: string;
}

export function selectInput(saved: string, devices: AudioDevice[]): string {
  const inputs = devices.filter(d => d.coreaudio_device_input > 0 && d._name);
  if (inputs.some(d => d._name === saved)) return saved;
  return inputs.find(d => d.coreaudio_default_audio_input_device === "spaudio_yes")?._name ?? saved;
}

/** Resolve a saved preference for this run only; explicit --device bypasses discovery. */
export async function resolveSavedInput(saved: string): Promise<string> {
  if (process.platform !== "darwin") return saved;
  try {
    const { stdout } = await promisify(execFile)("/usr/sbin/system_profiler", ["SPAudioDataType", "-json"], { timeout: 3000 });
    const groups: { _items: AudioDevice[] }[] = JSON.parse(stdout).SPAudioDataType;
    return selectInput(saved, groups.flatMap(group => group._items ?? []));
  } catch {
    // Discovery failure doesn't prove the saved input is missing. Let SoX try it.
    return saved;
  }
}

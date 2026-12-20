import * as fs from "fs";
import * as path from "path";
import { homeDir } from "./homeDir";
import {
  getHtmlOverlayService,
  HtmlOverlayLayerInput,
  HtmlOverlayLayerRecord,
  HtmlOverlayService,
} from "./htmlOverlay";

export interface SavedOverlayPreset {
  version: 1;
  name: string;
  description?: string;
  savedAt: string;
  layers: HtmlOverlayLayerInput[];
}

export interface OverlayPresetSummary {
  name: string;
  filePath: string;
  description?: string;
  savedAt: string;
  layerCount: number;
  layerIds: string[];
}

export function getOverlaysDir(): string {
  return path.join(homeDir(), ".knowhow", "overlays");
}

export function sanitizePresetName(name: string): string {
  const trimmed = String(name ?? "").trim();
  if (!trimmed) {
    throw new Error("Overlay preset name must not be empty");
  }
  if (
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("..") ||
    trimmed.startsWith(".")
  ) {
    throw new Error(
      `Invalid overlay preset name "${name}": must not contain path separators or leading dots`
    );
  }
  return trimmed;
}

export function getOverlayPresetPath(name: string): string {
  const safeName = sanitizePresetName(name);
  return path.join(getOverlaysDir(), `${safeName}.json`);
}

function toLayerInput(layer: HtmlOverlayLayerRecord | HtmlOverlayLayerInput): HtmlOverlayLayerInput {
  const out: HtmlOverlayLayerInput = { id: layer.id };
  if (layer.html !== undefined) out.html = layer.html;
  if (layer.css !== undefined) out.css = layer.css;
  if (layer.js !== undefined) out.js = layer.js;
  if (layer.scripts !== undefined) out.scripts = layer.scripts;
  if (layer.x !== undefined) out.x = layer.x;
  if (layer.y !== undefined) out.y = layer.y;
  if (layer.width !== undefined) out.width = layer.width;
  if (layer.height !== undefined) out.height = layer.height;
  if (layer.zIndex !== undefined) out.zIndex = layer.zIndex;
  if (layer.interactive !== undefined) out.interactive = layer.interactive;
  return out;
}

export function saveOverlayPreset(
  name: string,
  layers: Array<HtmlOverlayLayerRecord | HtmlOverlayLayerInput>,
  description?: string
): OverlayPresetSummary {
  const safeName = sanitizePresetName(name);
  const dir = getOverlaysDir();
  fs.mkdirSync(dir, { recursive: true });
  const filePath = getOverlayPresetPath(safeName);
  const normalizedLayers = layers.map(toLayerInput);
  const preset: SavedOverlayPreset = {
    version: 1,
    name: safeName,
    ...(description ? { description } : {}),
    savedAt: new Date().toISOString(),
    layers: normalizedLayers,
  };
  fs.writeFileSync(filePath, JSON.stringify(preset, null, 2) + "\n", "utf8");
  return {
    name: safeName,
    filePath,
    description: preset.description,
    savedAt: preset.savedAt,
    layerCount: normalizedLayers.length,
    layerIds: normalizedLayers.map((l) => l.id),
  };
}

export function readOverlayPreset(name: string): SavedOverlayPreset {
  const safeName = sanitizePresetName(name);
  const filePath = getOverlayPresetPath(safeName);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Saved overlay preset "${safeName}" not found at ${filePath}`);
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as SavedOverlayPreset;
  if (!parsed || !Array.isArray(parsed.layers)) {
    throw new Error(`Invalid overlay preset file at ${filePath}: missing layers array`);
  }
  return {
    version: 1,
    name: parsed.name || safeName,
    description: parsed.description,
    savedAt: parsed.savedAt || "",
    layers: parsed.layers.map(toLayerInput),
  };
}

export function listOverlayPresets(): OverlayPresetSummary[] {
  const dir = getOverlaysDir();
  if (!fs.existsSync(dir)) return [];
  const entries = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const results: OverlayPresetSummary[] = [];
  for (const file of entries) {
    const filePath = path.join(dir, file);
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as SavedOverlayPreset;
      const layers = Array.isArray(parsed?.layers) ? parsed.layers : [];
      results.push({
        name: parsed?.name || file.replace(/\.json$/, ""),
        filePath,
        description: parsed?.description,
        savedAt: parsed?.savedAt || "",
        layerCount: layers.length,
        layerIds: layers.map((l) => l.id).filter(Boolean),
      });
    } catch {
      // Skip malformed JSON files rather than breaking list
    }
  }
  return results;
}

export function deleteOverlayPreset(name: string): {
  deleted: boolean;
  name: string;
  filePath: string;
} {
  const safeName = sanitizePresetName(name);
  const filePath = getOverlayPresetPath(safeName);
  if (!fs.existsSync(filePath)) {
    return { deleted: false, name: safeName, filePath };
  }
  fs.unlinkSync(filePath);
  return { deleted: true, name: safeName, filePath };
}

export async function saveCurrentOverlay(
  name: string,
  options?: {
    layerIds?: string[];
    description?: string;
    overlay?: HtmlOverlayService;
  }
): Promise<OverlayPresetSummary> {
  const overlay = options?.overlay ?? getHtmlOverlayService();
  const state = await overlay.getStateAsync();
  let layers = state.layers || [];
  if (options?.layerIds && options.layerIds.length > 0) {
    const wanted = new Set(options.layerIds);
    layers = layers.filter((l) => wanted.has(l.id));
  }
  if (layers.length === 0) {
    throw new Error(
      options?.layerIds?.length
        ? `No active overlay layers matched ids: ${options.layerIds.join(", ")}`
        : "No active overlay layers to save"
    );
  }
  return saveOverlayPreset(name, layers, options?.description);
}

export async function loadOverlayPreset(
  name: string,
  options?: {
    clearFirst?: boolean;
    overlay?: HtmlOverlayService;
  }
): Promise<{
  ok: true;
  name: string;
  clearedFirst: boolean;
  mountedLayerIds: string[];
}> {
  const overlay = options?.overlay ?? getHtmlOverlayService();
  const preset = readOverlayPreset(name);
  if (options?.clearFirst) {
    await overlay.clear();
  }
  const mountedLayerIds: string[] = [];
  for (const layer of preset.layers) {
    await overlay.mountLayer(layer);
    mountedLayerIds.push(layer.id);
  }
  return {
    ok: true,
    name: preset.name,
    clearedFirst: Boolean(options?.clearFirst),
    mountedLayerIds,
  };
}

export async function unloadOverlayPreset(
  name: string,
  options?: {
    overlay?: HtmlOverlayService;
  }
): Promise<{
  ok: true;
  name: string;
  unmountedLayerIds: string[];
}> {
  const overlay = options?.overlay ?? getHtmlOverlayService();
  const preset = readOverlayPreset(name);
  const unmountedLayerIds: string[] = [];
  for (const layer of preset.layers) {
    await overlay.unmountLayer(layer.id);
    unmountedLayerIds.push(layer.id);
  }
  return {
    ok: true,
    name: preset.name,
    unmountedLayerIds,
  };
}

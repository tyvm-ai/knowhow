/**
 * Overlay pack: stateful screen-wide drawing & text annotations.
 * Supports: "say hello on the screen", "make it bigger", "make it red",
 * "move it left", "clear overlay", etc.
 */

import { registerSlotType } from "../grammar/slots";
import type { OverlayPrimitive } from "../hints/types";
import type { VoiceCommandContext } from "../voiceCommands";
import { defineVoicePack } from "./define";

/** Matches arbitrary words up to "on [the] screen" so "say hello world on the screen" works. */
registerSlotType("screenText", {
  match(tokens, index) {
    if (index >= tokens.length) return undefined;
    for (let i = index + 1; i < tokens.length; i++) {
      if (tokens[i] === "on" && tokens[i + 1] === "screen") {
        return { value: tokens.slice(index, i).join(" "), consumed: i - index };
      }
      if (tokens[i] === "on" && tokens[i + 1] === "the" && tokens[i + 2] === "screen") {
        return { value: tokens.slice(index, i).join(" "), consumed: i - index };
      }
    }
    return undefined;
  },
});


export interface OverlayItem {
  id: string;
  kind: "text";
  text: string;
  /** Center X in desktop coordinates */
  cx: number;
  /** Center Y in desktop coordinates */
  cy: number;
  fontSize: number;
  color: string;
}

export interface OverlayPackState {
  items: OverlayItem[];
  lastId: string | null;
  nextId: number;
}

export const NAMED_COLORS: Record<string, string> = {
  red: "#FF3B30",
  blue: "#007AFF",
  green: "#34C759",
  yellow: "#FFD60A",
  orange: "#FF9500",
  purple: "#AF52DE",
  pink: "#FF2D55",
  white: "#FFFFFF",
  black: "#000000",
  cyan: "#32ADE6",
  teal: "#30B0C7",
  gold: "#FFD700",
  magenta: "#FF00FF",
  lime: "#7CFF4F",
  gray: "#8E8E93",
  grey: "#8E8E93",
};

const DEFAULT_FONT_SIZE = 64;
const MIN_FONT_SIZE = 16;
const MAX_FONT_SIZE = 240;
const SCALE_FACTOR = 1.5;
const MOVE_STEP_PX = 140;

export function createOverlayPackState(): OverlayPackState {
  return { items: [], lastId: null, nextId: 1 };
}

export function resolveColor(raw: string): string | null {
  const cleaned = raw
    .toLowerCase()
    .replace(/[.,!?]+$/g, "")
    .trim();
  if (NAMED_COLORS[cleaned]) return NAMED_COLORS[cleaned];
  if (/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(cleaned)) return cleaned.toUpperCase();
  // Try matching the first known color word in the phrase (e.g. "bright red")
  for (const word of cleaned.split(/\s+/)) {
    if (NAMED_COLORS[word]) return NAMED_COLORS[word];
  }
  return null;
}

function normaliseSpokenText(raw: string): string {
  return raw
    .replace(/^[""\u201C](.+?)[""\u201D]$/, "$1")
    .replace(/[.]+$/, "")
    .trim();
}

async function getScreenCenter(ctx: VoiceCommandContext): Promise<{ x: number; y: number }> {
  try {
    const displays = await ctx.services.computer?.getDisplays?.();
    const primary = displays?.find((d) => d.isPrimary) ?? displays?.[0];
    if (primary) {
      const bounds = primary.bounds ?? primary;
      const x = Number(bounds.x ?? 0);
      const y = Number(bounds.y ?? 0);
      const width = Number(bounds.width ?? 1440);
      const height = Number(bounds.height ?? 900);
      if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
        return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
      }
    }
  } catch {
    // Fall back to default center
  }
  return { x: 720, y: 450 };
}

export function toOverlayPrimitives(items: OverlayItem[]): OverlayPrimitive[] {
  return items.map((item) => {
    const approxWidth = item.text.length * item.fontSize * 0.62;
    const x = Math.max(8, Math.round(item.cx - approxWidth / 2));
    const y = Math.max(8, Math.round(item.cy - item.fontSize / 2));
    return {
      kind: "text",
      x,
      y,
      text: item.text,
      fontSize: item.fontSize,
      color: item.color,
    };
  });
}

async function renderState(ctx: VoiceCommandContext, state: OverlayPackState): Promise<void> {
  const computer = ctx.services.computer;
  if (!computer) {
    ctx.log("[voice] overlay: computer service unavailable");
    return;
  }
  if (state.items.length === 0) {
    await computer.clearOverlay();
    return;
  }
  await computer.showOverlay(toOverlayPrimitives(state.items));
}

function getLastItem(state: OverlayPackState): OverlayItem | undefined {
  if (state.lastId) {
    const found = state.items.find((i) => i.id === state.lastId);
    if (found) return found;
  }
  return state.items[state.items.length - 1];
}

export const OVERLAY_PACK = defineVoicePack<OverlayPackState>({
  name: "overlay",
  description: "Draw, resize, recolor, move, and clear text on the desktop overlay",
  prefix: "voice-control.overlay.",
  createState: () => createOverlayPackState(),
  onSessionStop: async ({ services, state }) => {
    state.items = [];
    state.lastId = null;
    await services.computer?.clearOverlay().catch(() => undefined);
  },
  commands: ({ command }) => [
    command({
      name: "write",
      phrase: "write on screen",
      patterns: [
        "say {text:screenText} on the screen",
        "say {text:screenText} on screen",
        "write {text:screenText} on the screen",
        "write {text:screenText} on screen",
        "draw {text:screenText} on the screen",
        "draw {text:screenText} on screen",
        "show {text:screenText} on the screen",
        "show {text:screenText} on screen",
        "put {text:screenText} on the screen",
        "put {text:screenText} on screen",
        "overlay {text:text}",
        "say on the screen {text:text}",
        "say on screen {text:text}",
        "write on the screen {text:text}",
        "write on screen {text:text}",
        "draw on the screen {text:text}",
        "draw on screen {text:text}",
        "show on the screen {text:text}",
        "show on screen {text:text}",
        "put on the screen {text:text}",
        "put on screen {text:text}",
      ],
      description: "Write text on the desktop overlay",
      run: async (ctx) => {
        const raw = String(ctx.slots.text ?? "");
        const text = normaliseSpokenText(raw);
        if (!text) return;
        const center = await getScreenCenter(ctx);
        const id = `overlay-${ctx.state.nextId++}`;
        const item: OverlayItem = {
          id,
          kind: "text",
          text,
          cx: center.x,
          cy: center.y,
          fontSize: DEFAULT_FONT_SIZE,
          color: NAMED_COLORS.white,
        };
        ctx.state.items.push(item);
        ctx.state.lastId = id;
        ctx.log(`[voice] overlay write: "${text}"`);
        await renderState(ctx, ctx.state);
      },
    }),

    command({
      name: "bigger",
      phrase: "make it bigger",
      patterns: ["make it bigger", "make that bigger", "bigger", "larger", "increase size"],
      description: "Make the last overlay item bigger",
      run: async (ctx) => {
        const item = getLastItem(ctx.state);
        if (!item) return;
        item.fontSize = Math.min(MAX_FONT_SIZE, Math.round(item.fontSize * SCALE_FACTOR));
        ctx.log(`[voice] overlay bigger: fontSize=${item.fontSize}`);
        await renderState(ctx, ctx.state);
      },
    }),

    command({
      name: "smaller",
      phrase: "make it smaller",
      patterns: ["make it smaller", "make that smaller", "smaller", "decrease size"],
      description: "Make the last overlay item smaller",
      run: async (ctx) => {
        const item = getLastItem(ctx.state);
        if (!item) return;
        item.fontSize = Math.max(MIN_FONT_SIZE, Math.round(item.fontSize / SCALE_FACTOR));
        ctx.log(`[voice] overlay smaller: fontSize=${item.fontSize}`);
        await renderState(ctx, ctx.state);
      },
    }),

    command({
      name: "color",
      phrase: "make it red",
      patterns: [
        "make it {color:text}",
        "make that {color:text}",
        "change it to {color:text}",
        "color it {color:text}",
        "turn it {color:text}",
      ],
      description: "Change the color of the last overlay item",
      run: async (ctx) => {
        const item = getLastItem(ctx.state);
        if (!item) return;
        const color = resolveColor(String(ctx.slots.color ?? ""));
        if (!color) {
          ctx.log(`[voice] overlay color: unrecognized color "${ctx.slots.color}"`);
          return;
        }
        item.color = color;
        ctx.log(`[voice] overlay color: ${color}`);
        await renderState(ctx, ctx.state);
      },
    }),

    command({
      name: "move",
      phrase: "move it left",
      patterns: [
        "move it {direction:dir}",
        "move overlay {direction:dir}",
        "move it center",
        "center overlay",
      ],
      description: "Move the last overlay item (left, right, up, down, center)",
      run: async (ctx) => {
        const item = getLastItem(ctx.state);
        if (!item) return;
        const dir = String(ctx.slots.direction ?? "center").toLowerCase();
        if (dir === "left") item.cx -= MOVE_STEP_PX;
        else if (dir === "right") item.cx += MOVE_STEP_PX;
        else if (dir === "up") item.cy -= MOVE_STEP_PX;
        else if (dir === "down") item.cy += MOVE_STEP_PX;
        else if (dir === "center" || dir === "centre") {
          const center = await getScreenCenter(ctx);
          item.cx = center.x;
          item.cy = center.y;
        } else {
          return;
        }
        ctx.log(`[voice] overlay move: ${dir} -> (${item.cx}, ${item.cy})`);
        await renderState(ctx, ctx.state);
      },
    }),

    command({
      name: "clear",
      phrase: "clear overlay",
      patterns: [
        "clear overlay",
        "clear the overlay",
        "clear screen",
        "clear the screen",
        "hide overlay",
        "remove overlay",
      ],
      description: "Clear all overlay items from the screen",
      run: async (ctx) => {
        ctx.state.items = [];
        ctx.state.lastId = null;
        ctx.log("[voice] overlay clear");
        await renderState(ctx, ctx.state);
      },
    }),
  ],
});

export default OVERLAY_PACK;

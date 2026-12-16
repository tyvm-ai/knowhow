import { allPacks } from "../src/packs";
import { OVERLAY_PACK } from "../src/packs/overlay";
import { collectVoiceCommands } from "../src/voiceCommands";
import { buildVoiceCommandContext, ModeRouter } from "../src/commandMode";
import type { OverlayPrimitive } from "../src/hints/types";
import { createTestHarness } from "./helpers/services";

describe("OVERLAY_PACK", () => {
  it("is registered in allPacks()", () => {
    expect(allPacks()).toContain(OVERLAY_PACK);
  });

  it("supports the Skydive overlay demo flow: say hello -> make it bigger -> make it red -> move it left -> clear overlay", async () => {
    const { services } = createTestHarness();
    const shown: OverlayPrimitive[][] = [];
    let clearCount = 0;

    services.computer = {
      getDisplays: async () => [{ isPrimary: true, bounds: { x: 0, y: 0, width: 1440, height: 900 } }],
      showOverlay: async (primitives: OverlayPrimitive[]) => {
        shown.push(primitives);
      },
      clearOverlay: async () => {
        clearCount += 1;
      },
    } as any;

    const commands = collectVoiceCommands({
      moduleExtensions: OVERLAY_PACK.extensions.map((extension) => ({ owner: "overlay", extension })),
    });
    const router = new ModeRouter({ commands });

    const dispatch = async (text: string) => {
      const match = router.matchRegisteredWithSlots(text);
      if (!match) {
        throw new Error(`Expected command match for "${text}"`);
      }
      const now = Date.now();
      const ctx = buildVoiceCommandContext({
        phrase: match.command.phrase,
        text,
        spokenAt: now,
        recognizedAt: now,
        slots: match.slots,
        services,
      });
      await match.command.run(ctx);
    };

    // 1. "say hello on the screen"
    await dispatch("say hello on the screen");
    expect(shown).toHaveLength(1);
    expect(shown[0]).toHaveLength(1);
    expect(shown[0][0]).toMatchObject({
      kind: "text",
      text: "hello",
      fontSize: 64,
      color: "#FFFFFF",
    });

    // 2. "make it bigger" (must beat "make it {color:text}")
    await dispatch("make it bigger");
    expect(shown).toHaveLength(2);
    expect(shown[1][0]).toMatchObject({
      kind: "text",
      text: "hello",
      fontSize: 96,
      color: "#FFFFFF",
    });

    // 3. "make it red"
    await dispatch("make it red");
    expect(shown).toHaveLength(3);
    expect(shown[2][0]).toMatchObject({
      kind: "text",
      text: "hello",
      fontSize: 96,
      color: "#FF3B30",
    });

    // 4. "move it left"
    const prevX = shown[2][0].x!;
    await dispatch("move it left");
    expect(shown).toHaveLength(4);
    expect(shown[3][0].x!).toBeLessThan(prevX);

    // 5. "clear overlay"
    await dispatch("clear overlay");
    expect(clearCount).toBe(1);
  });
});

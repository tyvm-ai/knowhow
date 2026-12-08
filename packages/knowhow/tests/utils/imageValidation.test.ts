import {
  inspectImageBuffer,
  inspectImageDataUrl,
  stripImagesFromMessages,
} from "../../src/utils/imageValidation";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64"
);
const ADB_PREFIX = Buffer.from(
  "[Warning] Multiple displays were found, but no display id was specified! Defaulting to the first display found, however this default is not guaranteed to be consistent across captures. A display id should be specified.\n"
);

describe("inspectImageBuffer", () => {
  it("accepts a clean PNG", () => {
    const r = inspectImageBuffer(PNG);
    expect(r.ok).toBe(true);
    if (r.ok === true) expect(r.strippedBytes).toBe(0);
  });

  it("strips adb warning text before the PNG", () => {
    const r = inspectImageBuffer(Buffer.concat([ADB_PREFIX, PNG]));
    expect(r.ok).toBe(true);
    if (r.ok === true) {
      expect(r.kind).toBe("png");
      expect(r.strippedBytes).toBe(ADB_PREFIX.length);
      expect(r.buffer.equals(PNG)).toBe(true);
    }
  });

  it("rejects plain text", () => {
    expect(inspectImageBuffer(Buffer.from("hello, not an image")).ok).toBe(false);
  });
});

describe("inspectImageDataUrl", () => {
  it("relabels a mislabelled mime type", () => {
    const r = inspectImageDataUrl(`data:image/jpeg;base64,${PNG.toString("base64")}`);
    expect(r.ok).toBe(true);
    if (r.ok === true) {
      expect(r.changed).toBe(true);
      expect(r.url.startsWith("data:image/png;base64,")).toBe(true);
    }
  });

  it("passes non-data URLs through", () => {
    expect(inspectImageDataUrl("https://example.com/a.png").ok).toBe("not-data-url");
  });
});

describe("stripImagesFromMessages", () => {
  const url = `data:image/png;base64,${PNG.toString("base64")}`;
  const messages: any[] = [
    { role: "user", content: [{ type: "text", text: "look" }, { type: "image_url", image_url: { url } }] },
    { role: "tool", tool_call_id: "1", content: JSON.stringify({ type: "image_url", image_url: { url } }) },
  ];

  it("replaces only the newest image message by default-newestOnly", () => {
    const r = stripImagesFromMessages(messages, "[Image removed: x]", { newestOnly: true });
    expect(r.changed).toBe(1);
    expect(r.messages[1].content).toBe("[Image removed: x]");
    expect(r.messages[0]).toBe(messages[0]);
  });

  it("replaces every image when asked", () => {
    const r = stripImagesFromMessages(messages, "[Image removed: x]");
    expect(r.changed).toBe(2);
    expect(r.messages[0].content[1]).toEqual({ type: "text", text: "[Image removed: x]" });
    expect(JSON.stringify(r.messages)).not.toContain("data:image");
  });

  it("reports no change when there are no images", () => {
    expect(stripImagesFromMessages([{ role: "user", content: "hi" }], "x").changed).toBe(0);
  });
});

import http from "../../src/utils/http";
import { GenericFireworksClient } from "../../src/clients/fireworks";
import { GenericMetaClient } from "../../src/clients/meta";
import { GenericGroqClient } from "../../src/clients/groq";
import { GenericCerebrasClient } from "../../src/clients/cerebras";
import { HttpClient } from "../../src/clients/http";
import { HttpMediaClient } from "../../src/clients/httpMedia";

jest.mock("../../src/utils/http", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn() },
}));

const get = http.get as jest.MockedFunction<typeof http.get>;
const MEDIA = ["image", "audio", "video", "transcription"] as const;

describe("text-only providers do not report media models", () => {
  beforeEach(() => {
    get.mockReset();
    get.mockResolvedValue({
      data: { data: [{ id: "some-chat-model", object: "model", owned_by: "x" }] },
    } as any);
  });

  test.each(MEDIA)("Fireworks getModels(%s) is empty", async (m) => {
    expect(await new GenericFireworksClient("k").getModels(m)).toEqual([]);
  });

  test("Fireworks still lists completion and embedding models", async () => {
    const c = new GenericFireworksClient("k");
    expect((await c.getModels("completion")).length).toBeGreaterThan(0);
    expect((await c.getModels("embedding")).length).toBeGreaterThan(0);
  });

  test.each(MEDIA)("Meta getModels(%s) is empty and does not probe", async (m) => {
    expect(await new GenericMetaClient("k").getModels(m)).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  test("Meta still lists completion models", async () => {
    const out = await new GenericMetaClient("k").getModels("completion");
    expect(out.map((x: any) => x.id)).toEqual(["some-chat-model"]);
  });

  test.each(MEDIA)("plain HttpClient subclasses (groq, cerebras) return [] for %s", async (m) => {
    expect(await new GenericGroqClient("k").getModels(m)).toEqual([]);
    expect(await new GenericCerebrasClient("k").getModels(m)).toEqual([]);
    expect(await new HttpClient("http://x").getModels(m)).toEqual([]);
    expect(get).not.toHaveBeenCalled();
  });

  test("HttpMediaClient without declared models still probes for media types", async () => {
    const c = new HttpMediaClient("http://x");
    const out = await c.getModels("image");
    expect(out.map((x: any) => x.id)).toEqual(["some-chat-model"]);
  });
});

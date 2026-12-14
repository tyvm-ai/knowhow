import http, {
  HTTP_UNAUTHORIZED_HANDLER,
  RefreshableHeaders,
  summarizeErrorBody,
} from "../../../src/utils/http";

describe("HTTP unauthorized renewal", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("renews and retries a 401 once with the updated headers", async () => {
    const headers: RefreshableHeaders = { Authorization: "Bearer old" };
    const renew = jest.fn(async () => {
      headers.Authorization = "Bearer new";
    });
    Object.defineProperty(headers, HTTP_UNAUTHORIZED_HANDLER, { value: renew });
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(new Response("unauthorized", { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));

    await expect(http.get("https://example.test", { headers })).resolves.toMatchObject({
      data: { ok: true },
    });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenNthCalledWith(
      2,
      "https://example.test",
      expect.objectContaining({ headers: { Authorization: "Bearer new" } })
    );
  });

  it("does not renew or retry a second 401", async () => {
    const headers: RefreshableHeaders = { Authorization: "Bearer old" };
    const renew = jest.fn(async () => undefined);
    Object.defineProperty(headers, HTTP_UNAUTHORIZED_HANDLER, { value: renew });
    global.fetch = jest.fn().mockResolvedValue(new Response("unauthorized", { status: 401 }));

    await expect(http.get("https://example.test", { headers })).rejects.toMatchObject({ status: 401 });
    expect(renew).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});

describe("HTML error body summarization", () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("summarizes HTML error pages using their <title> tag", () => {
    const html = `<!DOCTYPE html><html lang="en" id="facebook"><head><title>Facebook | Error</title></head><body>Sorry</body></html>`;
    expect(summarizeErrorBody(html, "Service Unavailable")).toBe(
      "HTML error page (Facebook | Error)"
    );
  });

  it("falls back to statusText when HTML error page has no <title>", () => {
    const html = `<html><body><h1>502 Bad Gateway</h1></body></html>`;
    expect(summarizeErrorBody(html, "Bad Gateway")).toBe(
      "HTML error page (Bad Gateway)"
    );
  });

  it("leaves plain text and JSON error bodies untouched", () => {
    const json = JSON.stringify({ error: { message: "bad request" } });
    expect(summarizeErrorBody(json)).toBe(json);
    expect(summarizeErrorBody("plain error")).toBe("plain error");
  });

  it("uses the summarized HTML message on HttpError while preserving raw body", async () => {
    const html = `<!DOCTYPE html><html><head><title>Facebook | Error</title></head><body>Down</body></html>`;
    global.fetch = jest
      .fn()
      .mockResolvedValueOnce(new Response(html, { status: 503, statusText: "Service Unavailable" }));

    await expect(http.get("https://api.meta.ai/v1/models")).rejects.toMatchObject({
      status: 503,
      message: "HTTP 503: HTML error page (Facebook | Error)",
      body: { message: html },
    });
  });
});

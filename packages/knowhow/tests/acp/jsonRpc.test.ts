import { PassThrough } from "stream";
import { JsonRpcPeer, JsonRpcError } from "../../src/acp/jsonRpc";

function pair() {
  const aToB = new PassThrough();
  const bToA = new PassThrough();
  const a = new JsonRpcPeer(bToA, aToB);
  const b = new JsonRpcPeer(aToB, bToA);
  return { a, b };
}

describe("JsonRpcPeer", () => {
  it("round-trips requests, notifications and errors both ways", async () => {
    const { a, b } = pair();
    b.onRequest("add", ({ x, y }) => x + y);
    b.onRequest("fail", () => {
      throw new JsonRpcError(-32000, "nope");
    });
    a.onRequest("ping", async () => "pong");
    const notes: any[] = [];
    a.onNotification("session/update", (p) => {
      notes.push(p);
    });
    expect(await a.request("add", { x: 2, y: 3 })).toBe(5);
    await expect(a.request("fail")).rejects.toMatchObject({ code: -32000 });
    await expect(a.request("missing")).rejects.toMatchObject({ code: -32601 });
    expect(await b.request("ping")).toBe("pong");
    b.notify("session/update", { n: 1 });
    await new Promise((r) => setImmediate(r));
    expect(notes).toEqual([{ n: 1 }]);
  });

  it("rejects pending requests on close", async () => {
    // No peer on the other end, so the request can only end via close().
    const a = new JsonRpcPeer(new PassThrough(), new PassThrough());
    const p = a.request("never");
    a.close(new Error("bye"));
    await expect(p).rejects.toThrow("bye");
  });
});

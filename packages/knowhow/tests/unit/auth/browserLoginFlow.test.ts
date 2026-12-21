const mockPost = jest.fn();
const mockGet = jest.fn();
jest.mock("../../../src/utils/http", () => {
  class HttpError extends Error {
    constructor(public status: number, message = "http error") {
      super(message);
    }
  }
  return {
    __esModule: true,
    default: {
      get: (...a: any[]) => mockGet(...a),
      post: (...a: any[]) => mockPost(...a),
      isHttpError: (e: any) => e instanceof HttpError,
    },
    HttpError,
  };
});

const mockStore = jest.fn();
jest.mock("../../../src/auth/jwtStore", () => ({
  storeJwtForApi: (...a: any[]) => mockStore(...a),
}));

const mockOpen = jest.fn();
jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  execFile: (...a: any[]) => {
    mockOpen(...a);
    a[a.length - 1](null);
  },
}));

jest.mock("../../../src/auth/spinner", () => ({
  Spinner: class {
    start() {}
    stop() {}
  },
}));

import { BrowserLoginService } from "../../../src/auth/browserLogin";
import { BrowserLoginError } from "../../../src/auth/errors";
const { HttpError } = jest.requireMock("../../../src/utils/http");

const API = "https://api.knowhow.tyvm.ai";
const SECRET_JWT = "aaa.bbb.ccc-pending";

function fastService(url = API) {
  const svc = new BrowserLoginService(url) as any;
  svc.sleep = () => Promise.resolve();
  svc.deviceConfirmationMaxAttempts = 15;
  return svc as BrowserLoginService;
}

function mockApprovedPendingDevice(browserUrl = "https://knowhow.tyvm.ai/cli/sess1") {
  mockPost.mockImplementation(async (url: string) => {
    if (url.endsWith("/api/cli-login/session")) {
      return { data: { sessionId: "sess1", browserUrl } };
    }
    if (url.endsWith("/redeem")) {
      return { data: { jwt: SECRET_JWT, requiresDeviceConfirmation: true } };
    }
    throw new Error("unexpected " + url);
  });
  mockGet.mockImplementation(async (url: string) => {
    if (url.includes("/status")) return { data: { status: "approved" }, status: 200 };
    throw new Error("unexpected GET " + url);
  });
}

describe("BrowserLoginService device confirmation (CLI-4)", () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockGet.mockReset();
    mockStore.mockReset();
    mockOpen.mockReset();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("does not write the pending JWT to disk while waiting for confirmation", async () => {
    mockApprovedPendingDevice();
    let usersMeCalls = 0;
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes("/status")) return { data: { status: "approved" }, status: 200 };
      usersMeCalls++;
      // storeJwt must not have been called at any point before the 200
      expect(mockStore).not.toHaveBeenCalled();
      if (usersMeCalls < 3) throw new HttpError(403);
      return { status: 200, data: {} };
    });

    await fastService().login();

    expect(usersMeCalls).toBe(3);
    expect(mockStore).toHaveBeenCalledTimes(1);
    expect(mockStore).toHaveBeenCalledWith(SECRET_JWT, API);
  });

  it("stores nothing and fails when the pending token is revoked (401 after retries)", async () => {
    mockApprovedPendingDevice();
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes("/status")) return { data: { status: "approved" }, status: 200 };
      throw new HttpError(401);
    });

    await expect(fastService().login()).rejects.toMatchObject({ code: "TOKEN_EXPIRED" });
    expect(mockStore).not.toHaveBeenCalled();
  });

  it("stores nothing and fails on timeout", async () => {
    mockApprovedPendingDevice();
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes("/status")) return { data: { status: "approved" }, status: 200 };
      throw new HttpError(403);
    });
    const svc = fastService() as any;
    svc.deviceConfirmationMaxAttempts = 3;

    await expect(svc.login()).rejects.toMatchObject({ code: "DEVICE_CONFIRMATION_TIMEOUT" });
    expect(mockStore).not.toHaveBeenCalled();
  });

  it("stores nothing and fails on SIGINT during confirmation, and removes its listener", async () => {
    mockApprovedPendingDevice();
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes("/status")) return { data: { status: "approved" }, status: 200 };
      throw new HttpError(403);
    });
    // Capture our handler instead of emitting a real SIGINT (that would also fire jest's listeners).
    const handlers: Array<(...a: any[]) => void> = [];
    const onceSpy = jest.spyOn(process, "once").mockImplementation(((evt: string, fn: any) => {
      if (evt === "SIGINT") handlers.push(fn);
      return process;
    }) as any);
    const removeSpy = jest.spyOn(process, "removeListener");

    const svc = fastService() as any;
    let ticks = 0;
    svc.sleep = async () => {
      ticks++;
      // the first SIGINT handler registered during device confirmation is the last one pushed
      if (ticks === 12) handlers[handlers.length - 1]();
    };

    await expect(svc.login()).rejects.toMatchObject({ code: "USER_CANCELLED" });
    expect(mockStore).not.toHaveBeenCalled();
    const registered = handlers[handlers.length - 1];
    expect(removeSpy.mock.calls.some(([evt, fn]) => evt === "SIGINT" && fn === registered)).toBe(true);
    onceSpy.mockRestore();
  });

  it("does not leave the token in any log output", async () => {
    mockApprovedPendingDevice();
    mockGet.mockImplementation(async (url: string) => {
      if (url.includes("/status")) return { data: { status: "approved" }, status: 200 };
      return { status: 200, data: {} };
    });
    await fastService().login();
    const logged = (console.log as jest.Mock).mock.calls.flat().join("\n");
    expect(logged).not.toContain(SECRET_JWT);
  });

  it("stores immediately when no device confirmation is needed", async () => {
    mockPost.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/cli-login/session")) {
        return { data: { sessionId: "sess1", browserUrl: "https://knowhow.tyvm.ai/cli/sess1" } };
      }
      return { data: { jwt: SECRET_JWT } };
    });
    mockGet.mockResolvedValue({ data: { status: "approved" }, status: 200 });
    await fastService().login();
    expect(mockStore).toHaveBeenCalledWith(SECRET_JWT, API);
  });

  it("ends the login (does not keep polling) when the session was denied", async () => {
    mockPost.mockResolvedValue({
      data: { sessionId: "sess1", browserUrl: "https://knowhow.tyvm.ai/cli/sess1" },
    });
    mockGet.mockResolvedValue({ data: { status: "denied" }, status: 200 });
    await expect(fastService().login()).rejects.toMatchObject({ code: "AUTH_DENIED" });
    expect(mockGet).toHaveBeenCalledTimes(1);
    expect(mockStore).not.toHaveBeenCalled();
  });

  it("fails fast (does not silently keep polling) when storing the token fails, e.g. wrong vault passphrase", async () => {
    mockPost.mockImplementation(async (url: string) => {
      if (url.endsWith("/api/cli-login/session")) {
        return { data: { sessionId: "sess1", browserUrl: "https://knowhow.tyvm.ai/cli/sess1" } };
      }
      return { data: { jwt: SECRET_JWT } };
    });
    mockGet.mockResolvedValue({ data: { status: "approved" }, status: 200 });
    mockStore.mockRejectedValue(new Error("Wrong passphrase for secrets group 'knowhow'"));
    const err = await fastService().login().catch((e) => e);
    expect(err).toMatchObject({ code: "TOKEN_STORE_FAILED" });
    expect(err.message).toContain("Wrong passphrase");
    expect(err.message).not.toContain(SECRET_JWT);
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("ends the login when the session was already used", async () => {
    mockPost.mockResolvedValue({
      data: { sessionId: "sess1", browserUrl: "https://knowhow.tyvm.ai/cli/sess1" },
    });
    mockGet.mockResolvedValue({ data: { status: "USED" }, status: 200 });
    await expect(fastService().login()).rejects.toMatchObject({ code: "SESSION_USED" });
    expect(mockGet).toHaveBeenCalledTimes(1);
  });
});

describe("BrowserLoginService login URL origin (CLI-7)", () => {
  beforeEach(() => {
    mockPost.mockReset();
    mockGet.mockReset();
    mockStore.mockReset();
    mockOpen.mockReset();
    jest.spyOn(console, "log").mockImplementation(() => undefined);
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it("refuses to open or print a login URL on a foreign origin, and polls nothing", async () => {
    mockApprovedPendingDevice("https://evil.example.com/cli/sess1");
    const err = await fastService().login().catch((e) => e);
    expect(err).toBeInstanceOf(BrowserLoginError);
    expect(err.code).toBe("UNTRUSTED_LOGIN_URL");
    expect(mockOpen).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
    const logged = (console.log as jest.Mock).mock.calls.flat().join("\n");
    expect(logged).not.toContain("evil.example.com");
    expect(mockStore).not.toHaveBeenCalled();
  });

  it("refuses a session id that could escape the status/redeem path", async () => {
    mockPost.mockResolvedValue({
      data: { sessionId: "../../users/me?x=", browserUrl: "https://knowhow.tyvm.ai/cli/x" },
    });
    await expect(fastService().login()).rejects.toMatchObject({ code: "SESSION_CREATE_FAILED" });
    expect(mockOpen).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("opens a trusted URL", async () => {
    mockPost.mockResolvedValue({
      data: { sessionId: "sess1", browserUrl: "https://knowhow.tyvm.ai/cli/sess1" },
    });
    mockGet.mockResolvedValue({ data: { status: "denied" }, status: 200 });
    await fastService().login().catch(() => undefined);
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });

  it("allows a localhost frontend for a local API", async () => {
    mockPost.mockResolvedValue({
      data: { sessionId: "sess1", browserUrl: "http://localhost:3000/cli/sess1" },
    });
    mockGet.mockResolvedValue({ data: { status: "denied" }, status: 200 });
    await fastService("http://localhost:4000").login().catch(() => undefined);
    expect(mockOpen).toHaveBeenCalledTimes(1);
  });
});

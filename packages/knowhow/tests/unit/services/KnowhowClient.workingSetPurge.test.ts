const mockDelete = jest.fn();
const mockPost = jest.fn();

jest.mock("../../../src/utils/http", () => {
  const actual = jest.requireActual("../../../src/utils/http");
  const mockedHttp = {
    delete: (...args: unknown[]) => mockDelete(...args),
    post: (...args: unknown[]) => mockPost(...args),
  };
  return { __esModule: true, ...actual, http: mockedHttp, default: mockedHttp };
});

jest.mock("../../../src/config", () => ({
  getConfigSync: jest.fn().mockReturnValue({ orgId: "org-1", cliIdentityPath: "/tmp/identity" }),
}));

import { KnowhowSimpleClient } from "../../../src/services/KnowhowClient";

describe("KnowhowSimpleClient working-set purge", () => {
  const makeClient = () => {
    const client = new KnowhowSimpleClient("https://api.example.test", "jwt-1");
    // no network / JWT validation in these tests
    jest.spyOn(client, "checkJwt").mockResolvedValue(undefined as never);
    return client;
  };

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it("deleteTaskWorkingSet sends purge=immediate by default", async () => {
    mockDelete.mockResolvedValueOnce({ data: { taskId: "t1", status: "purged", deletedSnapshots: 2 } });
    const res = await makeClient().deleteTaskWorkingSet("t1");
    expect(res).toMatchObject({ status: "purged", deletedSnapshots: 2 });
    const [url, config] = mockDelete.mock.calls[0];
    expect(url).toBe("https://api.example.test/api/task-workspaces/t1/working-set");
    expect(config.params).toEqual({ purge: "immediate" });
  });

  it("deleteTaskWorkingSet can opt out with purge: none (plain delete, grace window)", async () => {
    mockDelete.mockResolvedValueOnce({ data: { taskId: "t1", deletedSnapshots: 1 } });
    await makeClient().deleteTaskWorkingSet("t1", { purge: "none" });
    expect(mockDelete.mock.calls[0][1].params).toBeUndefined();
  });

  it("deleteTaskWorkingSet url-encodes the task id", async () => {
    mockDelete.mockResolvedValueOnce({ data: {} });
    await makeClient().deleteTaskWorkingSet("a/b");
    expect(mockDelete.mock.calls[0][0]).toBe("https://api.example.test/api/task-workspaces/a%2Fb/working-set");
  });

  it("purgeTaskWorkingSets posts the selection and reason to the bulk route", async () => {
    mockPost.mockResolvedValueOnce({ data: { results: [{ taskId: "t1", status: "purged" }], truncated: false } });
    const res = await makeClient().purgeTaskWorkingSets({ taskIds: ["t1"], reason: "secret-exposure" });
    expect(res.results[0].status).toBe("purged");
    const [url, body] = mockPost.mock.calls[0];
    expect(url).toBe("https://api.example.test/api/task-workspaces/working-sets/purge");
    expect(body).toEqual({ taskIds: ["t1"], reason: "secret-exposure" });
  });
});

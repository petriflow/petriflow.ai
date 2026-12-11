import {expect, test, vi} from "vitest";
import {ApiError, createApi} from "../../src/admin-ui/lib/api.js";

function memoryStorage() {
  const map = new Map<string, string>();
  return {getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k), map};
}
const reply = (status: number, body?: unknown) => ({status, ok: status >= 200 && status < 300, text: async () => body === undefined ? "" : JSON.stringify(body)});

function setup(responder: (path: string, init: Record<string, any>) => ReturnType<typeof reply> | Promise<never>) {
  const storage = memoryStorage();
  const onUnauthorized = vi.fn();
  const calls: Array<{path: string; init: Record<string, any>}> = [];
  const api = createApi({
    fetchImpl: (async (path: string, init: Record<string, any>) => { calls.push({path, init}); return responder(path, init); }) as never,
    storage: storage as never, onUnauthorized,
  });
  return {api, storage, onUnauthorized, calls};
}

test("the token is kept in the given storage, sent as a bearer header, and never put in a URL", async () => {
  const {api, storage, calls} = setup(() => reply(200, {ok: true}));
  await api.info();
  expect(calls[0].init.headers.authorization).toBeUndefined();

  api.setToken("secret-token-value");
  expect(storage.map.get("petriflow-admin-token")).toBe("secret-token-value");
  await api.cluster();
  await api.putFlags("?scope=cluster", {tools: {disable: ["x"]}});
  await api.purgeClient("c-0a1b2c3d");
  for (const call of calls.slice(1)) {
    expect(call.init.headers.authorization).toBe("Bearer secret-token-value");
    expect(call.path).not.toContain("secret-token-value");
  }
  api.clearToken();
  expect(storage.map.size).toBe(0);
  await api.info();
  expect(calls.at(-1)!.init.headers.authorization).toBeUndefined();
});

test("a JSON content type goes only with a body, and a body is sent as JSON", async () => {
  const {api, calls} = setup(() => reply(200, {}));
  await api.drain("");
  await api.putMaintenance("", {packaging: true});
  expect(calls[0].init.headers["content-type"]).toBeUndefined();
  expect(calls[0].init.body).toBeUndefined();
  expect(calls[1].init.headers["content-type"]).toBe("application/json");
  expect(calls[1].init.body).toBe(JSON.stringify({packaging: true}));
});

test("paths and methods are the ones of the admin API, with ids encoded", async () => {
  const {api, calls} = setup(() => reply(200, {}));
  await api.drain("?scope=cluster&instance=pod-a");
  await api.resume("");
  await api.restartGroovy("?scope=cluster");
  await api.putLogLevel("", {level: "debug", durationMs: 60000});
  await api.clearLogLevel("?scope=cluster");
  await api.deleteBatch("ab12cd34");
  await api.deleteBatch("../x");
  await api.sweepBatches();
  await api.purgeClient("c-0a1b2c3d&x=1");
  await api.sync();
  expect(calls.map(call => `${call.init.method} ${call.path}`)).toEqual([
    "POST /admin/drain?scope=cluster&instance=pod-a", "POST /admin/resume", "POST /admin/groovy/restart?scope=cluster",
    "PUT /admin/log-level", "DELETE /admin/log-level?scope=cluster", "DELETE /admin/batches/ab12cd34", "DELETE /admin/batches/..%2Fx",
    "POST /admin/batches/sweep", "POST /admin/batches/purge?client=c-0a1b2c3d%26x%3D1", "POST /admin/petriflow/sync",
  ]);
});

test("a 401 forgets the token and tells the app", async () => {
  const {api, storage, onUnauthorized} = setup(() => reply(401, {error: "Unauthorized"}));
  api.setToken("t".repeat(40));
  await expect(api.status()).rejects.toMatchObject({kind: "unauthorized", status: 401});
  expect(storage.map.size).toBe(0);
  expect(onUnauthorized).toHaveBeenCalledTimes(1);
});

test("an error status carries the body for the message, and a failed network is its own kind", async () => {
  const bad = setup(() => reply(409, {status: "error", error: "locked_by_environment"}));
  const error = await bad.api.putFlags("", {}).catch((e: unknown) => e) as ApiError;
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({kind: "http", status: 409, body: {error: "locked_by_environment"}});
  expect(bad.onUnauthorized).not.toHaveBeenCalled();

  const down = setup(() => Promise.reject(new TypeError("fetch failed")));
  await expect(down.api.info()).rejects.toMatchObject({kind: "network", status: 0});
});

test("an answer that is not JSON does not break the client", async () => {
  const {api} = setup(() => ({status: 200, ok: true, text: async () => "<html>proxy page</html>"}));
  await expect(api.info()).resolves.toBeNull();
});

test("an answer whose body cannot be read is a network error, not a crash", async () => {
  const {api} = setup(() => ({status: 200, ok: true, text: async () => { throw new TypeError("terminated"); }}));
  await expect(api.info()).rejects.toMatchObject({kind: "network"});
});

test("without a usable sessionStorage the token is kept in memory", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {configurable: true, get() { throw new Error("blocked"); }});
  try {
    const seen: Array<Record<string, string>> = [];
    const api = createApi({fetchImpl: (async (_path: string, init: Record<string, any>) => { seen.push(init.headers); return reply(200, {}); }) as never});
    api.setToken("t".repeat(40));
    await api.info();
    expect(seen[0].authorization).toBe(`Bearer ${"t".repeat(40)}`);
    api.clearToken();
    await api.info();
    expect(seen[1].authorization).toBeUndefined();
  } finally {
    if (original) Object.defineProperty(globalThis, "sessionStorage", original); else delete (globalThis as Record<string, unknown>).sessionStorage;
  }
});

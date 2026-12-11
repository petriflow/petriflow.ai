import {beforeEach, expect, test, vi} from "vitest";
import {answeringDaemon, createFakeDaemon, spawnFakes} from "../helpers/fake-groovy";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";

function failingSpawn() {
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon();
    // Vitest itself calls the mocked spawn once more after a test; only a service listening for errors gets one.
    queueMicrotask(() => daemon.listenerCount("error") > 0 && daemon.emit("error", new Error("spawn groovy ENOENT")));
    return daemon;
  });
}

beforeEach(() => spawnMock.mockReset());

test("health reports a startable pool as ready before the first start", () => {
  const service = new ActionValidationService({poolSize: 3});
  expect(service.health()).toEqual({ready: true, daemons: 3, healthyDaemons: 0, queueLength: 0});
  expect(spawnMock).not.toHaveBeenCalled();
});

test("warmUp starts every daemon, compiles once on each, and health then counts them as healthy", async () => {
  const requests: Record<string, unknown>[] = [];
  spawnFakes(spawnMock, () => answeringDaemon(request => { requests.push(request); return JSON.stringify({ok: true}); }));
  const service = new ActionValidationService({poolSize: 2});

  await service.warmUp();

  expect(spawnMock).toHaveBeenCalledTimes(2);
  expect(requests).toHaveLength(2);
  expect(requests.every(request => typeof request.source === "string")).toBe(true);
  expect(service.health()).toEqual({ready: true, daemons: 2, healthyDaemons: 2, queueLength: 0});
  service.close();
  expect(service.health().healthyDaemons).toBe(0);
});

test("warmUp does not throw when Groovy cannot start, and health says not ready", async () => {
  failingSpawn();
  const service = new ActionValidationService({poolSize: 2});
  await expect(service.warmUp()).resolves.toBeUndefined();
  expect(service.health()).toEqual({ready: false, daemons: 2, healthyDaemons: 0, queueLength: 0});
  service.close(); // cancels the background retries
});

test("three failed starts in a row make the pool not ready; a start that succeeds makes it ready again", async () => {
  failingSpawn();
  const service = new ActionValidationService({poolSize: 1});
  await service.validate("x = 1").catch(() => undefined);
  await service.validate("x = 1").catch(() => undefined);
  expect(service.health().ready).toBe(true);
  await service.validate("x = 1").catch(() => undefined);
  expect(service.health().ready).toBe(false);

  spawnFakes(spawnMock, () => answeringDaemon());
  await expect(service.validate("x = 1")).resolves.toEqual({valid: true, issues: []});
  expect(service.health().ready).toBe(true);
  service.close();
});

test("a daemon that exits before it is ready counts as a failed start", async () => {
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon();
    queueMicrotask(() => { daemon.emit("spawn"); daemon.emit("exit", 127); });
    return daemon;
  });
  const service = new ActionValidationService({poolSize: 1});
  for (let i = 0; i < 3; i++) await service.validate("x = 1").catch(() => undefined);
  expect(service.health().ready).toBe(false);
  service.close();
});

test("health reports the number of waiting requests", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon()); // never answers
  const service = new ActionValidationService({poolSize: 1});
  const pending = service.validate("x = 1");
  await vi.waitFor(() => expect(service.health().queueLength).toBe(1));
  service.close();
  await expect(pending).rejects.toThrow();
  expect(service.health().queueLength).toBe(0);
});

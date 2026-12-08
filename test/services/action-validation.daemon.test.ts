import {EventEmitter} from "node:events";
import {PassThrough} from "node:stream";
import {beforeEach, expect, test, vi} from "vitest";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/action-validation.service";

type FakeDaemon = EventEmitter & Record<string, any>;

function createFakeDaemon(onRequest?: (request: Record<string, unknown>, daemon: FakeDaemon) => void): FakeDaemon {
  const daemon = new EventEmitter() as FakeDaemon;
  daemon.killed = false;
  daemon.stdout = new PassThrough();
  daemon.stderr = new PassThrough();
  daemon.kill = vi.fn(() => {
    daemon.killed = true;
    queueMicrotask(() => daemon.emit("exit", null));
    return true;
  });
  daemon.stdin = Object.assign(new EventEmitter(), {
    write(line: string) {
      onRequest?.(JSON.parse(line) as Record<string, unknown>, daemon);
      return true;
    },
  });
  return daemon;
}

function prepareFakeDaemon(responseFor: (request: Record<string, unknown>) => string = () => JSON.stringify({ok: true, issues: []})) {
  const requests: Record<string, unknown>[] = [];
  const daemon = createFakeDaemon((request, fake) => {
    requests.push(request);
    queueMicrotask(() => fake.stdout.write(`${responseFor(request)}\n`));
  });
  spawnMock.mockImplementation(() => {
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  return requests;
}

beforeEach(() => spawnMock.mockReset());

test("sends normalized action requests and reuses the spawned daemon", async () => {
  const requests = prepareFakeDaemon();
  const service = new ActionValidationService();

  const result = await service.validate("field: f.fieldId; change field value { \"New Value\" }");

  expect(result).toEqual({valid: true, issues: []});
  expect(requests).toEqual([{source: "Field field = null\n change field value { \"New Value\" }"}]);
  expect(spawnMock).toHaveBeenCalledTimes(1);
  await service.validateWithFunctions("return helper()", [{name: "helper", body: "return 1"}]);
  await service.validateFunction("return 2");
  expect(requests.slice(1)).toEqual([
    {source: "return helper()", functions: [{name: "helper", body: "return 1"}]},
    {function: "return 2"},
  ]);
  expect(spawnMock).toHaveBeenCalledTimes(1);
});

test("rejects a malformed response from the daemon", async () => {
  prepareFakeDaemon(() => "not-json");
  const service = new ActionValidationService();

  await expect(service.validateFunction("return 1"))
    .rejects.toThrow("Invalid response from Groovy validator: not-json");
});

test("rejects instead of hanging when the groovy executable cannot be started", async () => {
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon();
    // Vitest itself calls the mocked spawn once more after the test; only a service listening for errors gets one.
    queueMicrotask(() => daemon.listenerCount("error") > 0 && daemon.emit("error", new Error("spawn groovy ENOENT")));
    return daemon;
  });
  const service = new ActionValidationService();

  await expect(service.validate("x = 1")).rejects.toThrow("spawn groovy ENOENT");
  // The failure is not cached: the next call tries to start the daemon again.
  await expect(service.validate("x = 1")).rejects.toThrow("spawn groovy ENOENT");
  expect(spawnMock).toHaveBeenCalledTimes(2);
});

test("times out a silent daemon, kills it and starts a new one for the next request", async () => {
  let silent = true;
  const requests: Record<string, unknown>[] = [];
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon((request, fake) => {
      requests.push(request);
      if (!silent) queueMicrotask(() => fake.stdout.write(`${JSON.stringify({ok: true})}\n`));
    });
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  const service = new ActionValidationService({timeoutMs: 50});

  await expect(service.validate("x = 1")).rejects.toThrow("timed out");
  expect(spawnMock.mock.results[0].value.kill).toHaveBeenCalled();

  silent = false;
  await expect(service.validate("x = 1")).resolves.toEqual({valid: true, issues: []});
  expect(spawnMock).toHaveBeenCalledTimes(2);
});

test("a timeout fails the other queued requests too, and each is settled exactly once", async () => {
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon();
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  const service = new ActionValidationService({timeoutMs: 50});

  const results = await Promise.allSettled([service.validate("a = 1"), service.validate("b = 2")]);

  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
});

test("refuses new requests when too many are waiting", async () => {
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon();
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  const service = new ActionValidationService({timeoutMs: 1000, maxQueue: 2});

  const waiting = [service.validate("a = 1"), service.validate("b = 2")].map(promise => promise.catch(error => error));
  await new Promise(resolve => setTimeout(resolve, 10));
  await expect(service.validate("c = 3")).rejects.toThrow("busy");

  service.close();
  await Promise.all(waiting);
});

test("decodes a multi-byte character that is split across two output chunks", async () => {
  const message = "Neznáma metóda šľčťž";
  const line = Buffer.from(`${JSON.stringify({ok: false, issues: [{rule: "compile", severity: "error", message}]})}\n`);
  const split = line.indexOf(Buffer.from("á")) + 1;
  const daemon = createFakeDaemon((_request, fake) => {
    queueMicrotask(() => {
      fake.stdout.write(line.subarray(0, split));
      fake.stdout.write(line.subarray(split));
    });
  });
  spawnMock.mockImplementation(() => {
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  const service = new ActionValidationService();

  const result = await service.validate("x = 1");

  expect(result.issues[0].message).toBe(message);
});

test("a write error on the daemon's stdin does not crash the process and fails the request", async () => {
  const daemon = createFakeDaemon();
  spawnMock.mockImplementation(() => {
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  const service = new ActionValidationService();

  const pending = service.validate("x = 1").then(() => new Error("resolved"), (error: Error) => error);
  await new Promise(resolve => setTimeout(resolve, 5));
  daemon.stdin.emit("error", new Error("write EPIPE"));

  expect((await pending).message).toContain("EPIPE");
});

test("close kills the daemon and fails what is waiting", async () => {
  const daemon = createFakeDaemon();
  spawnMock.mockImplementation(() => {
    queueMicrotask(() => daemon.emit("spawn"));
    return daemon;
  });
  const service = new ActionValidationService();

  const pending = service.validate("x = 1").then(() => new Error("resolved"), (error: Error) => error);
  await new Promise(resolve => setTimeout(resolve, 5));
  service.close();

  expect(daemon.kill).toHaveBeenCalled();
  expect((await pending).message).toContain("exited");
});

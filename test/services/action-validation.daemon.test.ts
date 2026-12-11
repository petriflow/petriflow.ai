import {beforeEach, expect, test, vi} from "vitest";
import {answeringDaemon, createFakeDaemon, OK, spawnFakes} from "../helpers/fake-groovy";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";

function prepareFakeDaemon(responseFor: (request: Record<string, unknown>) => string = () => OK) {
  const requests: Record<string, unknown>[] = [];
  spawnFakes(spawnMock, () => createFakeDaemon((request, fake) => {
    requests.push(request);
    queueMicrotask(() => fake.stdout.write(`${responseFor(request)}\n`));
  }));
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
  service.close();
});

test("rejects a malformed response from the daemon as an infrastructure failure", async () => {
  prepareFakeDaemon(() => "not-json");
  const service = new ActionValidationService();

  const error = await service.validateFunction("return 1").catch((e: Error) => e);
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("Invalid response from Groovy validator: not-json");
  // The protocol is not trustworthy any more, so the daemon is replaced, not reused.
  expect(spawnMock.mock.results[0].value.kill).toHaveBeenCalledWith("SIGTERM");
  service.close();
});

test("rejects instead of hanging when the groovy executable cannot be started", async () => {
  spawnMock.mockImplementation(() => {
    const daemon = createFakeDaemon();
    // Vitest itself calls the mocked spawn once more after the test; only a service listening for errors gets one.
    queueMicrotask(() => daemon.listenerCount("error") > 0 && daemon.emit("error", new Error("spawn groovy ENOENT")));
    return daemon;
  });
  const service = new ActionValidationService({poolSize: 1});

  const error = await service.validate("x = 1").catch((e: Error) => e);
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("spawn groovy ENOENT");
  // The failure is not cached: the next call tries to start the daemon again.
  await expect(service.validate("x = 1")).rejects.toThrow("spawn groovy ENOENT");
  expect(spawnMock).toHaveBeenCalledTimes(2);
  service.close(); // cancels the background retry
});

test("times out a silent daemon, kills it and serves the next request from a new one", async () => {
  let silent = true;
  spawnFakes(spawnMock, () => createFakeDaemon((_request, fake) => {
    if (!silent) queueMicrotask(() => fake.stdout.write(`${OK}\n`));
  }));
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 50});

  const error = await service.validate("x = 1").catch((e: Error) => e);
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("timed out");
  expect(spawnMock.mock.results[0].value.kill).toHaveBeenCalledWith("SIGTERM");

  silent = false;
  await expect(service.validate("x = 1")).resolves.toEqual({valid: true, issues: []});
  // One refill after the timeout; the next request used it instead of spawning a third.
  expect(spawnMock).toHaveBeenCalledTimes(2);
  service.close();
});

test("a timeout fails the other requests queued on that daemon, and each is settled exactly once", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 50});

  const results = await Promise.allSettled([service.validate("a = 1"), service.validate("b = 2")]);

  expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
  for (const result of results) {
    expect((result as PromiseRejectedResult).reason).toBeInstanceOf(ValidationUnavailableError);
  }
  service.close();
});

test("refuses new requests when too many are waiting", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({timeoutMs: 1000, maxQueue: 2});

  const waiting = [service.validate("a = 1"), service.validate("b = 2")].map(promise => promise.catch(error => error));
  await new Promise(resolve => setTimeout(resolve, 10));
  const error = await service.validate("c = 3").catch((e: Error) => e);
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("busy");

  service.close();
  await Promise.all(waiting);
});

test("decodes a multi-byte character that is split across two output chunks", async () => {
  const message = "Neznáma metóda šľčťž";
  const line = Buffer.from(`${JSON.stringify({ok: false, issues: [{rule: "compile", severity: "error", message}]})}\n`);
  const split = line.indexOf(Buffer.from("á")) + 1;
  spawnFakes(spawnMock, () => createFakeDaemon((_request, fake) => {
    queueMicrotask(() => {
      fake.stdout.write(line.subarray(0, split));
      fake.stdout.write(line.subarray(split));
    });
  }));
  const service = new ActionValidationService();

  const result = await service.validate("x = 1");

  expect(result.issues[0].message).toBe(message);
  service.close();
});

test("a write error on the daemon's stdin does not crash the process and fails the request", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1});

  const pending = service.validate("x = 1").catch((error: Error) => error) as Promise<Error>;
  await new Promise(resolve => setTimeout(resolve, 5));
  spawnMock.mock.results[0].value.stdin.emit("error", new Error("write EPIPE"));

  const error = await pending;
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect(error.message).toContain("EPIPE");
  service.close();
});

test("close kills the daemon and fails what is waiting", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1});

  const pending = service.validate("x = 1").catch((error: Error) => error) as Promise<Error>;
  await new Promise(resolve => setTimeout(resolve, 5));
  service.close();

  expect(spawnMock.mock.results[0].value.kill).toHaveBeenCalled();
  const error = await pending;
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect(error.message).toContain("exited");
  // Closing is not a restart: nothing was spawned in the background.
  expect(spawnMock).toHaveBeenCalledTimes(1);
});

test("answers keep working for a second concurrent request (answeringDaemon sanity)", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 2});
  const results = await Promise.all([service.validate("a = 1"), service.validate("b = 2")]);
  expect(results).toEqual([{valid: true, issues: []}, {valid: true, issues: []}]);
  service.close();
});

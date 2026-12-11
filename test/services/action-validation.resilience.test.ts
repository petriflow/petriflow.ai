import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {answeringDaemon, createFakeDaemon, OK, spawnFakes} from "../helpers/fake-groovy";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";

const settle = (promise: Promise<unknown>) => promise.then(value => value, (error: Error) => error);
const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));
const services: ActionValidationService[] = [];
const create = (options: ConstructorParameters<typeof ActionValidationService>[0]) => {
  const service = new ActionValidationService(options);
  services.push(service);
  return service;
};

beforeEach(() => spawnMock.mockReset());
afterEach(() => {
  services.splice(0).forEach(service => service.close());
  vi.useRealTimers();
});

/** A daemon whose spawn fails at once, like a missing executable. */
function failToStart(daemon = createFakeDaemon()) {
  queueMicrotask(() => daemon.listenerCount("error") > 0 && daemon.emit("error", new Error("spawn groovy EAGAIN")));
  return daemon;
}

// ---- I2: nesting pre-check ----

test("I2: deeply nested code is answered with an ordinary issue and never reaches a daemon", async () => {
  const service = create({poolSize: 1});
  const bombs = [`def x = ${"[".repeat(30_000)}${"]".repeat(30_000)}`, "if (true) { ".repeat(5000) + "}".repeat(5000), `${"Map<".repeat(8000)}String${">".repeat(8000)} x`];
  for (const bomb of bombs) {
    const result = await service.validate(bomb);
    expect(result.valid).toBe(false);
    expect(result.issues).toEqual([expect.objectContaining({rule: "compile", severity: "error", message: expect.stringMatching(/nested more than \d+ levels/)})]);
  }
  const fn = await service.validateFunction(`{ x -> ${"(".repeat(500)}x${")".repeat(500)} }`);
  expect(fn.valid).toBe(false);
  const withFn = await service.validateWithFunctions("def a = 1", [{name: "deep", body: `{ -> ${"[".repeat(500)}${"]".repeat(500)} }`}]);
  expect(withFn.valid).toBe(false);
  expect(withFn.issues[0].message).toContain('Function "deep"');
  expect(spawnMock).not.toHaveBeenCalled();
});

// ---- I3: a dying daemon fails only its running job ----

test("I3: a timeout fails only the running job; the jobs queued behind it are answered", async () => {
  vi.useFakeTimers();
  const seen: unknown[] = [];
  spawnFakes(spawnMock, index => index === 0 ? createFakeDaemon() : answeringDaemon(request => { seen.push(request.source); return OK; }));
  const service = create({poolSize: 1, timeoutMs: 100});

  const [a, b, c] = [service.validate("a = 1"), service.validate("b = 2"), service.validate("c = 3")].map(settle);
  await vi.advanceTimersByTimeAsync(101);

  expect(await a).toBeInstanceOf(ValidationUnavailableError);
  expect(await b).toEqual({valid: true, issues: []});
  expect(await c).toEqual({valid: true, issues: []});
  expect(seen).toEqual(["b = 2", "c = 3"]);
  expect(service.health().queueLength).toBe(0);
});

test("I3: with two daemons the waiting jobs are answered while the other daemon keeps serving", async () => {
  vi.useFakeTimers();
  spawnFakes(spawnMock, index => index === 0 ? createFakeDaemon() : answeringDaemon());
  const service = create({poolSize: 2, timeoutMs: 100});

  // Least-loaded dispatch: a, c -> daemon 0 (silent); b, d -> daemon 1.
  const jobs = ["a = 1", "b = 2", "c = 3", "d = 4"].map(source => settle(service.validate(source)));
  await vi.advanceTimersByTimeAsync(101);
  const results = await Promise.all(jobs);

  expect(results[0]).toBeInstanceOf(ValidationUnavailableError);
  expect(results.slice(1)).toEqual(Array(3).fill({valid: true, issues: []}));
});

test("I3: a job displaced twice is not displaced forever: the second time it gets the 503", async () => {
  vi.useFakeTimers();
  // Every daemon is silent, so each one times out in turn.
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = create({poolSize: 1, timeoutMs: 100});

  const [a, b, c] = [service.validate("a = 1"), service.validate("b = 2"), service.validate("c = 3")].map(settle);
  await vi.advanceTimersByTimeAsync(101); // a times out; b is running on the new daemon, c waits (displaced once)
  expect(await a).toBeInstanceOf(ValidationUnavailableError);
  await vi.advanceTimersByTimeAsync(101); // b times out; c would be displaced a second time
  expect(await b).toBeInstanceOf(ValidationUnavailableError);
  expect(await c).toBeInstanceOf(ValidationUnavailableError);
  expect(service.health().queueLength).toBe(0);
});

test("I3: an aborted job that was moved is still dropped, not run", async () => {
  vi.useFakeTimers();
  const seen: unknown[] = [];
  spawnMock.mockImplementation(() => {
    const first = spawnMock.mock.calls.length === 1;
    const daemon = first ? createFakeDaemon() : answeringDaemon(request => { seen.push(request.source); return OK; });
    // The replacement stays silent (no ready line), so the moved jobs wait for it.
    if (first) queueMicrotask(() => { daemon.emit("spawn"); daemon.stdout.write(`${JSON.stringify({ready: true})}\n`); });
    return daemon;
  });
  const service = create({poolSize: 1, timeoutMs: 100});
  const controller = new AbortController();
  const a = settle(service.validate("a = 1"));
  const b = settle(service.validate("b = 2", {signal: controller.signal}));
  const c = settle(service.validate("c = 3"));
  await vi.advanceTimersByTimeAsync(101);
  expect(await a).toBeInstanceOf(ValidationUnavailableError);
  expect(service.health().queueLength).toBe(2); // b and c wait for the replacement

  controller.abort();
  expect(((await b) as Error).name).toBe("AbortError");
  expect(service.health().queueLength).toBe(1);
  expect(seen).toEqual([]);
});

// ---- I4: self-healing ----

test("I4: a failed start is retried in the background with a doubling delay capped at 30 s, without any request", async () => {
  vi.useFakeTimers();
  let starts = 0;
  spawnMock.mockImplementation(() => { starts++; return failToStart(); });
  const service = create({poolSize: 1});

  await settle(service.validate("x = 1")); // the only request; everything after is the pool on its own
  expect(starts).toBe(1);
  expect(service.health().ready).toBe(true); // one failure: still startable
  await vi.advanceTimersByTimeAsync(999);
  expect(starts).toBe(1);
  await vi.advanceTimersByTimeAsync(2); // after 1 s
  expect(starts).toBe(2);
  await vi.advanceTimersByTimeAsync(1990);
  expect(starts).toBe(2);
  await vi.advanceTimersByTimeAsync(20); // 2 s later
  expect(starts).toBe(3);
  expect(service.health().ready).toBe(false); // three failures in a row and nothing healthy
  for (const [wait, expected] of [[4001, 4], [8001, 5], [16001, 6], [30001, 7], [30001, 8]]) {
    await vi.advanceTimersByTimeAsync(wait);
    expect(starts).toBe(expected);
  }
});

test("I4: the pool heals itself once a start succeeds, and is ready again without traffic", async () => {
  vi.useFakeTimers();
  let attempt = 0;
  spawnMock.mockImplementation(() => {
    attempt++;
    if (attempt <= 3) return failToStart();
    const daemon = answeringDaemon();
    queueMicrotask(() => { daemon.emit("spawn"); daemon.stdout.write(`${JSON.stringify({ready: true})}\n`); });
    return daemon;
  });
  const service = create({poolSize: 1});
  await settle(service.validate("x = 1"));
  await vi.advanceTimersByTimeAsync(1001 + 2001);
  expect(service.health()).toMatchObject({ready: false, healthyDaemons: 0});

  await vi.advanceTimersByTimeAsync(4001);
  expect(service.health()).toMatchObject({ready: true, healthyDaemons: 1});
  await expect(service.validate("x = 1")).resolves.toEqual({valid: true, issues: []});
});

test("I4: one slot that cannot start does not make the pool unready while another one serves", async () => {
  vi.useFakeTimers();
  let index = 0;
  spawnMock.mockImplementation(() => {
    const mine = index++;
    // Spawn #0 (slot 0) is healthy; every other spawn fails.
    if (mine !== 0) return failToStart();
    const daemon = answeringDaemon();
    queueMicrotask(() => { daemon.emit("spawn"); daemon.stdout.write(`${JSON.stringify({ready: true})}\n`); });
    return daemon;
  });
  const service = create({poolSize: 2});
  await service.warmUp();
  for (let i = 0; i < 5; i++) await vi.advanceTimersByTimeAsync(30_001); // slot 1 fails far more than three times
  expect(service.health()).toMatchObject({ready: true, healthyDaemons: 1});
  // New work goes to the healthy slot, not to the one that keeps failing.
  await expect(Promise.all([service.validate("a = 1"), service.validate("b = 2")])).resolves.toHaveLength(2);
});

test("I4: a request that arrives while a failed slot is backing off starts it at once, and cancels the timer", async () => {
  vi.useFakeTimers();
  let starts = 0;
  spawnMock.mockImplementation(() => {
    starts++;
    if (starts === 1) return failToStart();
    const daemon = answeringDaemon();
    queueMicrotask(() => { daemon.emit("spawn"); daemon.stdout.write(`${JSON.stringify({ready: true})}\n`); });
    return daemon;
  });
  const service = create({poolSize: 1});
  await service.warmUp();
  expect(starts).toBe(1);
  await expect(service.validate("x = 1")).resolves.toEqual({valid: true, issues: []});
  expect(starts).toBe(2);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(starts).toBe(2); // the pending retry did not start a second daemon
});

test("I4: a spawn that throws synchronously is a failed start, not an exception for the caller", async () => {
  spawnMock.mockImplementationOnce(() => { throw new Error("spawn EAGAIN"); });
  const service = create({poolSize: 1});
  const error = await settle(service.validate("x = 1"));
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("EAGAIN");
});

// ---- M6: close() latches ----

test("M6: after close() a late request is rejected and no daemon is started", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = create({poolSize: 1});
  await service.validate("x = 1");
  service.close();
  spawnMock.mockClear();

  const error = await settle(service.validate("y = 2"));
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("closed");
  await service.warmUp();
  expect(spawnMock).not.toHaveBeenCalled();
});

test("M6: close() while a daemon is restarting or backing off leaves no timer that respawns", async () => {
  vi.useFakeTimers();
  let starts = 0;
  spawnMock.mockImplementation(() => { starts++; return failToStart(); });
  const service = create({poolSize: 1});
  await service.warmUp();
  service.close();
  await vi.advanceTimersByTimeAsync(120_000);
  expect(starts).toBe(1);
});

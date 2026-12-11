import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {answeringDaemon, createFakeDaemon, OK, spawnFakes} from "../helpers/fake-groovy";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {isAbortError, ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";

const settle = (promise: Promise<unknown>) => promise.then(value => value, (error: Error) => error);
const tick = (ms = 10) => new Promise(resolve => setTimeout(resolve, ms));

beforeEach(() => spawnMock.mockReset());
afterEach(() => vi.useRealTimers());

test("spawns `groovy` at low CPU priority with the JVM caps and the grape second barrier", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 1});
  await service.validate("x = 1");

  const [command, args, options] = spawnMock.mock.calls[0];
  expect(command).toBe("nice");
  expect(args.slice(0, 3)).toEqual(["-n", "10", "groovy"]);
  expect(args[3]).toMatch(/Validator\.groovy$/);
  const javaOpts: string = options.env.JAVA_OPTS;
  for (const flag of ["-Xmx256m", "-Xss512k", "-XX:MaxMetaspaceSize=192m", "-XX:+ExitOnOutOfMemoryError", "-XX:-UsePerfData", "-Dgroovy.grape.enable=false"]) {
    expect(javaOpts).toContain(flag);
  }
  service.close();
});

test("configured JVM options replace the defaults but grape stays disabled", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 1, javaOpts: "-Xmx64m"});
  await service.validate("x = 1");

  const javaOpts: string = spawnMock.mock.calls[0][2].env.JAVA_OPTS;
  expect(javaOpts).toContain("-Xmx64m");
  expect(javaOpts).not.toContain("-Xmx256m");
  expect(javaOpts).toContain("-Dgroovy.grape.enable=false");
  service.close();
});

test("the daemon does not inherit the server's environment secrets", async () => {
  process.env.VALKEY_PASSWORD = "hunter2";
  try {
    spawnFakes(spawnMock, () => answeringDaemon());
    const service = new ActionValidationService({poolSize: 1});
    await service.validate("x = 1");
    expect(spawnMock.mock.calls[0][2].env.VALKEY_PASSWORD).toBeUndefined();
    expect(spawnMock.mock.calls[0][2].env.PATH).toBe(process.env.PATH);
    service.close();
  } finally {
    delete process.env.VALKEY_PASSWORD;
  }
});

test("falls back to plain groovy when `nice` does not exist", async () => {
  let attempt = 0;
  spawnMock.mockImplementation((command: string) => {
    const daemon = answeringDaemon();
    queueMicrotask(() => {
      if (command === "nice") {
        daemon.emit("error", Object.assign(new Error("spawn nice ENOENT"), {code: "ENOENT"}));
      } else {
        daemon.emit("spawn");
        daemon.stdout.write(`${JSON.stringify({ready: true})}\n`);
      }
    });
    attempt++;
    return daemon;
  });
  const service = new ActionValidationService({poolSize: 1});

  await expect(service.validate("x = 1")).resolves.toEqual({valid: true, issues: []});
  expect(spawnMock.mock.calls.map(call => call[0])).toEqual(["nice", "groovy"]);
  // The decision is remembered, and a missing nice is not a failed start.
  await service.validate("y = 2");
  expect(attempt).toBe(2);
  expect(service.health().ready).toBe(true);
  service.close();
});

test("a timeout sends SIGTERM and then SIGKILL after two seconds when the daemon ignores it", async () => {
  vi.useFakeTimers();
  const daemon = createFakeDaemon();
  daemon.kill = vi.fn(() => true); // ignores signals: never exits
  spawnFakes(spawnMock, () => daemon);
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 1000});

  const pending = settle(service.validate("x = 1"));
  await vi.advanceTimersByTimeAsync(1001);
  expect(((await pending) as Error).message).toContain("timed out");
  expect(daemon.kill).toHaveBeenCalledTimes(1);
  expect(daemon.kill).toHaveBeenLastCalledWith("SIGTERM");

  await vi.advanceTimersByTimeAsync(1998);
  expect(daemon.kill).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(2);
  expect(daemon.kill).toHaveBeenLastCalledWith("SIGKILL");
  service.close();
});

test("a daemon that exits after SIGTERM is not killed again", async () => {
  vi.useFakeTimers();
  const daemons: ReturnType<typeof createFakeDaemon>[] = [];
  spawnFakes(spawnMock, () => daemons[daemons.push(createFakeDaemon()) - 1]);
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 1000});

  const pending = settle(service.validate("x = 1"));
  await vi.advanceTimersByTimeAsync(1001);
  await pending;
  await vi.advanceTimersByTimeAsync(5000);
  expect(daemons[0].kill).toHaveBeenCalledTimes(1);
  service.close();
});

test("a timeout restarts only the daemon that timed out and fails only the job it was running", async () => {
  const daemons: ReturnType<typeof createFakeDaemon>[] = [];
  spawnFakes(spawnMock, index => {
    // Daemon 0 never answers; daemon 1 answers at once.
    const daemon = index === 0 ? createFakeDaemon() : answeringDaemon();
    daemons.push(daemon);
    return daemon;
  });
  const service = new ActionValidationService({poolSize: 2, timeoutMs: 100});

  // Least-loaded dispatch: A -> daemon 0, B -> daemon 1, C -> daemon 0 (behind A).
  const [a, b, c] = [service.validate("a = 1"), service.validate("b = 2"), service.validate("c = 3")].map(settle);

  expect(await b).toEqual({valid: true, issues: []});
  expect(await a).toBeInstanceOf(ValidationUnavailableError);
  // c waited behind the daemon that timed out; it never ran, so it is moved and answered (I3), not failed.
  expect(await c).toEqual({valid: true, issues: []});
  expect(daemons[0].kill).toHaveBeenCalled();
  expect(daemons[1].kill).not.toHaveBeenCalled();
  // The pool carries on: daemon 0 was refilled in the background, daemon 1 is untouched.
  await expect(service.validate("d = 4")).resolves.toEqual({valid: true, issues: []});
  expect(spawnMock).toHaveBeenCalledTimes(3);
  service.close();
});

test("the pool survives the death of one daemon", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 2});
  await Promise.all([service.validate("a = 1"), service.validate("b = 2")]);
  expect(service.health().healthyDaemons).toBe(2);

  spawnMock.mock.results[0].value.emit("exit", 137);

  expect(service.health().healthyDaemons).toBe(1);
  await expect(service.validate("c = 3")).resolves.toEqual({valid: true, issues: []});
  await expect(Promise.all([service.validate("d = 4"), service.validate("e = 5")])).resolves.toHaveLength(2);
  expect(service.health().healthyDaemons).toBe(2);
  service.close();
});

test("a dying daemon fails the jobs on it with an infrastructure error, not a plain Error", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1});
  const pending = settle(service.validate("x = 1"));
  await tick();
  spawnMock.mock.results[0].value.emit("exit", 137);
  const error = await pending;
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("exited");
  service.close();
});

test("package jobs cannot take the capacity reserved for interactive mcp calls", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon()); // never answers, so jobs stay queued
  // maxQueue 10 reserves max(1, 20%) = 2 for mcp, so package may hold 8.
  const service = new ActionValidationService({poolSize: 2, maxQueue: 10, timeoutMs: 60_000});
  const held = Array.from({length: 8}, (_, i) => settle(service.validate(`p${i} = 1`, {source: "package"})));
  await tick();

  const busy = await settle(service.validate("p8 = 1", {source: "package"}));
  expect(busy).toBeInstanceOf(ValidationUnavailableError);
  expect((busy as Error).message).toContain("busy");

  const mcp = [settle(service.validate("m0 = 1", {source: "mcp"})), settle(service.validate("m1 = 1", {source: "mcp"}))];
  await tick();
  expect(service.health().queueLength).toBe(10);
  expect(await settle(service.validate("m2 = 1"))).toBeInstanceOf(ValidationUnavailableError);

  service.close();
  await Promise.all([...held, ...mcp]);
});

test("the package class keeps at least one slot of a tiny queue", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, maxQueue: 1, timeoutMs: 60_000});
  const held = settle(service.validate("a = 1", {source: "package"}));
  await tick();
  expect(service.health().queueLength).toBe(1);
  service.close();
  await held;
});

test("an aborted queued job is dropped before it reaches the daemon", async () => {
  const requests: Record<string, unknown>[] = [];
  const release: Array<() => void> = [];
  spawnFakes(spawnMock, () => createFakeDaemon((request, fake) => {
    requests.push(request);
    release.push(() => fake.stdout.write(`${OK}\n`));
  }));
  const service = new ActionValidationService({poolSize: 1});
  const first = service.validate("first = 1");
  await tick();
  const controller = new AbortController();
  const second = settle(service.validate("second = 2", {signal: controller.signal}));
  const third = service.validate("third = 3");
  await tick();
  expect(service.health().queueLength).toBe(3);

  controller.abort();
  const error = await second;
  expect(isAbortError(error)).toBe(true);
  expect((error as Error).name).toBe("AbortError");
  expect(service.health().queueLength).toBe(2);

  release.shift()!();
  await first;
  await tick();
  release.shift()!();
  await third;
  expect(requests.map(request => request.source)).toEqual(["first = 1", "third = 3"]);
  service.close();
});

test("a signal that is already aborted is rejected without any work", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 1});
  const error = await settle(service.validate("x = 1", {signal: AbortSignal.abort()}));
  expect(isAbortError(error)).toBe(true);
  expect(spawnMock).not.toHaveBeenCalled();
});

test("aborting a running job does not kill the daemon", async () => {
  let answer = () => {};
  spawnFakes(spawnMock, () => createFakeDaemon((_request, fake) => { answer = () => fake.stdout.write(`${OK}\n`); }));
  const service = new ActionValidationService({poolSize: 1});
  const controller = new AbortController();
  const running = service.validate("x = 1", {signal: controller.signal});
  await tick();

  controller.abort();
  expect(spawnMock.mock.results[0].value.kill).not.toHaveBeenCalled();
  answer();
  await expect(running).resolves.toEqual({valid: true, issues: []});
  service.close();
});

test("a daemon that never prints its ready line is killed after the start timeout and counts as a failed start", async () => {
  vi.useFakeTimers();
  spawnFakes(spawnMock, () => createFakeDaemon(), {ready: false});
  const service = new ActionValidationService({poolSize: 1});
  const pending = settle(service.validate("x = 1"));
  await vi.advanceTimersByTimeAsync(31_000);
  const error = await pending;
  expect(error).toBeInstanceOf(ValidationUnavailableError);
  expect((error as Error).message).toContain("did not become ready");
  expect(spawnMock.mock.results[0].value.kill).toHaveBeenCalledWith("SIGTERM");
  service.close();
});

test("the same compile error from the daemon is a normal result, not an infrastructure failure", async () => {
  const issue = {rule: "compile", severity: "error", message: "unexpected token", line: 1};
  spawnFakes(spawnMock, () => answeringDaemon(() => JSON.stringify({ok: false, issues: [issue]})));
  const service = new ActionValidationService({poolSize: 1});
  await expect(service.validate("x = (")).resolves.toEqual({valid: false, issues: [issue]});
  service.close();
});

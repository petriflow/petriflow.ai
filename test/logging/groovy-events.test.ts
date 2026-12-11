import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createFakeDaemon, OK, spawnFakes} from "../helpers/fake-groovy";

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {LogCapture} from "./capture";

let out: LogCapture;
const previous = getLogger();
beforeEach(() => {
  spawnMock.mockReset();
  out = new LogCapture();
  setLogger(createLogger({destination: out, level: "debug"}));
});
afterEach(() => setLogger(previous));

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const answering = () => createFakeDaemon((_request, fake) => queueMicrotask(() => fake.stdout.write(`${OK}\n`)));

test("start and ready are logged per daemon, with no user content", async () => {
  spawnFakes(spawnMock, answering);
  const service = new ActionValidationService({poolSize: 1});
  await service.validate("SECRETCODE = 1");
  expect(out.events("groovy.daemon.start")).toHaveLength(1);
  expect(out.events("groovy.daemon.start")[0]).toMatchObject({level: "info", slot: 0});
  expect(out.events("groovy.daemon.ready")[0]).toMatchObject({level: "info", slot: 0});
  expect(out.events("groovy.daemon.ready")[0].startup_ms).toBeGreaterThanOrEqual(0);
  expect(out.raw.join("\n")).not.toContain("SECRETCODE");
  service.close();
});

test("a job timeout logs groovy.daemon.timeout then groovy.daemon.restart", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 30});
  await service.validate("a = 1").catch(() => undefined);
  const [timeout] = out.events("groovy.daemon.timeout");
  expect(timeout).toMatchObject({level: "warn", slot: 0, timeout_ms: 30});
  expect(out.events("groovy.daemon.restart")).toHaveLength(1);
  service.close();
});

test("a daemon that exits is logged as groovy.daemon.exit with the code", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon((_request, fake) => queueMicrotask(() => fake.emit("exit", 137))));
  const service = new ActionValidationService({poolSize: 1});
  await service.validate("a = 1").catch(() => undefined);
  expect(out.events("groovy.daemon.exit")[0]).toMatchObject({level: "error", slot: 0, code: 137});
  service.close();
});

test("a full queue logs groovy.queue.busy, rate-limited with a suppressed count", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon());
  const service = new ActionValidationService({poolSize: 1, timeoutMs: 5000, maxQueue: 1});
  const first = service.validate("a = 1").catch(() => undefined);
  await tick();
  for (let i = 0; i < 5; i++) await service.validate("b = 2").catch(() => undefined);
  const busy = out.events("groovy.queue.busy");
  expect(busy).toHaveLength(1);
  expect(busy[0]).toMatchObject({level: "warn", pending: 1, max_queue: 1, source: "mcp"});
  service.close();
  await first;
});

test("stderr is truncated, warn only for exceptions, debug otherwise", async () => {
  let daemon: ReturnType<typeof createFakeDaemon> | undefined;
  spawnFakes(spawnMock, () => (daemon = answering()));
  const service = new ActionValidationService({poolSize: 1});
  await service.validate("a = 1");
  daemon!.stderr.write(`java.lang.IllegalStateException: ${"x".repeat(2000)}\n`);
  daemon!.stderr.write("just some chatter\n");
  await tick();
  const [exception, chatter] = out.events("groovy.daemon.stderr");
  expect(exception.level).toBe("warn");
  expect(exception.line.length).toBeLessThanOrEqual(500);
  expect(chatter).toMatchObject({level: "debug", line: "just some chatter"});
  service.close();
});

test("stderr is limited to 20 lines a minute per daemon, then one summary line", async () => {
  let daemon: ReturnType<typeof createFakeDaemon> | undefined;
  spawnFakes(spawnMock, () => (daemon = answering()));
  const service = new ActionValidationService({poolSize: 1});
  await service.validate("a = 1");
  for (let i = 0; i < 100; i++) daemon!.stderr.write(`Exception number ${i}\n`);
  await tick();
  expect(out.events("groovy.daemon.stderr")).toHaveLength(20);
  expect(out.events("groovy.daemon.stderr_suppressed")).toHaveLength(1);
  service.close();
});

test("a protocol error does not echo more than 500 characters of daemon output to the caller", async () => {
  spawnFakes(spawnMock, () => createFakeDaemon((_request, fake) => queueMicrotask(() => fake.stdout.write(`${"y".repeat(5000)}\n`))));
  const service = new ActionValidationService({poolSize: 1});
  const error = await service.validate("a = 1").catch((e: Error) => e);
  expect((error as Error).message.length).toBeLessThan(600);
  service.close();
});

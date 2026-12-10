import {EventEmitter} from "node:events";
import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createShutdown, installProcessHandlers} from "../../src/ts/http/shutdown";

const log = () => ({info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn()});

function setup(options: {closeDelayMs?: number; closeFails?: boolean} = {}) {
  const events: string[] = [];
  const exit = vi.fn((code: number) => { events.push(`exit:${code}`); });
  const readiness = {startDraining: vi.fn(() => { events.push("draining"); })};
  const server = (name: string) => ({
    close: vi.fn(async () => {
      events.push(`close:${name}`);
      await Promise.resolve();
      if (options.closeDelayMs) await new Promise((resolve) => setTimeout(resolve, options.closeDelayMs));
      if (options.closeFails) throw new Error("boom");
      events.push(`closed:${name}`);
    }),
    closeIdleConnections: vi.fn(),
    destroyConnections: vi.fn(() => { events.push(`destroy:${name}`); }),
  });
  const servers = [server("public"), server("internal")];
  const closeServices = vi.fn(() => { events.push("services"); });
  const shutdown = createShutdown({readiness, delayMs: 5000, graceMs: 25000, servers, closeServices, exit, log: log()});
  return {events, exit, readiness, servers, closeServices, shutdown};
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test("marks not-ready immediately, waits the delay, drains, closes services, exits 0", async () => {
  const {events, shutdown, exit} = setup();
  shutdown.signal("SIGTERM");
  expect(events).toEqual(["draining"]);
  await vi.advanceTimersByTimeAsync(4999);
  expect(events).toEqual(["draining"]);
  await vi.advanceTimersByTimeAsync(1);
  expect(events).toEqual(["draining", "close:public", "close:internal", "closed:public", "closed:internal", "services", "exit:0"]);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("a second signal during the delay ends the delay: the drain starts at once, readiness is flipped only once", async () => {
  const {events, shutdown, readiness} = setup();
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(1000);
  shutdown.signal("SIGINT");
  await vi.advanceTimersByTimeAsync(0);
  expect(readiness.startDraining).toHaveBeenCalledTimes(1);
  expect(events.filter((e) => e.startsWith("close:"))).toHaveLength(2);
  expect(events.at(-1)).toBe("exit:0");
  // The abandoned delay timer must not start a second drain.
  await vi.advanceTimersByTimeAsync(10_000);
  expect(events.filter((e) => e.startsWith("close:"))).toHaveLength(2);
});

test("a repeated signal once closing started forces the stop (documented behaviour)", async () => {
  const {events, shutdown} = setup({closeDelayMs: 100_000});
  shutdown.signal("SIGTERM");
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(0);
  expect(events.filter((e) => e.startsWith("close:"))).toHaveLength(2);
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(0);
  expect(events.at(-1)).toBe("exit:1");
});

test("a fatal error during the delay is final: the pending delay timer cannot revive the drain", async () => {
  const {events, shutdown, exit, servers} = setup();
  shutdown.signal("SIGTERM");
  shutdown.fatal("uncaughtException", new Error("x"));
  await vi.advanceTimersByTimeAsync(0);
  expect(exit).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(servers[0].close).not.toHaveBeenCalled();
  expect(events.filter((e) => e.startsWith("close:"))).toHaveLength(0);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("logs shutdown.close_services_timeout when closing the services hits the 2 s cap", async () => {
  const exit = vi.fn();
  const logger = log();
  const shutdown = createShutdown({
    readiness: {startDraining() {}}, delayMs: 0, graceMs: 10_000, servers: [], exit, log: logger,
    closeServices: () => new Promise(() => {}),
  });
  shutdown.fatal("unhandledRejection", new Error("x"));
  await vi.advanceTimersByTimeAsync(2000);
  expect(exit).toHaveBeenCalledWith(1);
  expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({event: "shutdown.close_services_timeout", limitMs: 2000}), expect.any(String));
});

test("a second signal while draining in flight requests forces exit 1", async () => {
  const {events, shutdown, servers, closeServices} = setup({closeDelayMs: 100_000});
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(5000);
  shutdown.signal("SIGINT");
  await vi.advanceTimersByTimeAsync(0);
  expect(servers[0].destroyConnections).toHaveBeenCalled();
  expect(closeServices).toHaveBeenCalled();
  expect(events.at(-1)).toBe("exit:1");
});

test("hard stop after the grace period: connections destroyed, services closed, exit 1", async () => {
  const {events, shutdown, exit} = setup({closeDelayMs: 100_000});
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(5000 + 24999);
  expect(exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(events).toContain("destroy:public");
  expect(events).toContain("services");
  expect(exit).toHaveBeenCalledWith(1);
  // The late completion of close() must not exit a second time.
  await vi.advanceTimersByTimeAsync(200_000);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("a failing close still stops services and exits 1", async () => {
  const {events, shutdown} = setup({closeFails: true});
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(5000);
  expect(events).toContain("services");
  expect(events.at(-1)).toBe("exit:1");
});

test("a fatal error exits 1 without waiting for the delay", async () => {
  const {events, shutdown, exit} = setup();
  shutdown.fatal("uncaughtException", new Error("x"));
  await vi.advanceTimersByTimeAsync(0);
  expect(events).toContain("services");
  expect(exit).toHaveBeenCalledWith(1);
  expect(exit).toHaveBeenCalledTimes(1);
});

test("a stuck service close cannot block the forced exit", async () => {
  const exit = vi.fn();
  const shutdown = createShutdown({
    readiness: {startDraining() {}}, delayMs: 0, graceMs: 10, servers: [], exit, log: log(),
    closeServices: () => new Promise(() => {}),
  });
  shutdown.fatal("unhandledRejection", new Error("x"));
  await vi.advanceTimersByTimeAsync(5000);
  expect(exit).toHaveBeenCalledWith(1);
});

test("installProcessHandlers wires signals and fatal events", () => {
  const proc = new EventEmitter();
  const shutdown = {signal: vi.fn(), fatal: vi.fn()};
  installProcessHandlers(proc as never, shutdown);
  proc.emit("SIGTERM");
  proc.emit("SIGINT");
  const error = new Error("e");
  proc.emit("uncaughtException", error);
  proc.emit("unhandledRejection", error);
  expect(shutdown.signal.mock.calls).toEqual([["SIGTERM"], ["SIGINT"]]);
  expect(shutdown.fatal.mock.calls).toEqual([["uncaughtException", error], ["unhandledRejection", error]]);
});

test("sweeps idle keep-alive connections while closing, and stops once closed", async () => {
  const {servers, shutdown} = setup({closeDelayMs: 1000});
  shutdown.signal("SIGTERM");
  await vi.advanceTimersByTimeAsync(5000);
  expect(servers[0].closeIdleConnections).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(600);
  expect(servers[0].closeIdleConnections).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(10_000);
  const calls = servers[0].closeIdleConnections.mock.calls.length;
  await vi.advanceTimersByTimeAsync(10_000);
  expect(servers[0].closeIdleConnections.mock.calls.length).toBe(calls);
});

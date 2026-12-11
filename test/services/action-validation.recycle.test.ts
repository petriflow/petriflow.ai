import {beforeEach, expect, test, vi} from "vitest";
import {answeringDaemon, createFakeDaemon, OK, spawnFakes, type FakeDaemon} from "../helpers/fake-groovy";

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";

beforeEach(() => spawnMock.mockReset());

const healthy = (service: ActionValidationService, count: number) =>
  vi.waitFor(() => expect(service.health().healthyDaemons).toBe(count));

test("idle daemons are replaced at once and the new ones answer", async () => {
  const daemons: FakeDaemon[] = [];
  spawnFakes(spawnMock, () => {
    const daemon = answeringDaemon();
    daemons.push(daemon);
    return daemon;
  });
  const service = new ActionValidationService({poolSize: 2});
  await service.warmUp();
  expect(spawnMock).toHaveBeenCalledTimes(2);

  expect(service.restartDaemons()).toEqual({restarted: 2, deferred: 0});

  expect(daemons[0].kill).toHaveBeenCalledWith("SIGTERM");
  expect(daemons[1].kill).toHaveBeenCalledWith("SIGTERM");
  expect(spawnMock).toHaveBeenCalledTimes(4);
  await healthy(service, 2);
  await expect(service.validate("x = 1")).resolves.toMatchObject({valid: true});
  expect(service.health().ready).toBe(true);
  service.close();
});

test("a busy daemon finishes its job first and is replaced afterwards; waiting jobs are still answered", async () => {
  const held: Array<() => void> = [];
  const daemons: FakeDaemon[] = [];
  spawnFakes(spawnMock, index => {
    const daemon = index === 0
      ? createFakeDaemon((_request, fake) => { held.push(() => fake.stdout.write(`${OK}\n`)); })
      : answeringDaemon();
    daemons.push(daemon);
    return daemon;
  });
  const service = new ActionValidationService({poolSize: 1});

  const running = service.validate("x = 1");
  await vi.waitFor(() => expect(held).toHaveLength(1));
  const waiting = service.validate("y = 2");

  expect(service.restartDaemons()).toEqual({restarted: 0, deferred: 1});
  expect(daemons[0].kill).not.toHaveBeenCalled();
  expect(spawnMock).toHaveBeenCalledTimes(1);

  held[0]();
  await expect(running).resolves.toMatchObject({valid: true});
  await expect(waiting).resolves.toMatchObject({valid: true});
  expect(daemons[0].kill).toHaveBeenCalledWith("SIGTERM");
  expect(spawnMock).toHaveBeenCalledTimes(2);
  expect(service.health().ready).toBe(true);
  service.close();
});

test("asking again while a slot is already waiting to be replaced does not count it twice", async () => {
  const held: Array<() => void> = [];
  spawnFakes(spawnMock, () => createFakeDaemon((_request, fake) => { held.push(() => fake.stdout.write(`${OK}\n`)); }));
  const service = new ActionValidationService({poolSize: 1});
  const running = service.validate("x = 1");
  await vi.waitFor(() => expect(held).toHaveLength(1));

  expect(service.restartDaemons()).toEqual({restarted: 0, deferred: 1});
  expect(service.restartDaemons()).toEqual({restarted: 0, deferred: 0});

  held[0]();
  await running;
  service.close();
});

test("a pool that never started has nothing to restart and spawns nothing", () => {
  const service = new ActionValidationService({poolSize: 2});
  expect(service.restartDaemons()).toEqual({restarted: 0, deferred: 0});
  expect(spawnMock).not.toHaveBeenCalled();
});

test("a closed pool restarts nothing", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 1});
  await service.warmUp();
  service.close();
  spawnMock.mockClear();
  expect(service.restartDaemons()).toEqual({restarted: 0, deferred: 0});
  expect(spawnMock).not.toHaveBeenCalled();
});

test("restarting is not a fault: the slot's failure count stays zero", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const service = new ActionValidationService({poolSize: 1});
  await service.warmUp();
  for (let round = 0; round < 5; round++) {
    service.restartDaemons();
    await healthy(service, 1);
  }
  // Five recycles would make a pool "not ready" if they counted as failed starts (three in a row do).
  expect(service.health().ready).toBe(true);
  service.close();
});

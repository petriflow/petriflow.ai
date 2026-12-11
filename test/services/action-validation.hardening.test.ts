import {spawnSync} from "node:child_process";
import {afterEach, describe, expect, test} from "vitest";
import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";

// Real JVMs; skipped where Groovy is not installed.
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

describe.skipIf(!hasGroovy)("real Groovy JVM hardening", () => {
  const services: ActionValidationService[] = [];
  const create = (options: ConstructorParameters<typeof ActionValidationService>[0]) => {
    const service = new ActionValidationService(options);
    services.push(service);
    return service;
  };
  afterEach(() => services.splice(0).forEach(service => service.close()));

  test("-Dgroovy.grape.enable=false turns @Grab into a no-op even without the annotation guard", () => {
    // A coordinate that cannot resolve. With grape on, Groovy tries to and fails; with it off it never tries.
    const script = "@Grab('org.example.petriflow:does-not-exist:1.0')\nimport java.util.List\nprintln 'compiled without grabbing'";
    const control = spawnSync("groovy", ["-e", script], {env: {...process.env, JAVA_OPTS: "-Dgroovy.grape.enable=true"}, encoding: "utf8", timeout: 90_000});
    expect(control.stdout + control.stderr).toContain("Error grabbing Grapes");

    const guarded = spawnSync("groovy", ["-e", script], {env: {...process.env, JAVA_OPTS: "-Dgroovy.grape.enable=false"}, encoding: "utf8", timeout: 90_000});
    expect(guarded.stderr).not.toContain("grabbing");
    expect(guarded.stdout).toContain("compiled without grabbing");
  }, 200_000);

  test("a source that exhausts the heap kills only that daemon; the job queued behind it is not failed with it", async () => {
    const service = create({poolSize: 1, timeoutMs: 60_000});
    expect(await service.validate("def warm = 1")).toEqual({valid: true, issues: []});

    // Everything is bound to the one daemon: the bomb runs, the other two wait behind it.
    const bomb = `def big = [${"1,".repeat(6_000_000)}1]`;
    const results = await Promise.allSettled([service.validate(bomb), service.validate("def a = 1"), service.validate("def b = 2")]);

    expect(results[0].status).toBe("rejected");
    expect((results[0] as PromiseRejectedResult).reason).toBeInstanceOf(ValidationUnavailableError);
    expect(((results[0] as PromiseRejectedResult).reason as Error).message).toMatch(/OutOfMemoryError|exited|timed out/);
    // I3: the two that only waited behind the bomb are answered by the replacement daemon.
    expect(results[1]).toEqual({status: "fulfilled", value: {valid: true, issues: []}});
    expect(results[2]).toEqual({status: "fulfilled", value: {valid: true, issues: []}});

    // Replaced in the background: the next request is answered.
    expect(await service.validate("def c = 3")).toEqual({valid: true, issues: []});
    expect(service.health().ready).toBe(true);
  }, 180_000);

  test("with a second daemon, a heap bomb does not disturb requests on the other one", async () => {
    const service = create({poolSize: 2, timeoutMs: 60_000});
    await service.warmUp();
    expect(service.health().healthyDaemons).toBe(2);

    const bomb = service.validate(`def big = [${"1,".repeat(6_000_000)}1]`).catch((error: Error) => error);
    const fine = await service.validate("def ok = 1");
    expect(fine).toEqual({valid: true, issues: []});
    expect(await bomb).toBeInstanceOf(ValidationUnavailableError);
  }, 180_000);

  test("warmUp leaves every daemon ready with the first compile already done", async () => {
    const service = create({poolSize: 2});
    await service.warmUp();
    expect(service.health()).toEqual({ready: true, daemons: 2, healthyDaemons: 2, queueLength: 0});
  }, 120_000);
});

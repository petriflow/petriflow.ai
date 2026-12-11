import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {answeringDaemon, spawnFakes} from "../helpers/fake-groovy";

const {getSchemaXsd} = vi.hoisted(() => ({getSchemaXsd: vi.fn()}));
const spawnMock = vi.hoisted(() => vi.fn());

vi.mock("../../src/ts/services/petriflow/petriflow-data.service", () => ({default: {getSchemaXsd}}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {...actual, spawn: spawnMock};
});

import {ActionValidationService} from "../../src/ts/services/validation/action-validation.service";
import {getControlPlane, LocalControlPlane, setControlPlane} from "../../src/ts/services/admin/admin-state.service";
import {ValidationService} from "../../src/ts/services/validation/validation.service";
import {isValidationUnavailableError, unavailableOutcome} from "../../src/ts/services/validation/validation-errors";

const schema = `
  <xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema">
    <xs:element name="document"><xs:complexType><xs:sequence/></xs:complexType></xs:element>
  </xs:schema>`;

const previousPlane = getControlPlane();
beforeEach(() => {
  getSchemaXsd.mockReset().mockReturnValue(schema);
  spawnMock.mockReset();
  setControlPlane(new LocalControlPlane());
});
afterEach(() => setControlPlane(previousPlane));

test("a rule the operator disabled does not run, the others still do", async () => {
  const service = new ValidationService();
  const noisy = vi.fn(() => [{rule: "noisy", severity: "error" as const, message: "always"}]);
  const quiet = vi.fn(() => []);
  service.registerRules([
    {name: "noisy", description: "always fails", validate: noisy},
    {name: "quiet", description: "never fails", validate: quiet},
  ]);

  expect((await service.validate("<document/>", "1.0.0")).valid).toBe(false);

  await getControlPlane().update({disabledRules: {add: ["noisy"]}});
  noisy.mockClear();
  quiet.mockClear();
  expect((await service.validate("<document/>", "1.0.0")).valid).toBe(true);
  expect(noisy).not.toHaveBeenCalled();
  expect(quiet).toHaveBeenCalledTimes(1);

  await getControlPlane().update({disabledRules: {remove: ["noisy"]}});
  expect((await service.validate("<document/>", "1.0.0")).valid).toBe(false);
});

test("validation maintenance makes validate() refuse with a ValidationUnavailableError, before any work", async () => {
  const service = new ValidationService();
  await getControlPlane().update({maintenance: {validation: true, reason: "JVM upgrade"}});

  const error = await service.validate("<document/>", "1.0.0").catch((e: unknown) => e);

  expect(isValidationUnavailableError(error)).toBe(true);
  expect(error).toMatchObject({retryAfterSeconds: 30});
  expect(unavailableOutcome(error as never)).toBe("disabled");
  expect((error as Error).message).not.toContain("JVM upgrade");
  expect(getSchemaXsd).not.toHaveBeenCalled();
});

test("packaging maintenance alone does not stop validation", async () => {
  const service = new ValidationService();
  await getControlPlane().update({maintenance: {packaging: true}});
  expect((await service.validate("<document/>", "1.0.0")).valid).toBe(true);
});

test("validation maintenance stops the Groovy pool from taking work, without spawning anything", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const pool = new ActionValidationService({poolSize: 1});
  await getControlPlane().update({maintenance: {validation: true}});

  const error = await pool.validate("x = 1").catch((e: unknown) => e);
  expect(isValidationUnavailableError(error)).toBe(true);
  expect(unavailableOutcome(error as never)).toBe("disabled");
  expect(spawnMock).not.toHaveBeenCalled();

  await getControlPlane().update({maintenance: {validation: false}});
  await expect(pool.validate("x = 1")).resolves.toMatchObject({valid: true});
  pool.close();
});

test("validation that was already running finishes: only the entry points are gated, not each action job inside it", async () => {
  spawnFakes(spawnMock, () => answeringDaemon());
  const pool = new ActionValidationService({poolSize: 1});
  await getControlPlane().update({maintenance: {validation: true}});

  await expect(pool.validateWithFunctions("x = 1", [])).resolves.toMatchObject({valid: true});
  await expect(pool.validateFunction("{ -> 1 }")).resolves.toMatchObject({valid: true});
  await expect(pool.validate("x = 1")).rejects.toBeDefined(); // a new single-action request is refused
  pool.close();
});

test("a maintenance deadline that passed lets validation through again", async () => {
  let now = 1_000;
  setControlPlane(new LocalControlPlane({now: () => now}));
  const service = new ValidationService();
  await getControlPlane().update({maintenance: {validation: true, durationMs: 5_000}});
  await expect(service.validate("<document/>", "1.0.0")).rejects.toBeDefined();
  now += 5_000;
  await expect(service.validate("<document/>", "1.0.0")).resolves.toMatchObject({valid: true});
});

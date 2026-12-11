import {beforeEach, expect, test, vi} from "vitest";
import {z} from "zod";

const mocks = vi.hoisted(() => ({validate: vi.fn(), validateProcess: vi.fn()}));

vi.mock("../../src/ts/services/validation/action-validation.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/ts/services/validation/action-validation.service")>(),
  default: {validate: mocks.validate},
}));
vi.mock("../../src/ts/services/validation/validation.service", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../src/ts/services/validation/validation.service")>(),
  default: {validate: mocks.validateProcess},
}));

import validateAction, {schema as actionSchema, outputSchema as actionOutput} from "../../src/ts/tools/validate_action.tool";
import validateProcess, {schema as processSchema, outputSchema as processOutput} from "../../src/ts/tools/validate_process.tool";
import {abortError, ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";
import {getConfig} from "../../src/ts/services/core/config.service";

beforeEach(() => {
  mocks.validate.mockReset();
  mocks.validateProcess.mockReset();
});

const busy = {isError: true, content: [{type: "text", text: "validator busy/unavailable, retry later"}]};

test("validate_action returns a tool error, not an exception, when the validator is unavailable", async () => {
  mocks.validate.mockRejectedValue(new ValidationUnavailableError("Groovy validator is busy; retry later"));
  const result = await validateAction({definition: "x = 1"});
  expect(result).toEqual(busy);
  // The result carries no structuredContent, so the output schema has nothing to reject.
  expect(result).not.toHaveProperty("structuredContent");
});

test("validate_process returns a tool error when validation is unavailable and passes source mcp", async () => {
  mocks.validateProcess.mockRejectedValue(new ValidationUnavailableError("timed out"));
  expect(await validateProcess({version: "latest", xml: "<document/>", appId: undefined})).toEqual(busy);
  expect(mocks.validateProcess).toHaveBeenCalledWith("<document/>", "latest", expect.objectContaining({source: "mcp"}));
});

test("the tools do not hide other failures or an aborted call", async () => {
  mocks.validate.mockRejectedValue(new Error("boom"));
  await expect(validateAction({definition: "x"})).rejects.toThrow("boom");
  mocks.validateProcess.mockRejectedValue(abortError());
  await expect(validateProcess({version: "latest", xml: "<document/>", appId: undefined})).rejects.toMatchObject({name: "AbortError"});
});

test("the normal result still satisfies the output schemas", async () => {
  mocks.validate.mockResolvedValue({valid: true, issues: []});
  const action = await validateAction({definition: "x = 1"});
  expect(z.object(actionOutput).parse((action as any).structuredContent)).toEqual({valid: true, issues: []});

  mocks.validateProcess.mockResolvedValue({valid: false, issues: [{rule: "xsd", severity: "error", message: "m"}]});
  const process = await validateProcess({version: "latest", xml: "<document/>", appId: undefined});
  expect(z.object(processOutput).parse((process as any).structuredContent).valid).toBe(false);
});

test("the input schemas enforce the size limits at the boundary", () => {
  const max = getConfig().groovy.maxActionChars;
  const definition = z.object(actionSchema).shape.definition;
  expect(definition.safeParse("x".repeat(max)).success).toBe(true);
  expect(definition.safeParse("x".repeat(max + 1)).success).toBe(false);

  const xml = z.object(processSchema).shape.xml;
  expect(xml.safeParse("x".repeat(1_048_576)).success).toBe(true);
  expect(xml.safeParse("x".repeat(1_048_577)).success).toBe(false);
});

test("recognises an unavailable-validator error that comes from another module copy", async () => {
  class OtherCopy extends Error { override name = "ValidationUnavailableError"; }
  mocks.validate.mockRejectedValue(new OtherCopy("busy"));
  expect(await validateAction({definition: "x"})).toEqual(busy);
});

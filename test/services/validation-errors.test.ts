import {expect, test} from "vitest";
import {ValidationUnavailableError} from "../../src/ts/services/validation/validation-errors";

test("is a 503 error with a retry hint", () => {
  const error = new ValidationUnavailableError("validator busy");
  expect(error).toBeInstanceOf(Error);
  expect(error.statusCode).toBe(503);
  expect(error.retryAfterSeconds).toBe(5);
  expect(error.message).toBe("validator busy");
  expect(new ValidationUnavailableError("x", 30).retryAfterSeconds).toBe(30);
});

test("abortError is an Error named AbortError and isAbortError recognises it", async () => {
  const {abortError, isAbortError} = await import("../../src/ts/services/validation/validation-errors");
  const error = abortError();
  expect(error).toBeInstanceOf(Error);
  expect(error.name).toBe("AbortError");
  expect(isAbortError(error)).toBe(true);
  expect(isAbortError(new ValidationUnavailableError("x"))).toBe(false);
  expect(isAbortError("AbortError")).toBe(false);
});

test("isValidationUnavailableError also recognises the error from another copy of the module", async () => {
  const {isValidationUnavailableError} = await import("../../src/ts/services/validation/validation-errors");
  expect(isValidationUnavailableError(new ValidationUnavailableError("busy"))).toBe(true);
  // What the xmcp adapter bundle's own copy of the class produces: same name, different class.
  class OtherCopy extends Error { override name = "ValidationUnavailableError"; }
  expect(new OtherCopy("busy") instanceof ValidationUnavailableError).toBe(false);
  expect(isValidationUnavailableError(new OtherCopy("busy"))).toBe(true);
  expect(isValidationUnavailableError(new Error("busy"))).toBe(false);
  expect(isValidationUnavailableError({name: "ValidationUnavailableError"})).toBe(false);
});

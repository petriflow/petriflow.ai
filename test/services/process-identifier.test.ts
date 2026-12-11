import {expect, test} from "vitest";
import {
  classifyProcessIdentifier,
  isValidSegment,
  parseProcessIdentifier,
} from "../../src/ts/services/core/process-identifier";

test("parses a scoped process identifier", () => {
  expect(parseProcessIdentifier("Objednavky/user_ASK")).toEqual({
    appId: "Objednavky",
    processId: "user_ASK",
  });
  expect(parseProcessIdentifier("my-app.v2/leave-request")).toEqual({
    appId: "my-app.v2",
    processId: "leave-request",
  });
  expect(parseProcessIdentifier("app/new_model-5")).toEqual({
    appId: "app",
    processId: "new_model-5",
  });
});

test("rejects malformed scoped process identifiers", () => {
  for (const value of ["invoice", "", "/user_ASK", "Objednavky/", "a/b/c", "-app/process", "app/process name"]) {
    expect(parseProcessIdentifier(value), value).toBeNull();
  }
});

test("accepts safe plain identifiers and application ids as safe segments", () => {
  expect(isValidSegment("invoice")).toBe(true);
  expect(isValidSegment("new_model-5")).toBe(true);
  expect(isValidSegment("2invoice")).toBe(true);
  expect(isValidSegment("")).toBe(false);
  expect(isValidSegment("_invoice")).toBe(false);
  expect(isValidSegment("with/slash")).toBe(false);
  expect(isValidSegment("with space")).toBe(false);
});

test("rejects segments that are unsafe as folder names", () => {
  for (const value of ["-app", "app/sub", "app name", "..", "../app", "app\\sub"]) {
    expect(isValidSegment(value), value).toBe(false);
  }
  expect(isValidSegment("my-app.v2")).toBe(true);
});

test("classifies plain and scoped identifiers", () => {
  expect(classifyProcessIdentifier("invoice")).toEqual({kind: "plain", processId: "invoice"});
  expect(classifyProcessIdentifier("new_model-5")).toEqual({kind: "plain", processId: "new_model-5"});
  expect(classifyProcessIdentifier("Objednavky/user_ASK")).toEqual({
    kind: "scoped",
    appId: "Objednavky",
    processId: "user_ASK",
  });
  expect(classifyProcessIdentifier("a/b/c")).toBeNull();
  expect(classifyProcessIdentifier("with space")).toBeNull();
});

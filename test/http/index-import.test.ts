import {expect, test} from "vitest";

test("importing the entry module does not start servers or install process handlers", async () => {
  const before = {term: process.listenerCount("SIGTERM"), fatal: process.listenerCount("uncaughtException")};
  await import("../../src/ts/index");
  expect(process.listenerCount("SIGTERM")).toBe(before.term);
  expect(process.listenerCount("uncaughtException")).toBe(before.fatal);
});

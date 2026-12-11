import {expect, test} from "vitest";
import {batchRef, clientRef, isBatchRef, isClientRef} from "../../src/ts/services/admin/batch-fingerprint";

const ID = "3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b";

test("references are deterministic and have the documented shape", () => {
  expect(batchRef(ID)).toBe(batchRef(ID));
  expect(batchRef(ID)).toMatch(/^[0-9a-f]{8}$/);
  expect(clientRef("203.0.113.9")).toMatch(/^c-[0-9a-f]{8}$/);
  expect(clientRef("203.0.113.9")).toBe(clientRef("203.0.113.9"));
});

test("different inputs give different references", () => {
  expect(batchRef(ID)).not.toBe(batchRef("3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6c"));
  expect(clientRef("203.0.113.9")).not.toBe(clientRef("203.0.113.10"));
});

test("a reference does not reveal any part of the id it was made from", () => {
  // A hash, not a prefix or slice of the id: the id is a bearer capability and must not be recoverable from the reference.
  const ref = batchRef(ID);
  expect(ID.replace(/-/g, "")).not.toContain(ref);
  expect(ID.replace(/-/g, "").startsWith(ref)).toBe(false);
});

test("validators accept exactly the produced shapes", () => {
  expect(isBatchRef(batchRef(ID))).toBe(true);
  expect(isClientRef(clientRef("1.2.3.4"))).toBe(true);
  for (const bad of ["", "ABCDEF12", "abcdef1", "abcdef123", "../abcde", "abcdef1g", "c-abcdef12", " abcdef12", "abcdef12\n"]) {
    expect(isBatchRef(bad), JSON.stringify(bad)).toBe(false);
  }
  for (const bad of ["", "abcdef12", "c-ABCDEF12", "c-abcdef1", "c-abcdef123", "c-abcdef12\n", "x-abcdef12", "c-../abcde"]) {
    expect(isClientRef(bad), JSON.stringify(bad)).toBe(false);
  }
});

import {expect, test} from "vitest";
import {describePackageBatchStoreContract} from "./package-batch-store.contract";
import {isValidBatchId, MemoryBatchStore} from "../../src/ts/services/packaging/package-batch.service";

describePackageBatchStoreContract("memory", async ({limits, now, createId}) => ({
  store: new MemoryBatchStore(limits, {now, createId}),
}));

test("batch ids are strict lowercase UUIDs, not any 36 characters of [0-9a-f-]", () => {
  expect(isValidBatchId("00000000-0000-4000-8000-000000000001")).toBe(true);
  expect(isValidBatchId(crypto.randomUUID())).toBe(true);
  for (const bad of [
    "-".repeat(36), "0".repeat(36), "0000000000000000000000000000000000--", "0000000-00000-4000-8000-0000000000001",
    "00000000-0000-4000-8000-00000000000G", "00000000-0000-4000-8000-00000000000A", "00000000-0000-4000-8000-000000000001\n",
    "00000000-0000-4000-8000-0000000000011", "",
  ]) {
    expect(isValidBatchId(bad), JSON.stringify(bad)).toBe(false);
  }
});

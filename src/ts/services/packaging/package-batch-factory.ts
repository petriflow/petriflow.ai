import type {Config} from "../core/config.service";
import {FilesystemBatchStore} from "./package-batch-filesystem.service";
import {
  batchLimitsFromConfig,
  MemoryBatchStore,
  type PackageBatchLimits,
  type PackageBatchStore,
} from "./package-batch.service";

/**
 * Builds the store `config.packaging.batchStore` names (`auto` was resolved by the config: Valkey when configured,
 * otherwise the filesystem; memory only when chosen explicitly).
 */
export async function createBatchStore(
  config: Pick<Config, "packaging" | "valkey">,
  limits: PackageBatchLimits = batchLimitsFromConfig(config.packaging),
): Promise<PackageBatchStore> {
  switch (config.packaging.batchStore) {
    case "memory":
      return new MemoryBatchStore(limits);
    case "valkey": {
      // Dynamic import: the Valkey client (a native module) is never loaded unless it is used.
      const {createValkeyBatchStore} = await import("./package-batch-valkey.service.js");
      return createValkeyBatchStore(config.valkey, limits);
    }
    default:
      return new FilesystemBatchStore(config.packaging.batchDir, limits);
  }
}

import type {PackageBatchStore} from "./package-batch.service";
import {getSingleton} from "../core/singleton-registry.service";

/**
 * How the admin API reaches the packaging batch store. The public listener owns the store (it is created on the first
 * batch request, so a slow or absent Valkey never delays startup); the packaging routes publish this handle when they
 * are registered, and the admin routes on the internal listener use it.
 */
export interface PackagingHandle {
  /** The store, created on first use; rejects with a PackageError when it cannot be reached. */
  getStore(): Promise<PackageBatchStore>;
  /** The store if it has been created (or is being created), otherwise undefined: never starts one. For polled endpoints. */
  peekStore(): Promise<PackageBatchStore | undefined>;
}

const holder = getSingleton<{current?: PackagingHandle}>("netgrif.petriflow.ai/packaging-handle", () => ({}));

export function setPackagingHandle(handle: PackagingHandle): void {
  holder.current = handle;
}

export function getPackagingHandle(): PackagingHandle | undefined {
  return holder.current;
}

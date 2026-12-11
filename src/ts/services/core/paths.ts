import fs from "node:fs";
import path from "node:path";

/** Nearest ancestor of `from` that holds package.json: the repository root in development, /app in the image. */
export function findAppRoot(from: string): string {
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    if (path.dirname(dir) === dir) throw new Error(`package.json not found above ${from}`);
  }
}

type PathEnv = {APP_ROOT?: string; PETRIFLOW_STORAGE_DIR?: string; PETRIFLOW_CACHE_FILE?: string};

/** Assets are used in place (src/groovy, src/public, src/admin-ui, src/petriflow/snapshot); only storage and cache are writable. */
export function resolvePaths(env: PathEnv = process.env, from = __dirname) {
  const appRoot = env.APP_ROOT?.trim() || findAppRoot(from);
  return {
    appRoot,
    groovyDir: path.join(appRoot, "src/groovy"),
    publicDir: path.join(appRoot, "src/public"),
    // Not under src/public: the public listener serves that folder whole, the admin UI belongs to the internal listener only.
    adminUiDir: path.join(appRoot, "src/admin-ui"),
    snapshotDir: path.join(appRoot, "src/petriflow/snapshot"),
    // path.resolve: StorageService compares resolved paths against this base, so a relative value must not survive.
    storageDir: path.resolve(env.PETRIFLOW_STORAGE_DIR?.trim() || path.join(appRoot, "storage")),
    cacheFile: path.resolve(env.PETRIFLOW_CACHE_FILE?.trim() || path.join(appRoot, "cache.json")),
  };
}

export type AppPaths = ReturnType<typeof resolvePaths>;

export const paths: AppPaths = resolvePaths();

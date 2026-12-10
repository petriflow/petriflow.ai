import path from "node:path";
import * as fs from "node:fs";
import {getLogger} from "./logger.service";
import {getSingleton} from "./singleton-registry.service";
import {paths} from "./paths";

const DATA_CACHE = paths.cacheFile;

/**
 * Service that provides a simple persistent key-value cache backed by a file on disk.
 *
 * Data entries are stored as JSON in a single file ({@link DATA_CACHE}). The cache only holds
 * values that can be fetched again, so a damaged file is ignored instead of stopping the server.
 */
export class CacheService {

  private readonly _cache: { [key: string]: any };
  private readonly cacheFile: string;

  constructor(cacheFile = DATA_CACHE) {
    this.cacheFile = cacheFile;
    this._cache = {};
    try {
      const stored: unknown = JSON.parse(fs.readFileSync(this.cacheFile, "utf-8"));
      if (stored && typeof stored === "object" && !Array.isArray(stored)) this._cache = stored;
    } catch (error) {
      // A missing file is the normal first start; anything else is a damaged file and is dropped.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        getLogger().warn({event: "cache.unreadable", err: error, file: this.cacheFile}, "Ignoring unreadable cache file");
      }
    }
  }

  /**
   * Returns a summary of the current cache state.
   *
   * @returns an object containing the number of data entries and the list of data keys currently present in the cache
   */
  status() {
    return {
      dataCount: Object.keys(this._cache).length,
      dataKeys: Object.keys(this._cache)
    };
  }

  /**
   * Retrieves a data entry stored under the given key.
   *
   * @param key the cache key to look up
   * @returns the stored value, or {@code undefined} if no entry exists for the key
   */
  get(key: string): any {
    return this._cache[key];
  }

  /**
   * Stores a value under the given key, persisting the cache to disk.
   *
   * @param key the cache key under which the value is stored
   * @param value the value to store
   */
  set(key: string, value: any): void {
    this._cache[key] = value;
    this.save();
  }

  /**
   * Removes the data entry stored under the given key, persisting the cache to disk.
   *
   * @param key the cache key whose entry should be removed
   */
  delete(key: string): void {
    delete this._cache[key];
    this.save();
  }

  /** Writes through a temporary file, so a crash cannot leave a half-written cache behind. */
  private save(): void {
    const temporaryFile = `${this.cacheFile}.tmp`;
    fs.writeFileSync(temporaryFile, JSON.stringify(this._cache));
    fs.renameSync(temporaryFile, this.cacheFile);
  }

}

const cache = getSingleton("netgrif.petriflow.ai/cache", () => new CacheService());
export default cache;

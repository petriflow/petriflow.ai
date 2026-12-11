import {unzipSync} from "fflate";
import {rcompare, valid} from "semver";
import storage, {StorageService} from "./storage.service";
import cache, {type CacheService} from "./cache.service";
import {getLogger} from "../core/logger.service";
import {validateReleaseFiles} from "./release-files.service";
import {getSingleton} from "../core/singleton-registry.service";

const RELEASES_URL = "https://api.github.com/repos/petriflow/petriflow/releases";

export interface PetriflowVersion {
  version: string;
  releaseDate: string;
  prerelease: boolean;
  latest: boolean;
}

export interface FailedRelease {
  version: string;
  message: string;
}

export interface SyncReport {
  discoveredVersions: number;
  downloadedVersions: string[];
  alreadyInstalledVersions: string[];
  failedVersions: FailedRelease[];
}

interface ReleaseAsset {
  name: string;
  browser_download_url: string;
}

interface GitHubRelease {
  tag_name: string;
  draft: boolean;
  prerelease: boolean;
  published_at?: string | null;
  created_at?: string | null;
  assets: ReleaseAsset[];
}

/** What the admin API shows about the latest synchronization run of this process. */
export interface SyncRun {
  /** ISO time the run ended. */
  at: string;
  status: "synchronized" | "partial" | "failed";
  /** Absent when the run itself failed. */
  report?: SyncReport;
  /** Message of the failure; absent unless `status` is `failed`. */
  error?: string;
}

type CacheStore = Pick<CacheService, "get" | "set">;

interface ReleaseSyncOptions {
  fetcher?: typeof fetch;
  storage?: StorageService;
  cache?: CacheStore;
  /** Limit for each request to GitHub, body included. Default 30 s. */
  timeoutMs?: number;
  /** Largest release archive that is downloaded. Default 50 MiB. */
  maxAssetBytes?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_ASSET_BYTES = 50 * 1024 * 1024;

/** The body of a response, refused as soon as it is known to be larger than `max` (declared or while reading). */
async function readLimited(response: Response, max: number, name: string): Promise<Uint8Array> {
  const tooLarge = () => new Error(`${name} is larger than ${max} bytes`);
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw tooLarge();
  if (!response.body) return new Uint8Array(await response.arrayBuffer());

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let next = await reader.read(); !next.done; next = await reader.read()) {
    total += next.value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(next.value);
  }
  return Buffer.concat(chunks);
}

export class ReleaseSyncService {
  private readonly fetcher: typeof fetch;
  private readonly storage: StorageService;
  private readonly cache: CacheStore;
  private readonly timeoutMs: number;
  private readonly maxAssetBytes: number;
  private inFlight: Promise<SyncReport> | null = null;
  private last: SyncRun | undefined;

  constructor(options: ReleaseSyncOptions = {}) {
    this.fetcher = options.fetcher ?? fetch;
    this.storage = options.storage ?? storage;
    this.cache = options.cache ?? cache;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAssetBytes = options.maxAssetBytes ?? DEFAULT_MAX_ASSET_BYTES;
  }

  /** Synchronizes release metadata and installs all missing published assets. */
  sync(): Promise<SyncReport> {
    if (!this.inFlight) {
      this.inFlight = this.syncReleases().then(report => {
        this.last = {at: new Date().toISOString(), status: report.failedVersions.length > 0 ? "partial" : "synchronized", report};
        return report;
      }, (error: unknown) => {
        this.last = {at: new Date().toISOString(), status: "failed", error: error instanceof Error ? error.message : String(error)};
        throw error;
      }).finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  /** The most recent run in this process, or undefined when none has finished yet. */
  lastRun(): SyncRun | undefined {
    return this.last && {...this.last};
  }

  listVersions(): PetriflowVersion[] {
    const versions = this.cache.get("versions");
    return Array.isArray(versions) ? versions as PetriflowVersion[] : [];
  }

  getLatestVersion(): string {
    const version = this.cache.get("latestVersion");
    if (typeof version !== "string" || !version) {
      throw new Error("Latest version not found. Run release synchronization first.");
    }
    return version;
  }

  private async syncReleases(): Promise<SyncReport> {
    const releases = await this.fetchReleases();
    const versions = this.toVersions(releases);
    this.cache.set("versions", versions);
    this.cache.set("latestVersion", versions.find((version) => version.latest)?.version ?? null);

    const report: SyncReport = {
      discoveredVersions: versions.length,
      downloadedVersions: [],
      alreadyInstalledVersions: [],
      failedVersions: [],
    };
    const seen = new Set<string>();

    for (const release of releases) {
      if (release.draft) continue;
      const version = release.tag_name.replace(/^v/, "");
      if (seen.has(version)) continue;
      seen.add(version);

      if (!valid(version)) {
        report.failedVersions.push({version, message: `Invalid SemVer release tag: ${release.tag_name}`});
        continue;
      }
      if (this.storage.hasVersion(version)) {
        report.alreadyInstalledVersions.push(version);
        continue;
      }

      try {
        const installed = await this.installRelease(release, version);
        if (installed) report.downloadedVersions.push(version);
        else report.alreadyInstalledVersions.push(version);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        report.failedVersions.push({version, message});
        getLogger().warn({event: "release.install_failed", version, reason: message.slice(0, 500)}, "Failed to install a Petriflow release");
      }
    }

    getLogger().info({
      event: "release.sync_completed",
      discoveredVersions: report.discoveredVersions,
      downloadedVersions: report.downloadedVersions,
      alreadyInstalledVersions: report.alreadyInstalledVersions,
      failedVersions: report.failedVersions,
    }, "Petriflow release synchronization complete");
    return report;
  }

  private async fetchReleases(): Promise<GitHubRelease[]> {
    const releases: GitHubRelease[] = [];
    for (let page = 1; ; page++) {
      const response = await this.fetcher(`${RELEASES_URL}?per_page=100&page=${page}`, {
        headers: {
          accept: "application/vnd.github+json",
          "user-agent": "petriflow.ai",
        },
        // Without a limit a GitHub that accepts the connection and never answers would stall startup (the first
        // synchronization runs before the server listens) and every later synchronization behind it.
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`Failed to fetch Petriflow releases: ${response.status} ${response.statusText}`);
      }

      const batch: unknown = await response.json();
      if (!Array.isArray(batch)) {
        throw new Error("Invalid response while fetching Petriflow releases");
      }
      releases.push(...batch as GitHubRelease[]);
      if (batch.length < 100) return releases;
    }
  }

  private toVersions(releases: GitHubRelease[]): PetriflowVersion[] {
    const latest = releases
      .filter((release) => !release.prerelease && !release.draft)
      .map((release) => release.tag_name.replace(/^v/, ""))
      .filter((version) => valid(version) !== null)
      .sort(rcompare)[0] ?? null;

    return releases.map((release) => {
      const version = release.tag_name.replace(/^v/, "");
      return {
        version,
        releaseDate: release.published_at ?? release.created_at ?? "",
        prerelease: release.prerelease || release.draft,
        latest: latest !== null && version === latest,
      };
    });
  }

  private async installRelease(release: GitHubRelease, version: string): Promise<boolean> {
    const assetName = `petriflow-v${version}.zip`;
    const asset = release.assets?.find((candidate) => candidate.name === assetName);
    if (!asset) {
      throw new Error(`Release asset ${assetName} not found`);
    }

    const assetUrl = new URL(asset.browser_download_url);
    if (assetUrl.protocol !== "https:" || assetUrl.hostname !== "github.com") {
      throw new Error(`Release asset URL must be an HTTPS github.com URL: ${asset.browser_download_url}`);
    }

    const response = await this.fetcher(assetUrl, {signal: AbortSignal.timeout(this.timeoutMs)});
    if (!response.ok) {
      throw new Error(`Failed to download ${assetName}: ${response.status} ${response.statusText}`);
    }

    const archive = await readLimited(response, this.maxAssetBytes, assetName);
    const files = this.extractReleaseFiles(archive);
    validateReleaseFiles(files, assetName);
    return this.storage.installVersion(version, files);
  }

  private extractReleaseFiles(archive: Uint8Array): Record<string, string> {
    const entries = unzipSync(archive);
    const files = Object.create(null) as Record<string, string>;
    const decoder = new TextDecoder("utf-8", {fatal: true});

    for (const [name, contents] of Object.entries(entries)) {
      if (name.endsWith("/")) continue;
      files[name] = decoder.decode(contents);
    }
    return files;
  }
}

const releaseSyncService = getSingleton("netgrif.petriflow.ai/release-sync", () => new ReleaseSyncService());
export default releaseSyncService;

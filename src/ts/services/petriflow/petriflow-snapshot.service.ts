import fs from "node:fs";
import path from "node:path";
import {valid as isValidVersion} from "semver";
import storage, {StorageService} from "./storage.service";
import {validateReleasePaths} from "./release-files.service";
import {getSingleton} from "../core/singleton-registry.service";
import {getLogger} from "../core/logger.service";
import {paths} from "../core/paths";

export interface SnapshotManifest {
  version: string;
  releaseDate: string;
}

export class PetriflowSnapshotService {
  constructor(
    private readonly snapshotPath = paths.snapshotDir,
    private readonly fileStorage: StorageService = storage,
  ) {}

  /** Validates and atomically installs the checked-in latest release snapshot. */
  install(): SnapshotManifest {
    if (!fs.existsSync(this.snapshotPath) || !fs.statSync(this.snapshotPath).isDirectory()) {
      throw new Error(`Petriflow snapshot directory not found: ${this.snapshotPath}`);
    }

    const manifestPath = path.join(this.snapshotPath, "manifest.json");
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
      throw new Error("Petriflow snapshot manifest.json not found");
    }

    const manifest = this.readManifest(manifestPath);
    const relativePaths = this.listSnapshotFiles();
    validateReleasePaths(relativePaths, "Petriflow snapshot");
    // The checked-in snapshot is the source of truth in LOCAL mode. A copy stored by an older image
    // (for example on a mounted volume) can have the same version number but fewer files.
    const replacing = this.fileStorage.hasVersion(manifest.version);
    const written = this.fileStorage.installVersionFromDirectory(manifest.version, this.snapshotPath, relativePaths, {replace: true});
    if (!written) {
      // The stored copy has identical content (a restart, or another instance on a shared volume installed it first).
      getLogger().debug({event: "snapshot.unchanged", version: manifest.version}, "Petriflow snapshot is already installed");
    } else {
      getLogger().info(
        {event: replacing ? "snapshot.replaced" : "snapshot.installed", version: manifest.version, files: relativePaths.length},
        replacing ? "Petriflow snapshot replaced the stored copy of the same version" : "Petriflow snapshot installed",
      );
    }
    return manifest;
  }

  private readManifest(manifestPath: string): SnapshotManifest {
    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid Petriflow snapshot manifest: ${message}`);
    }

    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Invalid Petriflow snapshot manifest: expected an object");
    }
    const manifest = value as Partial<SnapshotManifest>;
    if (typeof manifest.version !== "string" || !isValidVersion(manifest.version)) {
      throw new Error("Invalid Petriflow snapshot manifest: version must be a valid SemVer");
    }
    if (manifest.releaseDate !== undefined &&
      (typeof manifest.releaseDate !== "string" ||
        (manifest.releaseDate !== "" && !Number.isFinite(Date.parse(manifest.releaseDate))))) {
      throw new Error("Invalid Petriflow snapshot manifest: releaseDate must be a valid date or empty");
    }
    return {version: manifest.version, releaseDate: manifest.releaseDate ?? ""};
  }

  private listSnapshotFiles(): string[] {
    const relativePaths: string[] = [];

    const visit = (directory: string): void => {
      for (const entry of fs.readdirSync(directory, {withFileTypes: true})) {
        const absolutePath = path.join(directory, entry.name);
        const relativePath = path.relative(this.snapshotPath, absolutePath).split(path.sep).join("/");
        if (entry.isSymbolicLink()) {
          throw new Error(`Unsafe symbolic link in Petriflow snapshot: ${relativePath}`);
        }
        if (entry.isDirectory()) {
          visit(absolutePath);
          continue;
        }
        if (!entry.isFile()) {
          throw new Error(`Unsupported entry in Petriflow snapshot: ${relativePath}`);
        }
        if (relativePath === "manifest.json") continue;
        relativePaths.push(relativePath);
      }
    };

    visit(this.snapshotPath);
    return relativePaths;
  }
}

const petriflowSnapshotService = getSingleton(
  "netgrif.petriflow.ai/petriflow-snapshot",
  () => new PetriflowSnapshotService(),
);
export default petriflowSnapshotService;

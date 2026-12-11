import path from "node:path";
import fs from "node:fs";
import {createHash, randomUUID} from "node:crypto";
import {valid as isValidVersion} from "semver";
import {getSingleton} from "../core/singleton-registry.service";
import {paths} from "../core/paths";

export class StorageService {

  static readonly STORAGE_PATH = paths.storageDir;
  readonly storagePath: string;

  constructor(storagePath = StorageService.STORAGE_PATH) {
    this.storagePath = storagePath;
    if (!fs.existsSync(this.storagePath)) {
      fs.mkdirSync(this.storagePath, {recursive: true});
    }
  }

  /** Returns whether a complete release directory exists. */
  hasVersion(version: string): boolean {
    const versionPath = this.getVersionPath(version);
    return fs.existsSync(path.join(versionPath, ".complete"));
  }

  /** Reads a file from a fully installed release. */
  readVersionFile(version: string, relativePath: string): string | undefined {
    const filePath = this.getVersionFilePath(version, relativePath);
    if (!this.hasVersion(version) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      return undefined;
    }
    return fs.readFileSync(filePath, "utf-8");
  }


  /** Lists absolute paths of the direct entries in a version subdirectory. */
  listVersionFiles(version: string, childDirectory: string): string[] {
    const directoryPath = this.getVersionFilePath(version, childDirectory);
    if (!this.hasVersion(version) || !fs.existsSync(directoryPath) || !fs.statSync(directoryPath).isDirectory()) {
      return [];
    }
    return fs.readdirSync(directoryPath, {withFileTypes: true})
      .map((entry) => path.join(directoryPath, entry.name))
      .sort((a, b) => a.localeCompare(b));
  }

  /**
   * Installs release files as a single directory rename. Existing versions are
   * immutable and are never overwritten.
   *
   * @returns false when the version already exists, true when installed
   */
  installVersion(version: string, files: Record<string, string>): boolean {
    const targetPath = this.getVersionPath(version);
    if (fs.existsSync(targetPath)) {
      if (this.hasVersion(version)) return false;
      throw new Error(`Incomplete release directory exists for ${version}`);
    }

    const temporaryPath = fs.mkdtempSync(path.join(this.storagePath, `.tmp-${version}-${randomUUID()}-`));
    try {
      for (const [relativePath, content] of Object.entries(files)) {
        if (relativePath === ".complete") {
          throw new Error("Release file path is reserved");
        }
        const destination = this.getVersionFilePath(version, relativePath, temporaryPath);
        fs.mkdirSync(path.dirname(destination), {recursive: true});
        fs.writeFileSync(destination, content, {encoding: "utf-8", flag: "wx"});
      }

      fs.writeFileSync(path.join(temporaryPath, ".complete"), version, {encoding: "utf-8", flag: "wx"});
      fs.renameSync(temporaryPath, targetPath);
      return true;
    } catch (error) {
      fs.rmSync(temporaryPath, {recursive: true, force: true});
      if (fs.existsSync(targetPath) && this.hasVersion(version)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Atomically installs files by copying them from a source directory without decoding their contents.
   * With `replace`, an existing copy of the version is swapped for the new files (the new files are
   * fully copied before the old copy is removed, so an invalid source keeps the stored copy). A stored copy that
   * already has the same content (its `.complete` marker carries a SHA-256 of the files) is left alone, so
   * instances that start together on one shared volume do not delete each other's copy.
   *
   * @returns false when nothing was written (the version exists and `replace` is not set, or the stored copy is
   *   identical), true when installed
   */
  installVersionFromDirectory(
    version: string,
    sourceDirectory: string,
    relativePaths: string[],
    {replace = false}: {replace?: boolean} = {},
  ): boolean {
    const targetPath = this.getVersionPath(version);
    if (!replace && fs.existsSync(targetPath)) {
      if (this.hasVersion(version)) return false;
      throw new Error(`Incomplete release directory exists for ${version}`);
    }

    const sourceRoot = path.resolve(sourceDirectory);
    if (!fs.existsSync(sourceRoot) || !fs.statSync(sourceRoot).isDirectory()) {
      throw new Error(`Release source directory not found: ${sourceDirectory}`);
    }

    const marker = replace ? `${version}\n${this.digest(sourceRoot, version, relativePaths)}` : version;
    if (replace && this.readMarker(version) === marker) return false;

    const temporaryPath = fs.mkdtempSync(path.join(this.storagePath, `.tmp-${version}-${randomUUID()}-`));
    try {
      for (const relativePath of relativePaths) {
        if (relativePath === ".complete") {
          throw new Error("Release file path is reserved");
        }

        const sourceFile = this.getVersionFilePath(version, relativePath, sourceRoot);
        const sourceStat = fs.lstatSync(sourceFile);
        if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) {
          throw new Error(`Release source path is not a regular file: ${relativePath}`);
        }

        const destination = this.getVersionFilePath(version, relativePath, temporaryPath);
        fs.mkdirSync(path.dirname(destination), {recursive: true});
        fs.copyFileSync(sourceFile, destination, fs.constants.COPYFILE_EXCL);
      }

      fs.writeFileSync(path.join(temporaryPath, ".complete"), marker, {encoding: "utf-8", flag: "wx"});
      if (replace) fs.rmSync(targetPath, {recursive: true, force: true});
      fs.renameSync(temporaryPath, targetPath);
      return true;
    } catch (error) {
      fs.rmSync(temporaryPath, {recursive: true, force: true});
      // Lost a race: another process installed the same content (or, without `replace`, any complete copy) first.
      if (fs.existsSync(targetPath) && this.hasVersion(version) && (!replace || this.readMarker(version) === marker)) {
        return false;
      }
      throw error;
    }
  }

  /**
   * The SHA-256 of the files of an installed version, when it was installed from a directory (the bundled snapshot): the
   * second line of the `.complete` marker. Releases downloaded by synchronization carry no digest.
   */
  readVersionDigest(version: string): string | undefined {
    if (isValidVersion(version) === null || !this.hasVersion(version)) return undefined;
    const digest = this.readMarker(version)?.split("\n")[1]?.trim();
    return digest && /^[0-9a-f]{64}$/.test(digest) ? digest : undefined;
  }

  /** The `.complete` marker of an installed version, or undefined. */
  private readMarker(version: string): string | undefined {
    try {
      return fs.readFileSync(path.join(this.getVersionPath(version), ".complete"), "utf-8");
    } catch {
      return undefined;
    }
  }

  /** SHA-256 over the relative paths and contents of the files to install (small: the snapshot is about 1 MB). */
  private digest(sourceRoot: string, version: string, relativePaths: string[]): string {
    const hash = createHash("sha256");
    for (const relativePath of [...relativePaths].sort()) {
      hash.update(relativePath).update("\0").update(fs.readFileSync(this.getVersionFilePath(version, relativePath, sourceRoot))).update("\0");
    }
    return hash.digest("hex");
  }

  private getVersionPath(version: string): string {
    if (!isValidVersion(version)) {
      throw new Error(`Invalid release version: ${version}`);
    }
    return path.join(this.storagePath, version);
  }

  /**
   * Resolves the absolute file path for a specific version and relative path.
   * Ensures the relative path is valid and does not escape the intended root directory for the version.
   *
   * @param {string} version - The version identifier for which to resolve the file path.
   * @param {string} relativePath - The relative file path to be resolved within the version's directory.
   * @param {string} [root=this.getVersionPath(version)] - The root directory for the specified version. Defaults to the output of the `getVersionPath` method.
   * @return {string} The resolved absolute file path for the given version and relative path.
   * @throws {Error} If the `relativePath` is invalid, empty, absolute, or escapes the intended root directory.
   */
  private getVersionFilePath(version: string, relativePath: string, root = this.getVersionPath(version)): string {
    const segments = relativePath.split("/");
    if (!relativePath || path.posix.isAbsolute(relativePath) || path.win32.isAbsolute(relativePath) ||
      relativePath.includes("\\") || /^[A-Za-z]:/.test(relativePath) || segments.some((segment) => segment === ".." || segment === "")) {
      throw new Error(`Invalid release file path: ${relativePath}`);
    }

    const resolved = path.resolve(root, ...segments);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw new Error(`Invalid release file path: ${relativePath}`);
    }
    return resolved;
  }

}

const storage = getSingleton("netgrif.petriflow.ai/storage", () => new StorageService());
export default storage;

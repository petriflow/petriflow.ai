import {cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, describe, expect, test} from "vitest";
import {compareVersions, isVersion, prepareRelease, rollChangelog, VERSION_FILES} from "../../scripts/release.mjs";

/**
 * scripts/release.mjs bumps the version in every place a release touches and moves the changelog. These tests run it on a
 * fixture tree, and on a copy of the real files so that a new place that names the version cannot be forgotten.
 */

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(), "petriflow-release-")); });
afterEach(() => rmSync(root, {recursive: true, force: true}));

function write(file: string, content: string): void {
  mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
  writeFileSync(path.join(root, file), content);
}
const read = (file: string) => readFileSync(path.join(root, file), "utf8");

const CHANGELOG = `# Changelog

## [Unreleased]

### Fixed

- Something fixed.

## [1.2.3] - 2026-01-01

Older notes.
`;

/** A tree with the version 1.2.3 in every place the script edits, plus text it must not touch. */
function fixture(): void {
  write("package.json", `{\n  "name": "x",\n  "version": "1.2.3",\n  "dependencies": {"semver": "^1.2.3"}\n}\n`);
  write("charts/petriflow-mcp-chart/Chart.yaml", `apiVersion: v2\nversion: 1.2.3\nappVersion: "1.2.3"\n`);
  write("plugins/claude/.claude-plugin/plugin.json", `{\n  "name": "p",\n  "version": "1.2.3"\n}\n`);
  write("README.md", "  netgrif/petriflow-mcp:1.2.3\nkeep netgrif/petriflow-mcp:1.2.30 and netgrif/petriflow-mcp:1.2.3-rc.1\n");
  write("docs/getting-started/installation.md",
    "  netgrif/petriflow-mcp:1.2.3\nUse a version tag in production (`1.2.3`), not `latest`.\ntar -xzf petriflow-mcp-v1.2.3-linux-alpine-node26.tar.gz\n");
  write("docs/operations/deployment.md", "  netgrif/petriflow-mcp:1.2.3\n  --version 1.2.3 --namespace petriflow\n");
  write("docs/using/versions-and-modes.md", "`netgrif/petriflow-mcp:1.2.3` carries a snapshot; a `1.0.0-rc.1` release never moves latest.\n");
  write("charts/petriflow-mcp-chart/DOCKER_OVERVIEW.md", "  --version 1.2.3 --namespace petriflow\n  --version 1.2.3 -n petriflow -f values.yaml\n");
  write("docs/operations/releases.md", "### Upgrading from 1.2.2 to 1.2.3\n\nNotes.\n");
  write("CHANGELOG.md", CHANGELOG);
}

function snapshot(): Record<string, string> {
  return Object.fromEntries(["package.json", "README.md", "CHANGELOG.md", "docs/operations/deployment.md"].map(file => [file, read(file)]));
}

describe("a release in a fixture tree", () => {
  beforeEach(fixture);

  test("bumps the version in every place and leaves other versions alone", () => {
    const result = prepareRelease(root, "1.2.4", {date: "2026-02-03"});
    expect(result.from).toBe("1.2.3");
    expect(read("package.json")).toContain(`"version": "1.2.4"`);
    expect(read("package.json")).toContain(`"semver": "^1.2.3"`);
    expect(read("charts/petriflow-mcp-chart/Chart.yaml")).toBe(`apiVersion: v2\nversion: 1.2.4\nappVersion: "1.2.4"\n`);
    expect(read("plugins/claude/.claude-plugin/plugin.json")).toContain(`"version": "1.2.4"`);
    // The same version with a longer number or a prerelease suffix is another version.
    expect(read("README.md")).toBe("  netgrif/petriflow-mcp:1.2.4\nkeep netgrif/petriflow-mcp:1.2.30 and netgrif/petriflow-mcp:1.2.3-rc.1\n");
    expect(read("docs/getting-started/installation.md")).toBe(
      "  netgrif/petriflow-mcp:1.2.4\nUse a version tag in production (`1.2.4`), not `latest`.\ntar -xzf petriflow-mcp-v1.2.4-linux-alpine-node26.tar.gz\n");
    expect(read("docs/operations/deployment.md")).toBe("  netgrif/petriflow-mcp:1.2.4\n  --version 1.2.4 --namespace petriflow\n");
    expect(read("docs/using/versions-and-modes.md")).toContain("`netgrif/petriflow-mcp:1.2.4` carries");
    expect(read("docs/using/versions-and-modes.md")).toContain("`1.0.0-rc.1`");
    expect(read("charts/petriflow-mcp-chart/DOCKER_OVERVIEW.md")).toBe("  --version 1.2.4 --namespace petriflow\n  --version 1.2.4 -n petriflow -f values.yaml\n");
    expect(result.changed).toEqual(expect.arrayContaining(["package.json", "CHANGELOG.md", "README.md", "charts/petriflow-mcp-chart/Chart.yaml"]));
  });

  test("moves the unreleased notes under the new version and leaves an empty unreleased section", () => {
    prepareRelease(root, "1.3.0", {date: "2026-02-03"});
    expect(read("CHANGELOG.md")).toBe(`# Changelog

## [Unreleased]

## [1.3.0] - 2026-02-03

### Fixed

- Something fixed.

## [1.2.3] - 2026-01-01

Older notes.
`);
  });

  test("warns when the upgrade notes have no section for this release, and not when they have", () => {
    expect(prepareRelease(root, "1.2.4", {date: "2026-02-03", dryRun: true}).warnings).toEqual([
      `docs/operations/releases.md has no section "Upgrading from 1.2.3 to 1.2.4"`]);
    write("docs/operations/releases.md", "### Upgrading from 1.2.3 to 1.2.4\n");
    expect(prepareRelease(root, "1.2.4", {date: "2026-02-03", dryRun: true}).warnings).toEqual([]);
  });

  test("a dry run changes nothing and reports what it would change", () => {
    const before = snapshot();
    const result = prepareRelease(root, "1.2.4", {date: "2026-02-03", dryRun: true});
    expect(snapshot()).toEqual(before);
    expect(result.changed).toContain("package.json");
  });

  test.each(["1.2.3", "1.2.2", "1.2", "v1.2.4", "1.2.4 ", "latest", "1.2.3-rc.1"])("refuses the version %j and changes nothing", (version) => {
    const before = snapshot();
    expect(() => prepareRelease(root, version, {date: "2026-02-03"})).toThrow();
    expect(snapshot()).toEqual(before);
  });

  test("refuses an empty unreleased section and changes nothing", () => {
    write("CHANGELOG.md", "# Changelog\n\n## [Unreleased]\n\n## [1.2.3] - 2026-01-01\n\nOlder notes.\n");
    const before = snapshot();
    expect(() => prepareRelease(root, "1.2.4", {date: "2026-02-03"})).toThrow(/Unreleased/);
    expect(snapshot()).toEqual(before);
  });

  test("refuses a place that no longer names the version, names it, and changes nothing", () => {
    write("README.md", "no image tag any more\n");
    const before = snapshot();
    expect(() => prepareRelease(root, "1.2.4", {date: "2026-02-03"})).toThrow(/README\.md.*image tag/);
    expect(snapshot()).toEqual(before);
  });

  test("refuses a malformed date", () => {
    expect(() => prepareRelease(root, "1.2.4", {date: "15.12.2026"})).toThrow(/date/);
  });
});

test("versions are compared like semver, prereleases below their release", () => {
  expect(isVersion("2.1.3")).toBe(true);
  expect(isVersion("2.1.3-rc.1")).toBe(true);
  expect(["2.1", "v2.1.3", "2.1.3.4", "2.1.03x", ""].map(isVersion)).toEqual([false, false, false, false, false]);
  const ordered = ["1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0",
    "1.0.1", "1.1.0", "2.0.0"];
  for (let i = 1; i < ordered.length; i++) {
    expect(compareVersions(ordered[i], ordered[i - 1]), `${ordered[i]} > ${ordered[i - 1]}`).toBe(1);
    expect(compareVersions(ordered[i - 1], ordered[i])).toBe(-1);
  }
  expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
});

test("rollChangelog needs an unreleased section with notes", () => {
  expect(() => rollChangelog("# Changelog\n\n## [1.0.0] - 2026-01-01\n", "1.0.1", "2026-01-02")).toThrow(/Unreleased/);
  expect(rollChangelog("# C\n\n## [Unreleased]\n\n- a\n", "1.0.1", "2026-01-02")).toBe("# C\n\n## [Unreleased]\n\n## [1.0.1] - 2026-01-02\n\n- a\n");
});

test("every place of the real tree that names the current version is found and replaced", () => {
  // Copies only the files the script edits. When a document starts to name the version in a new way, this fails and the
  // script gets a rule for it (otherwise the next release would leave a stale version behind).
  const current = JSON.parse(readFileSync("package.json", "utf8")).version as string;
  const [major, minor, patch] = current.split("-")[0].split(".").map(Number);
  const next = `${major}.${minor}.${patch + 1}`;
  for (const {file} of VERSION_FILES) {
    mkdirSync(path.dirname(path.join(root, file)), {recursive: true});
    cpSync(file, path.join(root, file));
  }
  write("CHANGELOG.md", CHANGELOG);
  write("docs/operations/releases.md", "");
  prepareRelease(root, next, {date: "2026-02-03", changelog: false});
  const stale = new RegExp(`(?<![\\w.-])${current.replace(/\./g, "\\.")}(?![\\w.])`);
  for (const {file} of VERSION_FILES) {
    expect(read(file), `${file} still names ${current}`).not.toMatch(stale);
    expect(read(file), `${file} names ${next}`).toContain(next);
  }
  expect(existsSync(path.join(root, "CHANGELOG.md"))).toBe(true);
});

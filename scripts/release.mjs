// Prepares a release: sets the new version in every place a release touches, moves the unreleased notes of CHANGELOG.md
// under the new version, runs the checks a release needs, and prints the git commands. Plain Node, no dependencies.
// It never commits, tags or pushes: those stay with the person who runs it.
//
//   node scripts/release.mjs <version>                 bump, then verify
//   node scripts/release.mjs <version> --dry-run       show what would change, write nothing
//   node scripts/release.mjs <version> --skip-verify   bump only
//   node scripts/release.mjs <version> --date 2026-12-15
import {spawnSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const isVersion = (value) => typeof value === "string" && VERSION.test(value);

/** -1, 0 or 1 by semver precedence: a prerelease is below its release, prerelease identifiers compare one by one. */
export function compareVersions(a, b) {
  const [, ...left] = VERSION.exec(a);
  const [, ...right] = VERSION.exec(b);
  for (let i = 0; i < 3; i++) if (Number(left[i]) !== Number(right[i])) return Number(left[i]) < Number(right[i]) ? -1 : 1;
  const [pa, pb] = [left[3], right[3]];
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const [ia, ib] = [pa.split("."), pb.split(".")];
  for (let i = 0; i < Math.min(ia.length, ib.length); i++) {
    if (ia[i] === ib[i]) continue;
    const [na, nb] = [/^\d+$/.test(ia[i]), /^\d+$/.test(ib[i])];
    if (na && nb) return Number(ia[i]) < Number(ib[i]) ? -1 : 1;
    if (na !== nb) return na ? -1 : 1;
    return ia[i] < ib[i] ? -1 : 1;
  }
  return ia.length === ib.length ? 0 : ia.length < ib.length ? -1 : 1;
}

/** `before` and `after` are regular expression sources around the version; the version itself must match exactly. */
const rule = (name, before, after = "") => ({name, before, after});
const JSON_VERSION = rule("json version", `"version": "`, `"`);
const IMAGE_TAG = rule("image tag", `netgrif/petriflow-mcp:`, `(?![\\w.-])`);

/** Every file that names the release version and how; a rule that finds nothing is an error (the document changed). */
export const VERSION_FILES = [
  {file: "package.json", rules: [JSON_VERSION]},
  {file: "charts/petriflow-mcp-chart/Chart.yaml", rules: [rule("chart version", "^version: ", "$"), rule("chart appVersion", '^appVersion: "', '"$')]},
  {file: "plugins/claude/.claude-plugin/plugin.json", rules: [JSON_VERSION]},
  {file: "README.md", rules: [IMAGE_TAG]},
  {file: "docs/getting-started/installation.md", rules: [IMAGE_TAG, rule("production tag", "\\(`", "`\\), not `latest`"),
    rule("bundle file", "petriflow-mcp-v", "-linux")]},
  {file: "docs/operations/deployment.md", rules: [IMAGE_TAG, rule("chart --version", "--version ", " ")]},
  {file: "docs/using/versions-and-modes.md", rules: [IMAGE_TAG]},
  {file: "charts/petriflow-mcp-chart/DOCKER_OVERVIEW.md", rules: [rule("chart --version", "--version ", " ")]},
];

/** The notes under "Unreleased" become the section of `version`; "Unreleased" stays, empty, for the next release. */
export function rollChangelog(text, version, date) {
  const heading = /^## \[Unreleased\][ \t]*\n/m.exec(text);
  if (!heading) throw new Error('CHANGELOG.md has no "## [Unreleased]" section');
  const start = heading.index + heading[0].length;
  const next = /^## \[/m.exec(text.slice(start));
  const end = next ? start + next.index : text.length;
  const notes = text.slice(start, end);
  if (notes.trim() === "") throw new Error("CHANGELOG.md: the Unreleased section is empty, write the release notes first");
  return `${text.slice(0, heading.index)}## [Unreleased]\n\n## [${version}] - ${date}\n${notes}${text.slice(end)}`;
}

function planBump(root, from, to) {
  return VERSION_FILES.map(({file, rules}) => {
    const original = readFileSync(path.join(root, file), "utf8");
    let text = original;
    for (const {name, before, after} of rules) {
      const pattern = new RegExp(`(${before})${escapeRegExp(from)}(${after})`, "gm");
      let found = 0;
      text = text.replace(pattern, (_, pre, post) => { found++; return `${pre}${to}${post}`; });
      if (found === 0) throw new Error(`${file}: no ${name} with version ${from}; the document changed, update VERSION_FILES in scripts/release.mjs`);
    }
    return {file, original, text};
  });
}

/**
 * Sets `to` everywhere and rolls the changelog. Everything is checked before the first file is written, so a refusal
 * leaves the tree as it was. Returns the old version, the files changed and warnings that do not stop the release.
 * @param {string} root directory of the repository
 * @param {string} to the new version
 * @param {{date: string, dryRun?: boolean, changelog?: boolean}} options `date` is YYYY-MM-DD; `changelog: false` skips the notes
 * @returns {{from: string, to: string, changed: string[], warnings: string[]}}
 */
export function prepareRelease(root, to, {date, dryRun = false, changelog = true}) {
  if (!isVersion(to)) throw new Error(`"${to}" is not a version such as 2.1.4 or 2.2.0-rc.1`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Error(`the date must be YYYY-MM-DD, got "${date}"`);
  const from = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (compareVersions(to, from) <= 0) throw new Error(`${to} is not newer than the current version ${from}`);

  const plan = planBump(root, from, to);
  if (changelog) {
    const original = readFileSync(path.join(root, "CHANGELOG.md"), "utf8");
    plan.push({file: "CHANGELOG.md", original, text: rollChangelog(original, to, date)});
  }
  const warnings = [];
  const notes = path.join(root, "docs/operations/releases.md");
  const upgrade = `Upgrading from ${from} to ${to}`;
  if (!readFileSync(notes, "utf8").includes(upgrade)) warnings.push(`docs/operations/releases.md has no section "${upgrade}"`);

  const changed = plan.filter(({original, text}) => original !== text).map(({file}) => file);
  if (!dryRun) for (const {file, text} of plan) writeFileSync(path.join(root, file), text);
  return {from, to, changed, warnings};
}

/** The checks of a release, in order; a tool that is not installed is skipped with a note (CI runs them all anyway). */
function checks() {
  const has = (command, args = ["--version"]) => spawnSync(command, args, {stdio: "ignore"}).status === 0;
  const integration = {PETRIFLOW_TEST_SERVER_PATH: "dist/ts/index.js"};
  return [
    {label: "skills copy in sync", run: ["pnpm", "sync:skills", "--check"]},
    // Build first, as CI does: a clean checkout has no generated xmcp types until the build wrote them.
    {label: "build", run: ["pnpm", "build"]},
    {label: "typecheck", run: ["pnpm", "typecheck"]},
    {label: "unit tests", run: ["pnpm", "vitest", "run", "--project", "unit"]},
    {label: "integration test of the built server", env: integration,
      run: ["pnpm", "vitest", "run", "test/integration/petriflow-singleton.integration.test.ts"]},
    {label: "helm lint", skip: !has("helm", ["version"]) && "helm is not installed", run: ["helm", "lint", "charts/petriflow-mcp-chart"]},
    {label: "plugin validation (directory profile)", skip: !has("claude") && "the claude CLI is not installed",
      run: ["claude", "plugin", "validate", "--strict", "--profile", "directory", "plugins/claude"]},
    {label: "marketplace validation", skip: !has("claude") && "the claude CLI is not installed",
      run: ["claude", "plugin", "validate", "--strict", "."]},
  ];
}

function verify() {
  for (const {label, run, env, skip} of checks()) {
    if (skip) { console.log(`- ${label}: skipped (${skip})`); continue; }
    console.log(`\n== ${label}: ${run.join(" ")}`);
    const result = spawnSync(run[0], run.slice(1), {stdio: "inherit", env: {...process.env, ...env}});
    if (result.status !== 0) throw new Error(`${label} failed; fix it and run the release script again with the same version`);
  }
}

function git(...args) {
  const run = spawnSync("git", args, {encoding: "utf8"});
  return run.status === 0 ? run.stdout.trim() : undefined;
}

const today = () => {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
};

function main(argv) {
  const flags = new Set(argv.filter((arg) => arg.startsWith("--")));
  const dateIndex = argv.indexOf("--date");
  const date = dateIndex >= 0 ? argv[dateIndex + 1] : today();
  const version = argv.find((arg, i) => !arg.startsWith("--") && argv[i - 1] !== "--date");
  if (!version) {
    console.error("usage: node scripts/release.mjs <version> [--dry-run] [--skip-verify] [--date YYYY-MM-DD]");
    process.exit(1);
  }
  try {
    const branch = git("branch", "--show-current");
    if (branch && branch !== "main") console.warn(`warning: you are on "${branch}", releases are cut from main`);
    if (git("tag", "-l", `v${version}`)) throw new Error(`the tag v${version} already exists`);

    const dryRun = flags.has("--dry-run");
    const result = prepareRelease(".", version, {date, dryRun});
    console.log(`${dryRun ? "Would change" : "Changed"} (${result.from} -> ${result.to}, ${date}):`);
    for (const file of result.changed) console.log(`  ${file}`);
    for (const warning of result.warnings) console.warn(`warning: ${warning}`);
    if (dryRun) return;

    if (flags.has("--skip-verify")) console.log("\nChecks skipped (--skip-verify).");
    else verify();

    console.log(`\nDone. Review the changes (git diff), then:\n
  git add -A
  git commit -m "chore: release ${version}"
  git push origin main
  git tag v${version}
  git push origin v${version}

The Release workflow starts from the tag. After the image is published: Re-validate and submit the plugin version in the
developer portal (claude.ai/directory/manage) when the plugin text changed.`);
  } catch (error) {
    console.error(`release: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

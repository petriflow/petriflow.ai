// Copies the skills from src/skills (the vendor-neutral source the MCP server serves) into every plugin that ships them.
// Plain Node, no dependencies. Plugin directories accept regular files only, so a symlink in the source is an error.
//
//   node scripts/sync-skills.mjs          mirror src/skills into every target
//   node scripts/sync-skills.mjs --check  exit 1 and list the differences instead of writing
import {existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

export const SOURCE = "src/skills";
/** One entry per plugin that ships the skills, relative to the repository root. */
export const TARGETS = ["plugins/claude/skills"];

/** Relative posix paths of the regular files below `dir`; throws on a symlink or any other non-regular entry. */
function files(dir, refuseLinks) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, {withFileTypes: true})) {
      const full = path.join(current, entry.name);
      const relative = path.relative(dir, full).split(path.sep).join("/");
      if (entry.isSymbolicLink()) {
        if (refuseLinks) throw new Error(`skills must be regular files, found a symlink: ${relative}`);
        out.push(relative);
      } else if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) out.push(relative);
      else throw new Error(`skills must be regular files: ${relative}`);
    }
  };
  walk(dir);
  return out;
}

function sameFile(a, b) {
  if (!existsSync(b) || !lstatSync(b).isFile()) return false;
  return readFileSync(a).equals(readFileSync(b));
}

/** Paths that differ between the trees (changed, missing in target, extra in target), sorted. */
export function diffTree(sourceDir, targetDir) {
  const source = files(sourceDir, true);
  const target = files(targetDir, false);
  const differing = source.filter((file) => !sameFile(path.join(sourceDir, file), path.join(targetDir, file)));
  const extra = target.filter((file) => !source.includes(file));
  return [...new Set([...differing, ...extra])].sort();
}

function removeEmptyDirs(dir) {
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    if (entry.isDirectory()) removeEmptyDirs(path.join(dir, entry.name));
  }
  if (readdirSync(dir).length === 0) rmSync(dir, {recursive: true});
}

/** Makes `targetDir` an exact copy of `sourceDir`; returns the paths it changed. */
export function syncTree(sourceDir, targetDir) {
  const changed = diffTree(sourceDir, targetDir);
  // Sorted, so a path comes before anything below it: a stale folder (or file) is gone before its replacement is written.
  for (const file of changed) {
    const from = path.join(sourceDir, file);
    const to = path.join(targetDir, file);
    // Unconditional: existsSync follows links, so a dangling symlink would stay (and a write would go through it).
    rmSync(to, {recursive: true, force: true});
    if (existsSync(from) && lstatSync(from).isFile()) {
      mkdirSync(path.dirname(to), {recursive: true});
      writeFileSync(to, readFileSync(from));
    }
  }
  if (existsSync(targetDir)) {
    for (const entry of readdirSync(targetDir, {withFileTypes: true})) {
      if (entry.isDirectory()) removeEmptyDirs(path.join(targetDir, entry.name));
    }
  }
  return changed;
}

function main(argv) {
  const check = argv.includes("--check");
  let failed = false;
  for (const target of TARGETS) {
    if (check) {
      for (const file of diffTree(SOURCE, target)) {
        console.error(`out of sync: ${target}/${file}`);
        failed = true;
      }
    } else {
      for (const file of syncTree(SOURCE, target)) console.log(`updated: ${target}/${file}`);
    }
  }
  if (failed) {
    console.error("Run `pnpm sync:skills` to copy src/skills into the plugins.");
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));

import {existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, test} from "vitest";
import {diffTree, syncTree} from "../../scripts/sync-skills.mjs";

/** The plugin copy of the skills is generated; these fixtures prove the drift check and the mirror catch every case. */

let root: string;
let source: string;
let target: string;
beforeEach(() => {
  root = mkdtempSync(path.join(os.tmpdir(), "petriflow-sync-skills-"));
  source = path.join(root, "source");
  target = path.join(root, "target");
});
afterEach(() => rmSync(root, {recursive: true, force: true}));

function file(dir: string, relative: string, content: string): void {
  mkdirSync(path.dirname(path.join(dir, relative)), {recursive: true});
  writeFileSync(path.join(dir, relative), content);
}

function sameTrees(): void {
  for (const dir of [source, target]) {
    file(dir, "create-thing/SKILL.md", "skill");
    file(dir, "create-thing/references/guide.md", "guide");
  }
}

test("identical trees have no difference", () => {
  sameTrees();
  expect(diffTree(source, target)).toEqual([]);
});

test("a changed, a missing and an extra file are each reported", () => {
  sameTrees();
  file(target, "create-thing/SKILL.md", "edited by hand");
  rmSync(path.join(target, "create-thing/references/guide.md"));
  file(target, "verify-thing/SKILL.md", "stale");
  expect(diffTree(source, target)).toEqual([
    "create-thing/SKILL.md",
    "create-thing/references/guide.md",
    "verify-thing/SKILL.md",
  ]);
});

test("a missing target counts as every source file missing", () => {
  file(source, "create-thing/SKILL.md", "skill");
  expect(diffTree(source, target)).toEqual(["create-thing/SKILL.md"]);
});

test("sync mirrors the source, removing stale files and their empty folders", () => {
  sameTrees();
  file(target, "create-thing/SKILL.md", "edited by hand");
  file(target, "verify-thing/SKILL.md", "stale");
  expect(syncTree(source, target)).toEqual(["create-thing/SKILL.md", "verify-thing/SKILL.md"]);
  expect(diffTree(source, target)).toEqual([]);
  expect(existsSync(path.join(target, "verify-thing"))).toBe(false);
});

test("sync replaces a stale target folder with the file the source now has, and a stale file with a folder", () => {
  file(source, "create-thing/references", "now a file");
  file(source, "create-thing/notes/guide.md", "now a folder");
  file(target, "create-thing/references/guide.md", "stale folder");
  file(target, "create-thing/notes", "stale file");
  syncTree(source, target);
  expect(diffTree(source, target)).toEqual([]);
});

test("sync removes dangling symlinks from the target and never writes through one", () => {
  file(source, "create-thing/SKILL.md", "skill");
  mkdirSync(path.join(target, "create-thing"), {recursive: true});
  const outside = path.join(root, "outside.md");
  symlinkSync(outside, path.join(target, "create-thing/SKILL.md"));
  symlinkSync(path.join(root, "gone.md"), path.join(target, "create-thing/stale.md"));
  syncTree(source, target);
  expect(diffTree(source, target)).toEqual([]);
  expect(existsSync(outside)).toBe(false);
});

test("a symlink in the source is refused, by the check and by the sync", () => {
  file(source, "create-thing/SKILL.md", "skill");
  symlinkSync(path.join(source, "create-thing/SKILL.md"), path.join(source, "create-thing/link.md"));
  expect(() => diffTree(source, target)).toThrow(/symlink/);
  expect(() => syncTree(source, target)).toThrow(/symlink/);
  expect(existsSync(target)).toBe(false);
});

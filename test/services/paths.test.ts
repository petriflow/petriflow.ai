import {existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, test} from "vitest";
import {findAppRoot, paths, resolvePaths} from "../../src/ts/services/core/paths";

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(path.join(os.tmpdir(), "petriflow-paths-")); });
afterEach(() => rmSync(tmp, {recursive: true, force: true}));

test("finds the nearest ancestor that holds package.json", () => {
  const outer = path.join(tmp, "outer");
  const inner = path.join(outer, "inner");
  const deep = path.join(inner, "dist", "ts", "services");
  mkdirSync(deep, {recursive: true});
  writeFileSync(path.join(outer, "package.json"), "{}");
  writeFileSync(path.join(inner, "package.json"), "{}");

  expect(findAppRoot(deep)).toBe(inner);
});

test("skips the package.json that xmcp writes into its generated adapter", () => {
  // .xmcp/adapter/package.json ({"type":"commonjs"}) made the adapter graph resolve every asset below .xmcp/adapter.
  const adapter = path.join(tmp, ".xmcp", "adapter");
  mkdirSync(adapter, {recursive: true});
  writeFileSync(path.join(tmp, "package.json"), "{}");
  writeFileSync(path.join(adapter, "package.json"), JSON.stringify({type: "commonjs"}));

  expect(findAppRoot(adapter)).toBe(tmp);
});

test("finds the app root when an ancestor directory is named .xmcp", () => {
  const root = path.join(tmp, ".xmcp", "checkout");
  const deep = path.join(root, "dist", "ts", "services");
  mkdirSync(deep, {recursive: true});
  writeFileSync(path.join(root, "package.json"), "{}");

  expect(findAppRoot(deep)).toBe(root);
});

test("skips the adapter package.json also when the app root lies below a .xmcp directory", () => {
  const root = path.join(tmp, ".xmcp", "checkout");
  const adapter = path.join(root, ".xmcp", "adapter");
  mkdirSync(adapter, {recursive: true});
  writeFileSync(path.join(root, "package.json"), "{}");
  writeFileSync(path.join(adapter, "package.json"), JSON.stringify({type: "commonjs"}));

  expect(findAppRoot(adapter)).toBe(root);
});

test("throws a readable error when no package.json exists above the start directory", () => {
  // os.tmpdir() has no package.json above it on a normal machine.
  const deep = path.join(tmp, "a", "b");
  mkdirSync(deep, {recursive: true});
  expect(() => findAppRoot(deep)).toThrow(/package\.json not found/);
});

test("derives every directory from the app root by default", () => {
  mkdirSync(path.join(tmp, "x"));
  writeFileSync(path.join(tmp, "package.json"), "{}");
  expect(resolvePaths({}, path.join(tmp, "x"))).toEqual({
    appRoot: tmp,
    groovyDir: path.join(tmp, "src/groovy"),
    publicDir: path.join(tmp, "src/public"),
    adminUiDir: path.join(tmp, "src/admin-ui"),
    snapshotDir: path.join(tmp, "src/petriflow/snapshot"),
    skillsDir: path.join(tmp, "src/skills"),
    storageDir: path.join(tmp, "storage"),
    cacheFile: path.join(tmp, "cache.json"),
  });
});

test("APP_ROOT, PETRIFLOW_STORAGE_DIR and PETRIFLOW_CACHE_FILE override the defaults", () => {
  const resolved = resolvePaths({
    APP_ROOT: "/srv/app",
    PETRIFLOW_STORAGE_DIR: "/data/storage",
    PETRIFLOW_CACHE_FILE: "/data/cache.json",
  }, tmp);
  expect(resolved.appRoot).toBe("/srv/app");
  expect(resolved.groovyDir).toBe("/srv/app/src/groovy");
  expect(resolved.storageDir).toBe("/data/storage");
  expect(resolved.cacheFile).toBe("/data/cache.json");
});

test("blank overrides are ignored", () => {
  writeFileSync(path.join(tmp, "package.json"), "{}");
  const resolved = resolvePaths({APP_ROOT: "  ", PETRIFLOW_STORAGE_DIR: "", PETRIFLOW_CACHE_FILE: " "}, tmp);
  expect(resolved.appRoot).toBe(tmp);
  expect(resolved.storageDir).toBe(path.join(tmp, "storage"));
});

test("the default paths point at the repository assets in development", () => {
  expect(paths.groovyDir.endsWith(path.join("src", "groovy"))).toBe(true);
  expect(existsSync(path.join(paths.appRoot, "package.json"))).toBe(true);
});

import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, test} from "vitest";
import {paths} from "../../src/ts/services/core/paths";
import {
  MODELING_PRINCIPLES_FILE,
  ModelingPrinciplesService,
} from "../../src/ts/services/petriflow/modeling-principles.service";

let skillsDir: string;
beforeEach(() => { skillsDir = mkdtempSync(path.join(os.tmpdir(), "petriflow-skills-")); });
afterEach(() => rmSync(skillsDir, {recursive: true, force: true}));

function writePrinciples(text: string): void {
  const file = path.join(skillsDir, MODELING_PRINCIPLES_FILE);
  mkdirSync(path.dirname(file), {recursive: true});
  writeFileSync(file, text);
}

test("reads the modeling principles from the skill folder", () => {
  writePrinciples("# Principles\n");
  expect(new ModelingPrinciplesService(skillsDir).get()).toBe("# Principles\n");
});

test("caches the text after the first read", () => {
  writePrinciples("# Principles\n");
  const service = new ModelingPrinciplesService(skillsDir);
  service.get();
  rmSync(path.join(skillsDir, MODELING_PRINCIPLES_FILE));
  expect(service.get()).toBe("# Principles\n");
});

test("a missing file is a readable error and is not cached", () => {
  const service = new ModelingPrinciplesService(skillsDir);
  expect(() => service.get()).toThrow(/Modeling principles are not available/);
  writePrinciples("# Later\n");
  expect(service.get()).toBe("# Later\n");
});

test("the bundled file exists in the repository", () => {
  expect(new ModelingPrinciplesService(paths.skillsDir).get().startsWith("# Petriflow modeling principles")).toBe(true);
});

test("the bundled file stands alone: it does not send the reader to a skill", () => {
  // get_modeling_principles serves it to clients that may never see the create-process skill.
  const text = new ModelingPrinciplesService(paths.skillsDir).get();
  expect(text).not.toMatch(/SKILL\.md|create-process|\bskill\b/i);
  for (const heading of ["## Indexed fields", "## Global roles"]) expect(text).toContain(heading);
});

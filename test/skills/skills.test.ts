import {readdirSync, statSync} from "node:fs";
import path from "node:path";
import {expect, test} from "vitest";
import {knownToolNames} from "../../src/ts/services/core/feature-flags.service";
import {paths} from "../../src/ts/services/core/paths";
import {lintSkills} from "./skill-lint";

/**
 * The skills are served by this server to any MCP client, which may have nothing but this server and a workspace.
 * They must name only what the server offers, and pass the rules `xmcp build` applies (it fails the build otherwise).
 * What the lint catches is shown in skill-lint.test.ts.
 */

test("the three skills are present", () => {
  const skills = readdirSync(paths.skillsDir).filter(name => statSync(path.join(paths.skillsDir, name)).isDirectory());
  expect(skills.sort()).toEqual(["create-action", "create-process", "verify-process"]);
});

test("the served skills pass the lint", () => {
  // Every skill must also work in a client without a filesystem (a chat): each says how in this section.
  expect(lintSkills(paths.skillsDir, knownToolNames, {requiredSections: ["## Without a workspace"]})).toEqual([]);
});

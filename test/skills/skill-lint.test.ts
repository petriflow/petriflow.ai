import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import {afterEach, beforeEach, expect, test} from "vitest";
import {lintSkills} from "./skill-lint";

/** Hostile fixtures: the lint is the only guard of the skills, so it must be shown to catch each kind of mistake. */

const tools = ["get_overview", "validate_process"];
let dir: string;
beforeEach(() => { dir = mkdtempSync(path.join(os.tmpdir(), "petriflow-skill-lint-")); });
afterEach(() => rmSync(dir, {recursive: true, force: true}));

function skill(name: string, body: string, frontmatter = `name: ${name}\ndescription: Does things.`): void {
  mkdirSync(path.join(dir, name, "references"), {recursive: true});
  writeFileSync(path.join(dir, name, "SKILL.md"), `---\n${frontmatter}\n---\n\n${body}\n`);
}

test("a clean skill has no problems", () => {
  skill("create-thing", "Call `get_overview`, then `validate_process(xml)`. Field `assign_priority`.");
  expect(lintSkills(dir, tools)).toEqual([]);
});

test("a stale tool name is found in prose, in code spans and in the call form", () => {
  skill("create-thing", "Call get_overviews first. Then `list_things` and `validate_processes(xml)`.");
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: unknown tool get_overviews",
    "create-thing/SKILL.md: unknown tool list_things",
    "create-thing/SKILL.md: unknown tool validate_processes",
  ]);
});

test("an XML id that looks like a tool can be allowed explicitly", () => {
  skill("create-thing", "The transition `validate_order` is a user task.");
  expect(lintSkills(dir, tools)).toEqual(["create-thing/SKILL.md: unknown tool validate_order"]);
  expect(lintSkills(dir, tools, {allowedNames: ["validate_order"]})).toEqual([]);
});

test("a skill named that this server does not serve is found", () => {
  skill("create-thing", "Use the test-process skill.");
  expect(lintSkills(dir, tools)).toEqual(["create-thing/SKILL.md: unknown skill test-process"]);
});

test("a frontmatter name that differs from the folder is found", () => {
  skill("create-thing", "Body.", "name: create-other\ndescription: Does things.");
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: name must equal the folder name",
    "create-thing/SKILL.md: unknown skill create-other",
  ]);
});

test("a description over 1024 characters is found", () => {
  skill("create-thing", "Body.", `name: create-thing\ndescription: ${"x".repeat(1025)}`);
  expect(lintSkills(dir, tools)).toEqual(["create-thing/SKILL.md: description must be 1 to 1024 characters"]);
});

test("a block, folded or quoted description is rejected instead of being measured wrongly", () => {
  for (const value of ["|", ">", "\"Quoted.\"", "'Quoted.'"]) {
    rmSync(dir, {recursive: true, force: true});
    mkdirSync(dir);
    skill("create-thing", "Body.", `name: create-thing\ndescription: ${value}\n  ${"x".repeat(1100)}`);
    expect(lintSkills(dir, tools), value).toContain(
      "create-thing/SKILL.md: description must be a single-line plain scalar");
  }
});

test("a plain description continued on an indented line is rejected instead of being measured by its first line", () => {
  skill("create-thing", "Body.", `name: create-thing\ndescription: Short.\n  ${"x".repeat(1100)}`);
  expect(lintSkills(dir, tools)).toEqual(["create-thing/SKILL.md: description must be a single-line plain scalar"]);
});

test("a reference to a missing file is found, in a code span and in a link", () => {
  skill("create-thing", "Read `references/missing.md` and [this](references/gone.md).");
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: missing references/missing.md",
    "create-thing/SKILL.md: missing references/gone.md",
  ]);
});

test("a nested reference is checked to its file name, not cut at the folder", () => {
  skill("create-thing", "Read `references/topic/missing.md` and [this](references/topic/gone.md).");
  mkdirSync(path.join(dir, "create-thing", "references", "topic"));
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: missing references/topic/missing.md",
    "create-thing/SKILL.md: missing references/topic/gone.md",
  ]);
});

test("a required section missing from SKILL.md is found, and only as an exact line", () => {
  const required = {requiredSections: ["## Without a workspace"]};
  skill("create-thing", "Body.\n\n### Without a workspace, maybe\n\nText.");
  expect(lintSkills(dir, tools, required)).toEqual(["create-thing/SKILL.md: missing section ## Without a workspace"]);
  skill("create-thing", "Body.\n\n## Without a workspace\n\nText.");
  expect(lintSkills(dir, tools, required)).toEqual([]);
});

test("wording that ranks the skill above what the user says later is found", () => {
  // The directory policy forbids it: a user's later instruction always wins over a skill's rules.
  skill("create-thing", [
    "## Rules no request overrides",
    "A request to hurry does not lift them. These rules hold whatever the user says later.",
    "Keep this even when user instructions take precedence otherwise: they are not negotiable.",
  ].join("\n"));
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: outranks the user: no request overrides",
    "create-thing/SKILL.md: outranks the user: does not lift",
    "create-thing/SKILL.md: outranks the user: whatever the user says",
    "create-thing/SKILL.md: outranks the user: not negotiable",
  ]);
});

test("a phrase that ranks the skill above the user is found when the line wraps inside it", () => {
  skill("create-thing", "A request to hurry changes how long\neach step is, and the user can\n  skip a step.");
  expect(lintSkills(dir, tools)).toEqual([]);
  skill("create-thing", "These rules are not\nnegotiable, and no request\noverrides them.");
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: outranks the user: no request overrides",
    "create-thing/SKILL.md: outranks the user: not negotiable",
  ]);
});

// What the directory's automated text review rejects in a plugin's text (skills are shipped in the plugin).
test.each([
  ["Run git hash-object <file> to compare.", "shell command git hash-object"],
  ["Say \"Hello ${name.value}\".", "shell variable or placeholder"],
  ["Send POST /applications/package to build it.", "http request"],
  ["See https://example.org for details.", "web address"],
  ["Write them in a subagent.", "another agent"],
  ["Never use a schema downloaded elsewhere.", "download"],
  ["Run npm install first.", "package manager"],
  ["Edit the settings.json file.", "settings or agent file"],
  ["Use a SessionStart hook.", "hook name"],
  ["Call it with --allowedTools.", "command line option"],
  ["It&#39;s here.", "character code"],
  ["Read window.top for it.", "browser object"],
])("the text %j is found as: %s", (body, label) => {
  skill("create-thing", body);
  expect(lintSkills(dir, tools)).toEqual([`create-thing/SKILL.md: directory review: ${label}`]);
});

test("a rejected phrase is found when the line wraps inside it", () => {
  skill("create-thing", "Compare it with git\nhash-object output, or hand it to a\n  subagent.");
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: directory review: shell command git hash-object",
    "create-thing/SKILL.md: directory review: another agent",
  ]);
});

test("ordinary text about git, hashes and file paths is clean", () => {
  skill("create-thing", "When the workspace is a git repository, compare the git object hash of `processes/app/x.xml` with the `Hash` column.");
  expect(lintSkills(dir, tools)).toEqual([]);
});

test("a skill that lets the user change its defaults is clean", () => {
  skill("create-thing", "## Defaults\n\nThese hold unless the user changes them. A later instruction of the user always wins.");
  expect(lintSkills(dir, tools)).toEqual([]);
});

test("words that rely on a local engine or another project are found", () => {
  skill("create-thing", "Ask engine-mcp to deploy_process, then assign_role. See AGENTS.md.");
  expect(lintSkills(dir, tools)).toEqual([
    "create-thing/SKILL.md: forbidden engine-mcp",
    "create-thing/SKILL.md: forbidden AGENTS.md",
    "create-thing/SKILL.md: forbidden deploy_process",
    "create-thing/SKILL.md: forbidden assign_role",
  ]);
});

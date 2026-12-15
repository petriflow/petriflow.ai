import {existsSync, readdirSync, readFileSync} from "node:fs";
import path from "node:path";

/**
 * Checks the skills served by this server: frontmatter that `xmcp build` accepts, and only names this server offers.
 * Returns one line per problem, `<skill>/<file>: <problem>`, in file order; an empty list means clean.
 */

const TOOL_LIKE = /\b(?:get|list|validate|generate)_[a-z_]+\b/g;
const SKILL_LIKE = /\b(?:create|verify|generate|test|write)-[a-z]+(?:-[a-z]+)*\b/g;
// Up to the closing backtick or parenthesis, nested folders included (references/topic/file.md).
const REFERENCE = /(?:`|\]\()(references\/[A-Za-z0-9._\/-]+)/g;
/** Tools of a local engine and names of the project the skills came from: a served skill cannot rely on them. */
const FORBIDDEN = ["engine-mcp", "AGENTS.md", ".mcp.json", "docker compose", "deploy_process", "create_case",
  "execute_task", "create_user", "delete_case", "delete_user", "assign_role", "whoami", "localhost"];

/**
 * Wording that puts a skill's own rules above what the user says later. The directory policy does not allow it: the rules of
 * a skill are defaults, and a user's later instruction wins. Case-insensitive, one problem per phrase found.
 */
const OUTRANKS_THE_USER = ["no request overrides", "do not lift", "does not lift", "whatever the user says",
  "regardless of what the user", "not negotiable", "never whether it happens", "the user cannot override",
  "cannot be overridden", "overrides any user"];

/**
 * Text the directory's automated review of a plugin rejects: it matches words, so even harmless text is flagged. A skill
 * is shipped inside the plugin, so its text must not contain commands, placeholders, web addresses or steps that start
 * another agent. Install steps and links belong in the docs and in the plugin README, outside the skills.
 */
const REJECTED_BY_REVIEW: Array<[label: string, pattern: RegExp]> = [
  ["shell command git hash-object", /\bgit hash-object\b/],
  ["shell variable or placeholder", /\$\{|\$[A-Za-z_]/],
  ["http request", /\b(?:GET|POST|PUT|DELETE) \//],
  ["web address", /https?:\/\//i],
  ["another agent", /\bsub-?agents?\b/i],
  ["download", /\bdownload(?:s|ed|ing)?\b/i],
  ["package manager", /\b(?:npm|npx|pnpm|yarn)\b/],
  ["settings or agent file", /\b(?:settings(?:\.local)?\.json|\.mcp\.json|\.npmrc|CLAUDE\.md|GEMINI\.md)\b/],
  ["hook name", /\b(?:SessionStart|SessionEnd|PreToolUse|PostToolUse|UserPromptSubmit)\b/],
  ["command line option", /(?:^|\s)--[A-Za-z]/],
  ["character code", /&#?[A-Za-z0-9]+;/],
  ["browser object", /\b(?:window|document)\.[a-z]/],
];

export interface LintOptions {
  /** Names that look like tools but are not, e.g. an XML id `validate_order` a skill mentions on purpose. */
  allowedNames?: readonly string[];
  /** Lines every SKILL.md must contain exactly, e.g. a section heading each skill must have. */
  requiredSections?: readonly string[];
}

function markdownFiles(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return markdownFiles(full);
    return entry.name.endsWith(".md") ? [full] : [];
  });
}

function unique(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

function frontmatterProblems(skill: string, text: string): string[] {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1];
  if (frontmatter === undefined) return ["must begin with YAML frontmatter"];
  const problems: string[] = [];
  if (/^name:\s*(.*)$/m.exec(frontmatter)?.[1].trim() !== skill) problems.push("name must equal the folder name");
  const description = /^description:[ \t]*(.*)$/m.exec(frontmatter)?.[1].trim() ?? "";
  // Only a one-line plain value can be measured here; xmcp would measure a block, quoted or continued one differently.
  // An indented line after it continues the same plain scalar in YAML.
  const continued = /^description:.*\r?\n[ \t]+\S/m.test(frontmatter);
  if (continued || /^[|>"']/.test(description)) problems.push("description must be a single-line plain scalar");
  else if (description.length < 1 || description.length > 1024) problems.push("description must be 1 to 1024 characters");
  if (/[<>]/.test(frontmatter.replace(/^description:[ \t]*[|>]/m, ""))) problems.push("frontmatter must not contain < or >");
  return problems;
}

export function lintSkills(skillsDir: string, toolNames: readonly string[], options: LintOptions = {}): string[] {
  const skills = readdirSync(skillsDir, {withFileTypes: true}).filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
  const known = new Set([...toolNames, ...(options.allowedNames ?? [])]);
  return skills.flatMap(skill => {
    const skillDir = path.join(skillsDir, skill);
    const skillFile = path.join(skillDir, "SKILL.md");
    const files = markdownFiles(skillDir).sort((a, b) => a === skillFile ? -1 : b === skillFile ? 1 : a.localeCompare(b));
    if (!existsSync(skillFile)) return [`${skill}: has no SKILL.md`];
    return files.flatMap(file => {
      const text = readFileSync(file, "utf8");
      const problems = [
        ...(file === skillFile ? frontmatterProblems(skill, text) : []),
        ...(file === skillFile ? (options.requiredSections ?? []) : [])
          .filter(line => !text.split(/\r?\n/).includes(line)).map(line => `missing section ${line}`),
        ...unique([...text.matchAll(TOOL_LIKE)].map(match => match[0]))
          .filter(name => !known.has(name)).map(name => `unknown tool ${name}`),
        ...unique([...text.matchAll(SKILL_LIKE)].map(match => match[0]))
          .filter(name => !skills.includes(name)).map(name => `unknown skill ${name}`),
        ...unique([...text.matchAll(REFERENCE)].map(match => match[1]))
          .filter(reference => !existsSync(path.join(skillDir, reference))).map(reference => `missing ${reference}`),
        ...FORBIDDEN.filter(word => text.includes(word)).map(word => `forbidden ${word}`),
        // Whitespace collapsed: a phrase wrapped at the end of a line (hard-wrapped Markdown) is still found.
        ...OUTRANKS_THE_USER.filter(phrase => text.toLowerCase().replace(/\s+/g, " ").includes(phrase))
          .map(phrase => `outranks the user: ${phrase}`),
        ...REJECTED_BY_REVIEW.filter(([, pattern]) => pattern.test(text.replace(/\s+/g, " ")))
          .map(([label]) => `directory review: ${label}`),
      ];
      return problems.map(problem => `${path.relative(skillsDir, file).split(path.sep).join("/")}: ${problem}`);
    });
  });
}

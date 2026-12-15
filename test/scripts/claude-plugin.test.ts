import {spawnSync} from "node:child_process";
import {lstatSync, readdirSync, readFileSync} from "node:fs";
import path from "node:path";
import {describe, expect, test} from "vitest";
import {diffTree, SOURCE, TARGETS} from "../../scripts/sync-skills.mjs";

/**
 * The Claude plugin in plugins/claude: what Claude Code and claude.ai load, and the limits Anthropic's plugin directory
 * checks before it lists the plugin (a version that breaks them is blocked or held for a reviewer).
 */

const PLUGIN = "plugins/claude";
const MCP_URL = "https://ai.petriflow.org/mcp";
const json = (file: string) => JSON.parse(readFileSync(file, "utf8"));

function walk(dir: string): string[] {
  return readdirSync(dir, {withFileTypes: true}).flatMap(entry => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? [full, ...walk(full)] : [full];
  });
}

test("the plugin ships an exact copy of src/skills", () => {
  expect(TARGETS).toContain(`${PLUGIN}/skills`);
  for (const target of TARGETS) {
    expect(diffTree(SOURCE, target), "run `pnpm sync:skills`").toEqual([]);
  }
});

test("plugin.json carries the project version and the fields the directory reads", () => {
  const manifest = json(`${PLUGIN}/.claude-plugin/plugin.json`);
  expect(manifest.version).toBe(json("package.json").version);
  expect(manifest.name).toBe("petriflow");
  expect(manifest.name).toMatch(/^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$/);
  expect(manifest.displayName).toBe("Petriflow");
  expect(manifest.description.length).toBeGreaterThan(20);
  expect(manifest.author.name).toBe("Netgrif");
  expect(manifest.license).toBe("Apache-2.0");
  for (const key of ["homepage", "repository", "supportUrl", "documentationUrl", "privacyPolicyUrl"]) {
    if (manifest[key] !== undefined) expect(manifest[key], key).toMatch(/^https:\/\//);
  }
  // Components load from their default places; a path here would replace or extend them.
  for (const key of ["skills", "commands", "agents", "hooks", "mcpServers", "userConfig"]) {
    expect(manifest[key], key).toBeUndefined();
  }
});

test("the repository is a marketplace with the plugin from main", () => {
  const marketplace = json(".claude-plugin/marketplace.json");
  expect(marketplace.name).toBe("petriflow");
  expect(marketplace.owner.name).toBe("Netgrif");
  expect(marketplace.plugins).toHaveLength(1);
  expect(marketplace.plugins[0]).toMatchObject({name: "petriflow", source: `./${PLUGIN}`});
  // plugin.json wins over the entry; a second version here only invites drift.
  expect(marketplace.plugins[0].version).toBeUndefined();
});

test("the plugin connects only the public server, over https and without credentials", () => {
  // The server key is `petriflow-mcp` (the connector's name "Petriflow MCP"), not `petriflow`, the name of the plugin itself.
  expect(json(`${PLUGIN}/.mcp.json`)).toEqual({mcpServers: {"petriflow-mcp": {type: "http", url: MCP_URL}}});
});

test("the plugin folder stays within the directory's limits", () => {
  const entries = walk(PLUGIN);
  const files = entries.filter(entry => !lstatSync(entry).isDirectory());
  expect(entries.filter(entry => lstatSync(entry).isSymbolicLink())).toEqual([]);
  expect(readdirSync(PLUGIN)).not.toContain("bin");
  expect(entries.map(entry => path.basename(entry))
    .filter(name => [".DS_Store", "Thumbs.db", "desktop.ini", "__MACOSX"].includes(name))).toEqual([]);
  expect(files.length).toBeLessThanOrEqual(512);
  const images = /\.(png|jpe?g|gif|webp)$/i;
  for (const file of files) {
    if (!images.test(file)) expect(lstatSync(file).size, file).toBeLessThan(256 * 1024);
  }
});

const DATA_FACTS = ["ai.petriflow.org", "NETGRIF, s.r.o.", "Lithuania", "Time4VPS", "30 days", "IP address",
  "third parties", "not used for marketing"];
const LANDING = "src/public/index.html";

test("the README is long enough to list and says what data goes where", () => {
  const readme = readFileSync(`${PLUGIN}/README.md`, "utf8");
  const prose = readme.replace(/```[\s\S]*?```/g, "");
  expect(prose.split(/\s+/).filter(Boolean).length).toBeGreaterThanOrEqual(40);
  for (const fact of DATA_FACTS) expect(readme.replace(/\s+/g, " "), fact).toContain(fact);
});

test("links into the landing page of the public server point at sections it has", () => {
  // homepage and privacyPolicyUrl are sections of the page this server serves at /, deployed at ai.petriflow.org.
  const manifest = json(`${PLUGIN}/.claude-plugin/plugin.json`);
  const landing = readFileSync(LANDING, "utf8");
  const urls = [manifest.homepage, manifest.privacyPolicyUrl];
  expect(urls).toEqual(["https://ai.petriflow.org/#claude-plugin", "https://ai.petriflow.org/#privacy"]);
  for (const url of urls) expect(landing, url).toContain(`id="${new URL(url).hash.slice(1)}"`);
});

test("the landing page states the same data facts as the README", () => {
  const section = /<section id="privacy">([\s\S]*?)<\/section>/.exec(readFileSync(LANDING, "utf8"))?.[1] ?? "";
  const privacy = section.replace(/\s+/g, " ");
  for (const fact of DATA_FACTS) expect(privacy, fact).toContain(fact);
});

const claudeAvailable = spawnSync("claude", ["--version"], {encoding: "utf8"}).status === 0;

// Claude Code's own check, when its CLI is installed (not in CI): the authoritative schema of plugin and marketplace.
describe.skipIf(!claudeAvailable)("claude plugin validate", () => {
  const cases: [string, string[]][] = [
    ["the plugin", ["--strict", PLUGIN]],
    // The directory's own checks this command can run (README, license, icon, privacy URL, ...), warnings included.
    ["the plugin for the directory", ["--strict", "--profile", "directory", PLUGIN]],
    ["the marketplace", ["--strict", "."]],
  ];
  for (const [name, args] of cases) {
    test(`${name} passes`, () => {
      const run = spawnSync("claude", ["plugin", "validate", ...args], {encoding: "utf8", timeout: 60_000});
      expect(run.status, run.stdout + run.stderr).toBe(0);
    });
  }
});

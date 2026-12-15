import {readdirSync} from "node:fs";
import path from "node:path";
import {expect, test} from "vitest";
import {knownToolNames} from "../../src/ts/services/core/feature-flags.service";
import {readOnlyTool} from "../../src/ts/services/core/tool-metadata";

const toolsDir = path.resolve(__dirname, "../../src/ts/tools");
const files = readdirSync(toolsDir).filter(file => file.endsWith(".tool.ts"));

async function metadataOf(file: string) {
  return (await import(path.join(toolsDir, file))).metadata as {name: string; description: string; annotations: Record<string, unknown>; enabled: boolean};
}

test("readOnlyTool builds the shared read-only annotation", () => {
  // xmcp reads `annotations` (plural); any other key is dropped silently and the client gets no hints.
  expect(readOnlyTool("x", "Title", "Does x")).toEqual({
    name: "x", description: "Does x", enabled: true,
    annotations: {title: "Title", readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false},
  });
  expect(readOnlyTool("x", "Title", "Does x", {openWorld: true}).annotations.openWorldHint).toBe(true);
});

test("every tool has its own name and its own title, and they all are the read-only kind", async () => {
  const all = await Promise.all(files.map(metadataOf));
  expect(all.map(metadata => metadata.name).sort()).toEqual([...knownToolNames].sort());
  const titles = all.map(metadata => metadata.annotations.title);
  // A title copied from another tool (list_versions once said "Get XSD schema of Petriflow language") shows up here.
  expect(new Set(titles).size).toBe(titles.length);
  for (const metadata of all) {
    expect(metadata.annotations, metadata.name).toMatchObject({readOnlyHint: true, destructiveHint: false, idempotentHint: true});
    expect(metadata.description.length, metadata.name).toBeGreaterThan(10);
  }
});

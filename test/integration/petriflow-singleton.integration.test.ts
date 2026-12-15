import {spawn, type ChildProcess} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {afterAll, expect, test} from "vitest";
import {knownToolNames} from "../../src/ts/services/core/feature-flags.service";

interface JsonRpcResponse {
  result?: {
    structuredContent?: {
      versions?: Array<{version: string; latest: boolean}>;
    };
    content?: Array<{type: string; text?: string}>;
    isError?: boolean;
    contents?: Array<{uri: string; text?: string}>;
    skills?: Array<{uri: string; frontmatter: {name: string}}>;
    tools?: Array<{name: string; title?: string; annotations?: Record<string, unknown>}>;
  };
  error?: {message: string};
}

async function getFreePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to reserve a test port");
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return address.port;
}

async function parseRpcResponse(response: Response): Promise<JsonRpcResponse> {
  const body = await response.text();
  if (!response.ok) throw new Error(`MCP request failed (${response.status}): ${body}`);
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const data = body.split("\n").find((line) => line.startsWith("data:"))?.slice(5).trim();
    if (!data) throw new Error(`MCP event stream did not contain a data frame: ${body}`);
    return JSON.parse(data) as JsonRpcResponse;
  }
  return JSON.parse(body) as JsonRpcResponse;
}

function postRpc(url: string, payload: Record<string, unknown>, sessionId?: string): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      ...(sessionId ? {"mcp-session-id": sessionId} : {}),
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify(payload),
  });
}

async function waitForHealth(url: string, child: ChildProcess, output: () => string): Promise<void> {
  for (let attempt = 0; attempt < 300; attempt++) {
    if (child.exitCode !== null) throw new Error(`MCP server exited early: ${output()}`);
    try {
      const response = await fetch(`${url}/health`);
      if (response.ok) return;
    } catch {
      // The child is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`MCP server did not become healthy: ${output()}`);
}

const serverPath = process.env.PETRIFLOW_TEST_SERVER_PATH;
// The readiness probe writes into PACKAGE_BATCH_DIR; the default (shared os.tmpdir()/petriflow-batches) belongs to whoever ran first.
let batchRootDir: string | undefined;
// Created on first use: a file whose tests are all skipped must not leave a directory behind (afterAll does not run for it).
const batchRoot = () => (batchRootDir ??= mkdtempSync(path.join(os.tmpdir(), "petriflow-singleton-")));
afterAll(() => { if (batchRootDir) rmSync(batchRootDir, {recursive: true, force: true}); });
const hasGroovy = spawnSync("groovy", ["--version"]).status === 0;

/** Starts the built server on a free port and stops it afterwards. */
async function withServer(run: (baseUrl: string) => Promise<void>): Promise<void> {
  const port = await getFreePort();
  const internalPort = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.resolve(serverPath!)], {
    env: {
      ...process.env,
      HOST: "127.0.0.1",
      PORT: String(port),
      INTERNAL_HOST: "127.0.0.1",
      INTERNAL_PORT: String(internalPort),
      PETRIFLOW_MODE: "LOCAL",
      LOG_LEVEL: "silent",
      PACKAGE_BATCH_DIR: path.join(batchRoot(), "batches"),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += chunk.toString(); });
  child.stderr?.on("data", (chunk) => { output += chunk.toString(); });

  try {
    await waitForHealth(`http://127.0.0.1:${internalPort}`, child, () => output);
    await run(baseUrl);
  } finally {
    child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => child.once("exit", () => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 2000)),
    ]);
  }
}

async function callTool(baseUrl: string, name: string, args: Record<string, unknown>) {
  return callRpc(baseUrl, "tools/call", {name, arguments: args});
}

async function callRpc(baseUrl: string, method: string, params: Record<string, unknown>) {
  const url = `${baseUrl}/mcp`;
  const initializeResponse = await postRpc(url, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "integration-test", version: "1.0.0"}},
  });
  const sessionId = initializeResponse.headers.get("mcp-session-id") ?? undefined;
  await parseRpcResponse(initializeResponse);
  await postRpc(url, {jsonrpc: "2.0", method: "notifications/initialized"}, sessionId);
  return parseRpcResponse(await postRpc(url, {
    jsonrpc: "2.0",
    id: 2,
    method,
    params,
  }, sessionId));
}

function packageBody(processXml: string, extraFields: Record<string, string> = {}) {
  const boundary = "----integration";
  const fields = {appId: "app", name: "App", version: "1.0.0", ...extraFields};
  const parts = Object.entries(fields).map(([key, value]) =>
    `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
  parts.push(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="p.xml"\r\nContent-Type: application/xml\r\n\r\n${processXml}\r\n`);
  return {body: `${parts.join("")}--${boundary}--\r\n`, contentType: `multipart/form-data; boundary=${boundary}`};
}

test.skipIf(!serverPath)(
  "serves the LOCAL version through the built XMCP adapter after startup",
  async () => {
    const manifestPath = path.join(process.cwd(), "src", "petriflow", "snapshot", "manifest.json");
    const {version} = JSON.parse(readFileSync(manifestPath, "utf8")) as {version: string};

    await withServer(async (baseUrl) => {
      const toolResponse = await callTool(baseUrl, "list_versions", {});
      if (toolResponse.error) throw new Error(toolResponse.error.message);
      expect(toolResponse.result?.structuredContent?.versions).toEqual([
        {version, releaseDate: expect.any(String), prerelease: false, latest: true},
      ]);

      const syncResponse = await fetch(`${baseUrl}/admin/petriflow/sync`, {method: "POST"});
      expect(syncResponse.status).toBe(404);
    });
  },
);

test.skipIf(!serverPath)(
  "serves the skills and the modeling principles through the built XMCP adapter",
  async () => {
    const principles = readFileSync(
      path.join(process.cwd(), "src", "skills", "create-process", "references", "modeling-principles.md"), "utf8");

    await withServer(async (baseUrl) => {
      // The adapter graph resolves its own paths: .xmcp/adapter/package.json once sent it to .xmcp/adapter/src/skills.
      const tool = await callTool(baseUrl, "get_modeling_principles", {});
      expect(tool.result?.isError).toBeFalsy();
      expect(tool.result?.content?.[0]?.text).toBe(principles);

      const resource = await callRpc(baseUrl, "resources/read", {uri: "petriflow://modeling-principles"});
      expect(resource.result?.contents?.[0]?.text).toBe(principles);

      const skills = await callRpc(baseUrl, "skills/list", {});
      expect(skills.result?.skills?.map((skill) => skill.frontmatter.name).sort())
        .toEqual(["create-action", "create-process", "verify-process"]);
    });
  },
);

test.skipIf(!serverPath)(
  "publishes every tool as read-only with its own title through the built XMCP adapter",
  async () => {
    // Clients (and the connector directory) decide from these hints whether a tool may change anything. A metadata key
    // xmcp does not read (`annotation` instead of `annotations`) once left every tool without hints and titled by its name.
    await withServer(async (baseUrl) => {
      const response = await callRpc(baseUrl, "tools/list", {});
      const tools = response.result?.tools ?? [];
      expect(tools.map((tool) => tool.name).sort()).toEqual([...knownToolNames].sort());
      for (const tool of tools) {
        expect(tool.annotations, tool.name).toMatchObject({readOnlyHint: true, destructiveHint: false, idempotentHint: true});
        expect(typeof tool.annotations?.openWorldHint, tool.name).toBe("boolean");
        expect(tool.annotations?.title, tool.name).not.toBe(tool.name);
        expect(tool.title, tool.name).toBe(tool.annotations?.title);
      }
    });
  },
);

test.skipIf(!serverPath)(
  "gives clients short instructions that name only tools this server has",
  async () => {
    await withServer(async (baseUrl) => {
      const response = await parseRpcResponse(await postRpc(`${baseUrl}/mcp`, {
        jsonrpc: "2.0", id: 1, method: "initialize",
        params: {protocolVersion: "2025-06-18", capabilities: {}, clientInfo: {name: "integration-test", version: "1.0.0"}},
      }));
      const instructions = (response.result as {instructions?: string} | undefined)?.instructions ?? "";
      expect(instructions).toContain("validate_process");
      expect(instructions.length).toBeLessThan(1200);
      const named = instructions.match(/\b(?:get|list|validate|generate)_[a-z_]+\b/g) ?? [];
      expect(named.filter((name) => !(knownToolNames as readonly string[]).includes(name))).toEqual([]);
    });
  },
);

test.skipIf(!serverPath)(
  "reads every resource with the uri it was asked for and the mimeType it is listed with",
  async () => {
    // xmcp drops the metadata mimeType when a handler returns a plain string, so the handlers return full contents.
    const filled: Record<string, string> = {
      version: "latest", action: "make", component: "button-style", element: "data", app: "covid_testing", example: "person",
    };
    await withServer(async (baseUrl) => {
      const listed = (await callRpc(baseUrl, "resources/list", {})).result as {resources: Array<{uri: string; mimeType?: string}>};
      const templates = (await callRpc(baseUrl, "resources/templates/list", {})).result as
        {resourceTemplates: Array<{uriTemplate: string; mimeType?: string}>};
      const cases = [
        ...listed.resources.filter((resource) => !resource.uri.startsWith("skill://")),
        ...templates.resourceTemplates.map((template) => ({
          uri: template.uriTemplate.replace(/\{(\w+)\}/g, (_, name: string) => filled[name]),
          mimeType: template.mimeType,
        })),
      ];
      expect(cases.length).toBe(12);
      for (const {uri, mimeType} of cases) {
        expect(mimeType, uri).toMatch(/^(application\/(json|xml)|text\/markdown)$/);
        const read = await callRpc(baseUrl, "resources/read", {uri});
        expect(read.error, uri).toBeUndefined();
        const contents = read.result?.contents as Array<{uri: string; mimeType?: string; text?: string}>;
        expect(contents, uri).toHaveLength(1);
        expect(contents[0], uri).toMatchObject({uri, mimeType});
        expect(contents[0].text?.length, uri).toBeGreaterThan(0);
      }
    });
  },
  60_000,
);

test.skipIf(!serverPath || !hasGroovy)(
  "never runs code from an action: not through validate_action and not through packaging with validate=true",
  async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "petriflow-e2e-"));
    const proofTool = path.join(directory, "via-tool.txt");
    const proofPackage = path.join(directory, "via-package.txt");
    const action = (proof: string) => `@groovy.transform.ASTTest(value={ new File("${proof}").text = "ran" })\ndef x = 1`;
    const process = (proof: string) => `<document><id>app/evil</id><version>1.0.0</version><initials>E</initials><title>E</title>`
      + `<transition><id>t</id><x>0</x><y>0</y><label>t</label><actionRef><action id="a"><![CDATA[${action(proof)}]]></action></actionRef></transition></document>`;

    try {
      await withServer(async (baseUrl) => {
        const viaTool = await callTool(baseUrl, "validate_action", {definition: action(proofTool)}) as
          {result?: {structuredContent?: {valid: boolean; issues: Array<{message: string}>}}};
        expect(viaTool.result?.structuredContent?.valid).toBe(false);
        expect(viaTool.result?.structuredContent?.issues[0].message).toContain("Annotations are not allowed");
        expect(existsSync(proofTool)).toBe(false);

        const {body, contentType} = packageBody(process(proofPackage), {validate: "true"});
        const response = await fetch(`${baseUrl}/applications/package`, {method: "POST", headers: {"content-type": contentType}, body});
        expect(existsSync(proofPackage)).toBe(false);
        expect(response.status).toBe(422);
        expect(JSON.stringify(await response.json())).toContain("Annotations are not allowed");
      });
    } finally {
      rmSync(directory, {recursive: true, force: true});
    }
  },
  60_000,
);

test.skipIf(!serverPath)(
  "validates with version latest and packages a real zip through the built server",
  async () => {
    await withServer(async (baseUrl) => {
      const xml = `<document><id>app/ok</id><version>1.0.0</version><initials>O</initials><title>O</title></document>`;
      const validation = await callTool(baseUrl, "validate_process", {version: "latest", xml}) as
        {result?: {structuredContent?: {valid: boolean; issues: unknown[]}}};
      expect(validation.result?.structuredContent).toBeDefined();
      expect(validation.result?.structuredContent?.issues.length).toBeGreaterThanOrEqual(0);

      const {body, contentType} = packageBody(xml);
      const response = await fetch(`${baseUrl}/applications/package`, {method: "POST", headers: {"content-type": contentType}, body});
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("application/zip");
      const zip = Buffer.from(await response.arrayBuffer());
      expect(zip.subarray(0, 2).toString()).toBe("PK");
    });
  },
  60_000,
);

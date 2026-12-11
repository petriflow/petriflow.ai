import {afterAll, beforeEach, expect, test, vi} from "vitest";
import {parentOf, startSpanCollection} from "./span-harness";

const mocks = vi.hoisted(() => ({validateWithFunctions: vi.fn(), validateFunction: vi.fn()}));
vi.mock("../../src/ts/services/petriflow/petriflow-data.service", () => ({
  default: {getSchemaXsd: () => `<xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:element name="document" type="xs:anyType"/></xs:schema>`},
}));
vi.mock("../../src/ts/services/validation/action-validation.service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/ts/services/validation/action-validation.service")>();
  return {...actual, default: {validateWithFunctions: mocks.validateWithFunctions, validateFunction: mocks.validateFunction}};
});

import {withSpan} from "../../src/ts/telemetry/tracing";
import {observeMcpCall} from "../../src/ts/services/mcp/mcp-call.service";
import {ValidationService} from "../../src/ts/services/validation/validation.service";
import {actionValidationRule} from "../../src/ts/services/validation/rules/action-validation.rule";
import {buildApplicationPackage} from "../../src/ts/services/packaging/app-packaging.service";

const trace = startSpanCollection();
afterAll(() => trace.stop());
beforeEach(() => {
  trace.clear();
  mocks.validateWithFunctions.mockReset().mockResolvedValue({valid: true, issues: []});
  mocks.validateFunction.mockReset().mockResolvedValue({valid: true, issues: []});
});

test("withSpan nests under the active span and marks failures without the message", async () => {
  await expect(withSpan("outer", {a: 1}, () => withSpan("inner", {}, async () => { throw new TypeError("USERDATA"); }))).rejects.toThrow("USERDATA");
  const [outer] = trace.byName("outer");
  const [inner] = trace.byName("inner");
  expect(parentOf(inner, trace.spans)).toBe(outer);
  expect(inner.status.code).toBe(2);
  expect(inner.attributes["error.type"]).toBe("TypeError");
  expect(JSON.stringify(inner)).not.toContain("USERDATA");
});

test("an MCP tool call is a span named `mcp <method> <tool>` with the outcome", async () => {
  const ctx = {method: "tools/call", params: {name: "list_versions"}, signal: new AbortController().signal};
  await withSpan("http", {}, () => observeMcpCall(ctx, async () => ({content: [{type: "text", text: "x"}]})));
  const [span] = trace.byName("mcp tools/call list_versions");
  expect(span.attributes).toMatchObject({"mcp.method": "tools/call", "mcp.tool": "list_versions", outcome: "ok"});
  expect(parentOf(span, trace.spans)).toBe(trace.byName("http")[0]);
});

test("a call with an unregistered tool name is spanned as `unknown`, never with the supplied string", async () => {
  const ctx = {method: "tools/call", params: {name: "USERSUPPLIED"}, signal: new AbortController().signal};
  await observeMcpCall(ctx, async () => ({content: []}));
  expect(trace.byName("mcp tools/call unknown")).toHaveLength(1);
  expect(JSON.stringify(trace.spans)).not.toContain("USERSUPPLIED");
});

test("validation.run carries the verdict and counts", async () => {
  const service = new ValidationService();
  service.registerRule(actionValidationRule);
  await service.validate(`<document><action id="a">x()</action><function name="f">1</function></document>`, "1.2.3", {source: "package"});
  const [span] = trace.byName("validation.run");
  expect(span.attributes).toMatchObject({source: "package", version: "1.2.3", valid: true, errors: 0, actions: 1, functions: 1});
});

test("package.build wraps package.zip", async () => {
  await buildApplicationPackage({
    metadata: {appId: "app", name: "App", version: "1.0.0"},
    processes: [{name: "p.xml", id: "app/p", content: Buffer.from("<document><id>app/p</id></document>")}],
  });
  const [build] = trace.byName("package.build");
  const [zip] = trace.byName("package.zip");
  expect(build.attributes).toMatchObject({processes: 1});
  expect(parentOf(zip, trace.spans)).toBe(build);
  expect(zip.attributes.bytes).toBeGreaterThan(0);
});

import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {observeMcpCall, type McpCallContext} from "../../src/ts/services/mcp/mcp-call.service";
import {getControlPlane, LocalControlPlane, setControlPlane} from "../../src/ts/services/admin/admin-state.service";
import {LogCapture} from "./capture";

let out: LogCapture;
const previousLogger = getLogger();
const previousPlane = getControlPlane();

beforeEach(() => {
  out = new LogCapture();
  setLogger(createLogger({destination: out, level: "debug"}));
  setControlPlane(new LocalControlPlane());
});
afterEach(() => {
  setLogger(previousLogger);
  setControlPlane(previousPlane);
});

const toolCall = (name: string): McpCallContext => ({
  method: "tools/call",
  params: {name, arguments: {secret: "ARGSECRET"}},
  signal: new AbortController().signal,
});
const okResult = {content: [{type: "text", text: "fine"}]};

test("a tool the operator disabled is not run: the caller gets an error result and the call is logged as disabled", async () => {
  await getControlPlane().update({disabledTools: {add: ["list_versions"]}});
  const next = vi.fn(async () => okResult);

  const result = await observeMcpCall(toolCall("list_versions"), next);

  expect(next).not.toHaveBeenCalled();
  expect(result).toEqual({
    isError: true,
    content: [{type: "text", text: 'Tool "list_versions" is temporarily disabled by the operator'}],
  });
  expect(out.events("mcp.call")[0]).toMatchObject({"mcp.tool": "list_versions", outcome: "disabled", level: "warn"});
  expect(out.raw.join("\n")).not.toContain("ARGSECRET");
});

test("other tools keep working while one is disabled", async () => {
  await getControlPlane().update({disabledTools: {add: ["list_versions"]}});
  const next = vi.fn(async () => okResult);
  expect(await observeMcpCall(toolCall("get_schema"), next)).toEqual(okResult);
  expect(next).toHaveBeenCalledTimes(1);
});

test("enabling the tool again restores it", async () => {
  const plane = getControlPlane();
  await plane.update({disabledTools: {add: ["list_versions"]}});
  await plane.update({disabledTools: {remove: ["list_versions"]}});
  const next = vi.fn(async () => okResult);
  expect(await observeMcpCall(toolCall("list_versions"), next)).toEqual(okResult);
});

test("a name that is not a registered tool is left to the MCP layer even when it is on the list", async () => {
  await getControlPlane().update({disabledTools: {add: ["USERSUPPLIED"]}});
  const next = vi.fn(async () => okResult);
  expect(await observeMcpCall(toolCall("USERSUPPLIED"), next)).toEqual(okResult);
  expect(out.events("mcp.call")[0]["mcp.tool"]).toBe("unknown");
});

test("methods other than tools/call are never blocked by the tool list", async () => {
  await getControlPlane().update({disabledTools: {add: ["list_versions"]}});
  const next = vi.fn(async () => ({tools: []}));
  await observeMcpCall({method: "tools/list", params: {name: "list_versions"}, signal: new AbortController().signal}, next);
  expect(next).toHaveBeenCalledTimes(1);
});

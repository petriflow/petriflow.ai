import {afterEach, beforeEach, expect, test, vi} from "vitest";
import {createLogger, getLogger, setLogger} from "../../src/ts/services/core/logger.service";
import {observeMcpCall, type McpCallContext} from "../../src/ts/services/mcp/mcp-call.service";
import {currentSignal, noteOutcome, runInScope} from "../../src/ts/services/core/request-scope.service";
import {LogCapture} from "./capture";

let out: LogCapture;
const previous = getLogger();
beforeEach(() => {
  out = new LogCapture();
  setLogger(createLogger({destination: out, level: "debug"}));
});
afterEach(() => setLogger(previous));

const toolCall = (name: string, extra: Partial<McpCallContext> = {}): McpCallContext => ({
  method: "tools/call",
  params: {name, arguments: {secret: "ARGSECRET"}},
  signal: new AbortController().signal,
  http: {id: "xmcp-1", headers: {"x-request-id": "edge-7"}},
  ...extra,
});
const textResult = (text: string, extra: Record<string, unknown> = {}) => ({content: [{type: "text", text}], ...extra});

test("logs one mcp.call line for a tool call, with the validated tool name and the result size", async () => {
  const result = await observeMcpCall(toolCall("list_versions"), async () => textResult("abcde"));
  expect(result).toEqual(textResult("abcde"));
  const [line] = out.events("mcp.call");
  expect(line).toMatchObject({
    level: "info", "mcp.method": "tools/call", "mcp.tool": "list_versions", outcome: "ok", result_bytes: 5, reqId: "edge-7",
  });
  expect(line.duration_ms).toBeGreaterThanOrEqual(0);
  expect(out.raw.join("\n")).not.toContain("ARGSECRET");
});

test("a tool name that is not registered is never logged", async () => {
  await observeMcpCall(toolCall("USERSUPPLIED"), async () => textResult("x"));
  expect(out.events("mcp.call")[0]["mcp.tool"]).toBe("unknown");
  expect(out.raw.join("\n")).not.toContain("USERSUPPLIED");
});

test("other methods log without a tool, at debug", async () => {
  await observeMcpCall({method: "tools/list", params: {}, signal: new AbortController().signal}, async () => ({tools: []}));
  const [line] = out.events("mcp.call");
  expect(line).toMatchObject({level: "debug", "mcp.method": "tools/list", outcome: "ok"});
  expect(line).not.toHaveProperty("mcp.tool");
});

test("the HTTP request id from the request scope wins over the header", async () => {
  await runInScope({reqId: "scope-id"}, () => observeMcpCall(toolCall("list_versions"), async () => textResult("x")));
  expect(out.events("mcp.call")[0].reqId).toBe("scope-id");
});

test("validator tools report valid, errors and warnings from structuredContent", async () => {
  const issues = [{severity: "error"}, {severity: "error"}, {severity: "warning"}];
  await observeMcpCall(toolCall("validate_process"), async () => textResult("r", {structuredContent: {valid: false, issues}}));
  expect(out.events("mcp.call")[0]).toMatchObject({valid: false, errors: 2, warnings: 1, outcome: "ok"});
});

test("a limit rejection in the issues is rejected_limits", async () => {
  const issues = [{severity: "error", message: "Action is too large ... (GROOVY_MAX_ACTION_CHARS)"}];
  await observeMcpCall(toolCall("validate_process"), async () => textResult("r", {structuredContent: {valid: false, issues}}));
  expect(out.events("mcp.call")[0]).toMatchObject({outcome: "rejected_limits", level: "warn"});
});

test("the result text never decides the outcome: schema violations are answered by xmcp before the middleware", async () => {
  await observeMcpCall(toolCall("validate_action"), async () => textResult("Input validation error: too_big", {isError: true}));
  expect(out.events("mcp.call")[0]).toMatchObject({outcome: "error", level: "warn"});
});

test.each([
  ["a header with control characters", "evil\r\n{\"event\":\"forged\"}"],
  ["an over-long header", "a".repeat(129)],
  ["an empty header", ""],
  ["a header with spaces", "two words"],
])("%s is not used as the request id", async (_name, header) => {
  await observeMcpCall(toolCall("list_versions", {http: {headers: {"x-request-id": header}}}), async () => textResult("x"));
  const [line] = out.events("mcp.call");
  expect(line.reqId).toBeUndefined();
  expect(out.raw.join("\n")).not.toContain("forged");
});

test("a burst of non-ok calls is rate limited and the next window reports how many were dropped", async () => {
  vi.useFakeTimers({toFake: ["Date"]});
  try {
    vi.setSystemTime(new Date("2031-01-01T00:00:00Z"));
    const busy = () => observeMcpCall(toolCall("validate_action"), async () => { noteOutcome("busy"); return textResult("busy", {isError: true}); });
    for (let i = 0; i < 100; i++) await busy();
    expect(out.events("mcp.call").length).toBeLessThan(20);
    vi.setSystemTime(new Date("2031-01-01T00:01:00Z"));
    await busy();
    const lines = out.events("mcp.call");
    expect(lines[lines.length - 1].suppressed).toBeGreaterThan(80);
    // Successful calls are never limited.
    out.clear();
    for (let i = 0; i < 100; i++) await observeMcpCall(toolCall("list_versions"), async () => textResult("x"));
    expect(out.events("mcp.call")).toHaveLength(100);
  } finally {
    vi.useRealTimers();
  }
});

test("an outcome noted by the tool (busy, timeout) is used", async () => {
  await observeMcpCall(toolCall("validate_action"), async () => {
    noteOutcome("busy");
    return textResult("validator busy/unavailable, retry later", {isError: true});
  });
  expect(out.events("mcp.call")[0]).toMatchObject({outcome: "busy", level: "warn"});
});

test("an isError result without a note is error", async () => {
  await observeMcpCall(toolCall("get_schema"), async () => textResult("nope", {isError: true}));
  expect(out.events("mcp.call")[0]).toMatchObject({outcome: "error", level: "warn"});
});

test("a thrown error is logged as error without its message, and rethrown", async () => {
  await expect(observeMcpCall(toolCall("get_schema"), async () => { throw new Error("DETAIL"); })).rejects.toThrow("DETAIL");
  const [line] = out.events("mcp.call");
  expect(line).toMatchObject({outcome: "error", level: "error"});
  expect(out.raw.join("\n")).not.toContain("DETAIL");
});

test("a call whose client left is aborted", async () => {
  const controller = new AbortController();
  await expect(observeMcpCall(toolCall("validate_action", {signal: controller.signal}), async () => {
    controller.abort();
    throw new DOMException("aborted", "AbortError");
  })).rejects.toThrow();
  expect(out.events("mcp.call")[0]).toMatchObject({outcome: "aborted", level: "warn"});
});

test("the request's cancellation signal is reachable by the tool while it runs", async () => {
  const controller = new AbortController();
  let seen: AbortSignal | undefined;
  await observeMcpCall(toolCall("validate_action", {signal: controller.signal}), async () => {
    seen = currentSignal();
    return textResult("x");
  });
  expect(seen).toBe(controller.signal);
  expect(currentSignal()).toBeUndefined();
});

import type {McpMiddleware} from "xmcp";
import {observeMcpCall} from "./ts/services/mcp/mcp-call.service";

/** xmcp's MCP-level middleware: one `mcp.call` log line per operation and the request's cancellation signal for the validators. */
export const mcp: McpMiddleware = (ctx, next) => observeMcpCall(ctx, next);

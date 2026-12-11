import type {FastifyReply, FastifyRequest} from "fastify";
import {loadConfig} from "../../src/ts/services/core/config.service";

export function testConfig(env: NodeJS.ProcessEnv = {}) {
  return loadConfig({LOG_LEVEL: "silent", ...env});
}

/** Behaves like xmcp's Fastify handler: hijacks the reply and writes to the raw response. */
export async function hijackingMcpHandler(_request: FastifyRequest, reply: FastifyReply): Promise<void> {
  reply.hijack();
  reply.raw.setHeader("Access-Control-Allow-Origin", "*");
  reply.raw.writeHead(200, {"content-type": "application/json"});
  reply.raw.end(JSON.stringify({jsonrpc: "2.0", result: {}}));
}
